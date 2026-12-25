/**
 * The node:sqlite adapter presents DatabaseSync / StatementSync with the
 * better-sqlite3 members the SQLite connector uses.
 *
 * These tests use fakes, so they run on Node.js releases without node:sqlite.
 * The SQLite integration suites cover the real module (see
 * STINGERLOOM_TEST_SQLITE_MODULE and node-sqlite-module.test.ts).
 */
import "reflect-metadata";
import {
  NODE_SQLITE_BUSY_TIMEOUT_MS,
  NodeSqliteHandle,
  missingNodeSqliteFeatures,
  openNodeSqlite,
  withSqliteResultCode,
  type DatabaseSyncLike,
  type StatementSyncLike,
} from "../../src/dialects/sqlite/NodeSqliteHandle";
import { validateDatabaseClientOptions } from "../../src/core/DatabaseClientOptions";
import { OrmError } from "../../src/errors/OrmError";
import { OrmErrorCode } from "../../src/errors/OrmErrorCode";

function sqliteError(errcode: number, message = "constraint failed"): Error {
  return Object.assign(new Error(message), {
    code: "ERR_SQLITE_ERROR",
    errcode,
    errstr: "constraint failed",
  });
}

function fakeStatement(overrides: Partial<StatementSyncLike> = {}): StatementSyncLike & {
  readBigInts: boolean[];
  returnArrays: boolean[];
} {
  const readBigInts: boolean[] = [];
  const returnArrays: boolean[] = [];
  return {
    all: () => [],
    run: () => ({ changes: 1, lastInsertRowid: 7 }),
    columns: () => [],
    setReadBigInts: (enabled: boolean) => void readBigInts.push(enabled),
    setReturnArrays: (enabled: boolean) => void returnArrays.push(enabled),
    readBigInts,
    returnArrays,
    ...overrides,
  };
}

function fakeDatabase(stmt: StatementSyncLike, overrides: Partial<DatabaseSyncLike> = {}) {
  return {
    prepare: jest.fn(() => stmt),
    exec: jest.fn(),
    function: jest.fn(),
    close: jest.fn(),
    ...overrides,
  };
}

describe("withSqliteResultCode", () => {
  it.each([
    [2067, "SQLITE_CONSTRAINT_UNIQUE"],
    [1555, "SQLITE_CONSTRAINT_PRIMARYKEY"],
    [787, "SQLITE_CONSTRAINT_FOREIGNKEY"],
    [1299, "SQLITE_CONSTRAINT_NOTNULL"],
    [5, "SQLITE_BUSY"],
    [1, "SQLITE_ERROR"],
  ])("names errcode %i as %s", (errcode, name) => {
    const error = withSqliteResultCode(sqliteError(errcode)) as any;
    expect(error.code).toBe(name);
    expect(error.errcode).toBe(errcode);
  });

  it("falls back to the primary code for an unlisted extended code", () => {
    // SQLITE_IOERR_READ = SQLITE_IOERR | (1 << 8)
    const error = withSqliteResultCode(sqliteError(266)) as any;
    expect(error.code).toBe("SQLITE_IOERR");
  });

  it("leaves errors without a numeric errcode unchanged", () => {
    const error = Object.assign(new TypeError("bad argument"), { code: "ERR_INVALID_ARG_TYPE" });
    expect(withSqliteResultCode(error)).toBe(error);
    expect(error.code).toBe("ERR_INVALID_ARG_TYPE");
    expect(withSqliteResultCode("text")).toBe("text");
  });
});

