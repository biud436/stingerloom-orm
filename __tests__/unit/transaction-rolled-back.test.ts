/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * What a session does after the server has rolled its transaction back, with
 * a connector that records the statements it is sent.
 */
import { MySqlDataSource } from "../../src/dialects/mysql/MySqlDataSource";
import { PostgresDataSource } from "../../src/dialects/postgres/PostgresDataSource";
import { transactionRolledBack } from "../../src/dialects/rollbackFailure";
import { UniqueConstraintViolationError } from "../../src/errors/UniqueConstraintViolationError";

const failure = (message: string, fields: object) => Object.assign(new Error(message), fields);
const DEADLOCK = failure("Deadlock found", { errno: 1213, code: "ER_LOCK_DEADLOCK" });
const ROLLED_BACK = { code: "ORM_TRANSACTION_ROLLED_BACK" };

function connectorWith(errors: Record<string, Error>, commit?: () => void) {
  const sent: string[] = [];
  const connection = { release: jest.fn() };
  const connector: any = {
    getConnection: async () => connection,
    startTransaction: async () => void sent.push("BEGIN"),
    query: async (statement: string) => {
      sent.push(statement);
      await new Promise((resolve) => setImmediate(resolve));
      if (errors[statement]) throw errors[statement];
      return { results: [] };
    },
    commit: async () => {
      sent.push("COMMIT");
      commit?.();
    },
    rollback: async () => void sent.push("ROLLBACK"),
  };
  return { sent, connection, connector };
}

describe("a MySQL session whose transaction the server rolled back", () => {
  async function begin(errors: Record<string, Error>) {
    const fake = connectorWith(errors);
    const session = new MySqlDataSource(fake.connector);
    await session.createConnection();
    await session.startTransaction();
    return { ...fake, session };
  }

  it("sends no statement after the deadlock, and COMMIT fails after a ROLLBACK", async () => {
    const { session, sent } = await begin({ two: DEADLOCK });
    await session.query("one");
    await expect(session.query("two")).rejects.toBe(DEADLOCK);
    await expect(session.query("three")).rejects.toMatchObject({ ...ROLLED_BACK, cause: DEADLOCK });
    await expect(session.savepoint("sp")).rejects.toMatchObject(ROLLED_BACK);
    await expect(session.rollbackTo("sp")).rejects.toMatchObject(ROLLED_BACK);
    await expect(session.commit()).rejects.toMatchObject({ ...ROLLED_BACK, cause: DEADLOCK });
    await session.rollback();
    expect(sent).toEqual(["BEGIN", "one", "two", "ROLLBACK"]);
  });

  it("does not send the statements that were waiting for the one that deadlocked", async () => {
    const { session, sent } = await begin({ one: DEADLOCK });
    const all = await Promise.allSettled(["one", "two", "three"].map((statement) => session.query(statement)));
    expect(all.map((result: any) => result.reason?.code)).toEqual(["ER_LOCK_DEADLOCK", ROLLED_BACK.code, ROLLED_BACK.code]);
    await session.rollback();
    expect(sent).toEqual(["BEGIN", "one", "ROLLBACK"]);
  });

  it("keeps the order of statements issued together, and ROLLBACK and COMMIT wait for them", async () => {
    for (const end of ["commit", "rollback"] as const) {
      const { session, sent } = await begin({ two: failure("Duplicate entry", { errno: 1062 }) });
      const all = Promise.allSettled(["one", "two", "three"].map((statement) => session.query(statement)));
      await session[end]();
      expect((await all).map((result) => result.status)).toEqual(["fulfilled", "rejected", "fulfilled"]);
      expect(sent).toEqual(["BEGIN", "one", "two", "three", end.toUpperCase()]);
    }
  });

  it("starts the next transaction with nothing left of it", async () => {
    const { session, sent } = await begin({ one: DEADLOCK });
    await expect(session.query("one")).rejects.toBe(DEADLOCK);
    await session.rollback();
    await session.createConnection();
    await session.startTransaction();
    await session.query("two");
    await session.commit();
    expect(sent.slice(-3)).toEqual(["BEGIN", "two", "COMMIT"]);
  });

  it("goes on after a deadlock outside a transaction, which rolled back the statement alone", async () => {
    const { connector, sent } = connectorWith({ one: DEADLOCK });
    const session = new MySqlDataSource(connector);
    await session.createConnection();
    await expect(session.query("one")).rejects.toBe(DEADLOCK);
    await session.query("two");
    expect(sent).toEqual(["one", "two"]);
  });
});

describe("a PostgreSQL session whose COMMIT ended in a ROLLBACK", () => {
  const ABORTED = failure("current transaction is aborted", { code: "25P02" });
  const duplicate = failure("duplicate key", { code: "23505" });
  const violation = new UniqueConstraintViolationError("duplicate key", {}, { cause: duplicate });

  async function causeOf(statements: string[], errors: Record<string, Error>): Promise<unknown> {
    const { connector } = connectorWith(errors, () => {
      throw transactionRolledBack(undefined);
    });
    const session = new PostgresDataSource(connector);
    await session.createConnection();
    await session.startTransaction();
    for (const statement of statements) await session.query(statement).catch(() => {});
    const error: any = await session.commit().then(() => null, (e) => e);
    expect(error).toMatchObject(ROLLED_BACK);
    await session.rollback();
    return error.cause;
  }

  it("names the statement that failed first, not the ones refused after it", async () => {
    expect(await causeOf(["one", "two"], { one: duplicate, two: ABORTED })).toBe(duplicate);
    expect(await causeOf(["one", "two"], { one: violation, two: ABORTED })).toBe(violation);
  });

  it("passes over an error of the client and one that a ROLLBACK TO undid", async () => {
    const client = new TypeError("cannot serialize");
    const later = failure("division by zero", { code: "22012" });
    expect(await causeOf(["one", "two"], { one: client, two: duplicate })).toBe(duplicate);
    expect(await causeOf(["one", "ROLLBACK TO sp", "two"], { one: duplicate, two: later })).toBe(later);
  });
});
