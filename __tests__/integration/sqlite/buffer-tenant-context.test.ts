/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * SQLite In-Memory: a write buffer used under several tenants of
 * `tenantStrategy: "tenant_column"`, where one table holds every tenant's rows.
 */
import { bufferPlugin, MetadataContext, OrmErrorCode } from "../../../src";
import { createTestConnection } from "../helpers/test-connection";
import { defineBufferTenantSuite, defineTenantEntities, type TenantConnection } from "../helpers/buffer-tenant-suite";

const TABLES = ["btn_post_tag", "btn_post", "btn_tag", "btn_author", "btn_region", "btn_setting"];

const connect = async (): Promise<TenantConnection> => {
  let entities!: ReturnType<typeof defineTenantEntities>;
  const conn = await createTestConnection(
    { type: "sqlite", database: ":memory:", synchronize: true, logging: false, tenantStrategy: "tenant_column" },
    () => {
      entities = defineTenantEntities();
      return { entities: Object.values(entities) };
    },
  );
  conn.em.extend(bufferPlugin());
  return {
    conn,
    entities,
    a: "a",
    b: "b",
    reset: async () => {
      for (const table of TABLES) await conn.em.getDriver()!.executeRaw(`DELETE FROM "${table}"`);
    },
    close: () => conn.cleanup(),
  };
};

defineBufferTenantSuite("SQLite, tenant_column", connect);

describe("[Integration] SQLite, tenant_column: a write buffer used outside any one tenant", () => {
  let db: TenantConnection;
  let em: any;

  beforeEach(async () => {
    db = await connect();
    em = db.conn.em;
    for (const tenant of ["a", "b"]) {
      await MetadataContext.run(tenant, () => em.save(db.entities.Author, { name: "first", posts: [{ title: "one" }] }));
    }
  });
  afterEach(() => db.close());

  const authors = (): Promise<any[]> =>
    Promise.resolve(MetadataContext.runUnscoped(() => em.find(db.entities.Author, { orderBy: { id: "ASC" } })));

  it("reaches the rows of every tenant with operations queued in an unscoped block", async () => {
    const buf = em.buffer();
    await MetadataContext.runUnscoped(() => {
      buf.updateMany(db.entities.Author, { where: { name: "first" }, set: { name: "changed" } });
      buf.delete(db.entities.Post, { title: "one" });
    });

    await MetadataContext.run("a", () => buf.flush());

    expect((await authors()).map((author) => author.name)).toEqual(["changed", "changed"]);
    expect(await MetadataContext.runUnscoped(() => em.find(db.entities.Post))).toEqual([]);
  });

  it("writes a row read in an unscoped block in its own tenant, and refuses it in another", async () => {
    const buf = em.buffer();
    const [ofA] = (await MetadataContext.runUnscoped(() =>
      buf.find(db.entities.Author, { orderBy: { id: "ASC" }, relations: ["posts"] }))) as any[];
    ofA.name = "changed";
    ofA.posts = [...ofA.posts, Object.assign(new db.entities.Post(), { title: "two" })];

    await expect(MetadataContext.run("b", () => buf.flush())).rejects.toMatchObject({
      code: OrmErrorCode.TENANT_MISMATCH,
    });
    await MetadataContext.run("a", () => buf.flush());

    expect((await authors()).map((author) => author.name)).toEqual(["changed", "first"]);
    expect(await MetadataContext.run("a", () => em.count(db.entities.Post))).toBe(2);
  });

  it("stores what was persisted outside any tenant in the tenant of the flush", async () => {
    const buf = em.buffer();
    buf.persist(Object.assign(new db.entities.Setting(), { name: "theme", value: "dark" }));

    await MetadataContext.run("b", () => buf.flush());

    expect(await MetadataContext.run("b", () => em.count(db.entities.Setting))).toBe(1);
    expect(await MetadataContext.run("a", () => em.count(db.entities.Setting))).toBe(0);
  });
});