describe("NodeSqliteHandle", () => {
  it("copies rows without a prototype into plain objects", () => {
    const row = Object.assign(Object.create(null), { id: 1, name: "a" });
    const handle = new NodeSqliteHandle(fakeDatabase(fakeStatement({ all: () => [row] })));

    const [read] = handle.prepare("SELECT id, name FROM t").all();
    expect(Object.getPrototypeOf(read)).toBe(Object.prototype);
    expect(read).toEqual({ id: 1, name: "a" });
  });

  it("returns array rows as they are after raw(true)", () => {
    const stmt = fakeStatement({ all: () => [["a", "b"]] });
    const handle = new NodeSqliteHandle(fakeDatabase(stmt));

    const prepared = handle.prepare("SELECT a AS k, b AS k FROM t");
    prepared.raw(true);
    expect(prepared.all()).toEqual([["a", "b"]]);
    expect(stmt.returnArrays).toEqual([true]);
  });

  it("returns a BLOB as a Buffer over the same bytes, in object and array rows", () => {
    const bytes = new Uint8Array([9, 1, 2, 9]).subarray(1, 3);
    const row = Object.assign(Object.create(null), { id: 1, data: bytes, none: null });
    const objects = new NodeSqliteHandle(fakeDatabase(fakeStatement({ all: () => [row] })));
    const [read] = objects.prepare("SELECT 1").all();
    expect(Buffer.isBuffer(read.data)).toBe(true);
    expect(read).toEqual({ id: 1, data: Buffer.from([1, 2]), none: null });

    const arrays = new NodeSqliteHandle(
      fakeDatabase(fakeStatement({ all: () => [[1, bytes, null]] })),
    );
    const stmt = arrays.prepare("SELECT 1");
    stmt.raw!(true);
    expect(stmt.all()).toEqual([[1, Buffer.from([1, 2]), null]]);
  });

  it("is a reader exactly when the statement has result columns", () => {
    const select = new NodeSqliteHandle(
      fakeDatabase(fakeStatement({ columns: () => [{ name: "id", type: "INTEGER" }] })),
    ).prepare("SELECT id FROM t");
    const insert = new NodeSqliteHandle(fakeDatabase(fakeStatement())).prepare(
      "INSERT INTO t DEFAULT VALUES",
    );
    expect(select.reader).toBe(true);
    expect(insert.reader).toBe(false);
  });

  it("maps safeIntegers() to setReadBigInts() and reports null declared types", () => {
    const stmt = fakeStatement({ columns: () => [{ name: "m", type: undefined as any }] });
    const prepared = new NodeSqliteHandle(fakeDatabase(stmt)).prepare("SELECT max(n) AS m FROM t");

    prepared.safeIntegers(true);
    expect(stmt.readBigInts).toEqual([true]);
    expect(prepared.columns()).toEqual([{ name: "m", type: null }]);
  });

  it("returns changes and lastInsertRowid from run()", () => {
    const prepared = new NodeSqliteHandle(fakeDatabase(fakeStatement())).prepare("INSERT ...");
    expect(prepared.run(1, "a")).toEqual({ changes: 1, lastInsertRowid: 7 });
  });

  it("names the result code of a failed statement, prepare and exec", () => {
    const failing = () => {
      throw sqliteError(2067, "UNIQUE constraint failed: t.s");
    };
    const handle = new NodeSqliteHandle(
      fakeDatabase(fakeStatement({ run: failing, all: failing }), { exec: failing }),
    );
    for (const call of [
      () => handle.prepare("INSERT ...").run(1),
      () => handle.prepare("SELECT ...").all(),
      () => handle.exec("COMMIT"),
    ]) {
      expect(call).toThrow(expect.objectContaining({ code: "SQLITE_CONSTRAINT_UNIQUE" }));
    }

    const badSql = new NodeSqliteHandle(
      fakeDatabase(fakeStatement(), {
        prepare: () => {
          throw sqliteError(1, "no such table: nope");
        },
      }),
    );
    expect(() => badSql.prepare("SELECT * FROM nope")).toThrow(
      expect.objectContaining({ code: "SQLITE_ERROR" }),
    );
  });

  it("reports open until close(), and closes the database once", () => {
    const db = fakeDatabase(fakeStatement());
    const handle = new NodeSqliteHandle(db);
    expect(handle.open).toBe(true);
    handle.close();
    handle.close();
    expect(handle.open).toBe(false);
    expect(db.close).toHaveBeenCalledTimes(1);
  });

  it("passes function() through", () => {
    const db = fakeDatabase(fakeStatement());
    const fn = () => 1;
    new NodeSqliteHandle(db).function("regexp", { deterministic: true }, fn);
    expect(db.function).toHaveBeenCalledWith("regexp", { deterministic: true }, fn);
  });
});

describe("openNodeSqlite / missingNodeSqliteFeatures", () => {
  it("opens the database with better-sqlite3's lock wait", () => {
    const seen: unknown[] = [];
    class DatabaseSync {
      constructor(...args: unknown[]) {
        seen.push(args);
      }
      prepare() {
        return fakeStatement();
      }
      exec() {}
      function() {}
      close() {}
    }
    const handle = openNodeSqlite({ DatabaseSync: DatabaseSync as any }, "app.db");
    expect(handle).toBeInstanceOf(NodeSqliteHandle);
    expect(seen).toEqual([["app.db", { timeout: NODE_SQLITE_BUSY_TIMEOUT_MS }]]);
    expect(NODE_SQLITE_BUSY_TIMEOUT_MS).toBe(5000);
  });

  it("lists the StatementSync members a Node.js release lacks", () => {
    const full = { prototype: { columns() {}, setReturnArrays() {}, setReadBigInts() {} } };
    const node23 = { prototype: { columns() {}, setReadBigInts() {} } };
    const DatabaseSync = class {} as any;

    expect(missingNodeSqliteFeatures({ DatabaseSync, StatementSync: full })).toEqual([]);
    expect(missingNodeSqliteFeatures({ DatabaseSync, StatementSync: node23 })).toEqual([
      "StatementSync.setReturnArrays()",
    ]);
    expect(missingNodeSqliteFeatures({ DatabaseSync })).toHaveLength(3);
  });
});

describe("sqliteModule option", () => {
  const base = { database: ":memory:", entities: [] };

  it.each(["better-sqlite3", "node:sqlite", undefined])("accepts %s for sqlite", (sqliteModule) => {
    expect(() =>
      validateDatabaseClientOptions({ ...base, type: "sqlite", sqliteModule } as any),
    ).not.toThrow();
  });

  it("rejects another value", () => {
    expect(() =>
      validateDatabaseClientOptions({ ...base, type: "sqlite", sqliteModule: "sqlite3" } as any),
    ).toThrow(expect.objectContaining({ code: OrmErrorCode.INVALID_CONFIG }));
  });

  it("rejects the option on a server type", () => {
    let error: unknown;
    try {
      validateDatabaseClientOptions({
        ...base,
        database: "app",
        type: "postgres",
        host: "localhost",
        port: 5432,
        username: "u",
        password: "p",
        sqliteModule: "node:sqlite",
      } as any);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(OrmError);
    expect((error as OrmError).code).toBe(OrmErrorCode.INVALID_CONFIG);
    expect((error as OrmError).message).toContain(
      `'sqliteModule' applies only to type "sqlite", not postgres.`,
    );
  });
});
