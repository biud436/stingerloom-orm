/**
 * SQLite In-Memory: sqliteModule "node:sqlite".
 *
 * The database is opened with the SQLite built into Node.js instead of
 * better-sqlite3. These cases pin the places where the two modules differ:
 * error codes, row objects, 64-bit integers, array-mode rows, the regexp
 * function and transactions. Skipped on Node.js releases whose node:sqlite
 * lacks the members the ORM uses (before 22.16, and 23.x).
 *
 * The rest of the SQLite suites run on node:sqlite with
 * STINGERLOOM_TEST_SQLITE_MODULE=node:sqlite.
 */
import "reflect-metadata";
import { Entity } from "../../../src/decorators/Entity";
import { Column } from "../../../src/decorators/Column";
import { PrimaryGeneratedColumn } from "../../../src/decorators/PrimaryGeneratedColumn";
import { ManyToOne } from "../../../src/decorators/ManyToOne";
import { RelationColumn } from "../../../src/decorators/RelationColumn";
import { UniqueIndex } from "../../../src/decorators/UniqueIndex";
import { Relation } from "../../../src/types/Relation";
import { EntityManager } from "../../../src/core/EntityManager";
import { UniqueConstraintViolationError } from "../../../src/errors/UniqueConstraintViolationError";
import { ForeignKeyViolationError } from "../../../src/errors/ForeignKeyViolationError";
import { SqliteConnector } from "../../../src/dialects/sqlite/SqliteConnector";
import { NodeSqliteHandle } from "../../../src/dialects/sqlite/NodeSqliteHandle";
import sql from "../../../src/utils/sqlTag";

function nodeSqliteUsable(): boolean {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const sqlite = require("node:sqlite");
    const proto = sqlite.StatementSync?.prototype ?? {};
    return ["columns", "setReturnArrays", "setReadBigInts"].every(
      (name) => typeof proto[name] === "function",
    );
  } catch {
    return false;
  }
}

const describeIfNodeSqlite = nodeSqliteUsable() ? describe : describe.skip;

@Entity({ name: "nsq_author" })
@UniqueIndex(["name"], "uq_nsq_author_name")
class NsqAuthor {
  @PrimaryGeneratedColumn() id!: number;
  @Column({ type: "varchar", length: 100 }) name!: string;
  @Column({ type: "bigint", nullable: true, bigintMode: "string" }) followers!: string | null;
  @Column({ type: "boolean" }) active!: boolean;
}

@Entity({ name: "nsq_book" })
class NsqBook {
  @PrimaryGeneratedColumn() id!: number;
  @Column({ type: "varchar", length: 100 }) title!: string;
  @ManyToOne(() => NsqAuthor, () => undefined)
  @RelationColumn({ name: "author_id", nullable: true })
  author!: Relation<NsqAuthor> | null;
}

describeIfNodeSqlite("[Integration] SQLite: sqliteModule node:sqlite", () => {
  let em: EntityManager;

  beforeAll(async () => {
    em = new EntityManager();
    await em.register({
      type: "sqlite",
      database: ":memory:",
      sqliteModule: "node:sqlite",
      entities: [NsqAuthor, NsqBook],
      synchronize: true,
      logging: false,
    });
  });

  afterAll(async () => {
    await em.propagateShutdown();
  });

  const author = (name: string, extra: Partial<NsqAuthor> = {}) =>
    em.save(NsqAuthor, { name, active: false, followers: null, ...extra });

  it("opens the database with node:sqlite", async () => {
    const connector = (em.getDriver() as unknown as { connector: SqliteConnector }).connector;
    expect(await connector.getConnection()).toBeInstanceOf(NodeSqliteHandle);
    const rows = (await em.query("SELECT sqlite_version() AS v")) as Array<{ v: string }>;
    expect(rows[0].v).toMatch(/^3\./);
  });

  it("saves, finds and updates rows, and returns plain row objects", async () => {
    const saved = await author("ada", { active: true });
    expect(saved.id).toBeGreaterThan(0);

    const found = await em.findOne(NsqAuthor, { where: { id: saved.id } });
    expect(found).toBeInstanceOf(NsqAuthor);
    expect(found!.active).toBe(true);

    const raw = (await em.query(sql`SELECT id, name FROM nsq_author WHERE id = ${saved.id}`)) as any[];
    expect(Object.getPrototypeOf(raw[0])).toBe(Object.prototype);
    expect(raw[0].hasOwnProperty("name")).toBe(true);

    await em.save(NsqAuthor, { id: saved.id, name: "ada lovelace" });
    const updated = await em.findOne(NsqAuthor, { where: { id: saved.id } });
    expect(updated!.name).toBe("ada lovelace");
  });

  it("reports a duplicate key as UniqueConstraintViolationError with the SQLite code", async () => {
    await author("dup");
    const error = await author("dup").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(UniqueConstraintViolationError);
    expect((error as { cause: { code: string } }).cause.code).toBe("SQLITE_CONSTRAINT_UNIQUE");
  });

  it("reports a broken foreign key as ForeignKeyViolationError", async () => {
    const error = await em
      .query(sql`INSERT INTO nsq_book (title, author_id) VALUES (${"orphan"}, ${999999})`)
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ForeignKeyViolationError);
    expect((error as { cause: { code: string } }).cause.code).toBe("SQLITE_CONSTRAINT_FOREIGNKEY");
  });

  it("reads a BIGINT beyond 2^53 losslessly", async () => {
    const big = "9007199254740993";
    const saved = await author("big", { followers: big });
    const found = await em.findOne(NsqAuthor, { where: { id: saved.id } });
    expect(found!.followers).toBe(big);
  });

  it("runs the regexp function behind REGEXP", async () => {
    await author("regex-target");
    const rows = (await em.query(
      sql`SELECT name FROM nsq_author WHERE name REGEXP ${"^regex-"}`,
    )) as Array<{ name: string }>;
    expect(rows.map((r) => r.name)).toEqual(["regex-target"]);
  });

  it("keeps duplicate column names in array mode", async () => {
    const saved = await author("arrays");
    const rows = await em
      .getDriver()!
      .queryWithOptions!(sql`SELECT name AS k, id AS k FROM nsq_author WHERE id = ${saved.id}`, {
        arrayMode: true,
      });
    expect(rows).toEqual([["arrays", saved.id]]);
  });

  it("commits and rolls back transactions", async () => {
    await em
      .transaction(async (tx) => {
        await tx.save(NsqAuthor, { name: "rolled-back", active: false, followers: null });
        throw new Error("abort");
      })
      .catch(() => undefined);
    expect(await em.findOne(NsqAuthor, { where: { name: "rolled-back" } })).toBeNull();

    await em.transaction(async (tx) => {
      await tx.save(NsqAuthor, { name: "committed", active: false, followers: null });
    });
    expect(await em.findOne(NsqAuthor, { where: { name: "committed" } })).not.toBeNull();
  });
});
