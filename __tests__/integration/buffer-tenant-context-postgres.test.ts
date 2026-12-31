/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * PostgreSQL: a write buffer used under several tenants of the schema
 * strategies, where each tenant has tables of its own and the same primary
 * key names a different row in each.
 */
import { bufferPlugin, MetadataContext } from "../../src";
import type { DatabaseClientOptions } from "../../src/core/DatabaseClientOptions";
import type { PostgresDriver } from "../../src/dialects/postgres/PostgresDriver";
import { PostgresTenantMigrationRunner } from "../../src/dialects/postgres/PostgresTenantMigrationRunner";
import { createTestConnection, rawQuery, type TestConnectionResult } from "./helpers/test-connection";
import { defineBufferTenantSuite, defineTenantEntities } from "./helpers/buffer-tenant-suite";

const enabled = process.env.INTEGRATION_TEST === "true" && process.env.INTEGRATION_TEST_POSTGRES !== "false";
const POSTGRES: Partial<DatabaseClientOptions> = {
  type: "postgres",
  host: process.env.PG_HOST || "localhost",
  port: parseInt(process.env.PG_PORT || "5432", 10),
  username: process.env.PG_USER || "postgres",
  password: process.env.PG_PASSWORD || "postgres",
  database: process.env.PG_DATABASE || "multi_tenancy_db",
};
const OWN_TABLES = ["btn_post_tag", "btn_post", "btn_tag", "btn_author", "btn_setting"];

async function connect(tenantStrategy: "search_path" | "schema_qualified") {
  const suffix = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const [a, b] = [`test_btn_a_${suffix}`, `test_btn_b_${suffix}`];
  let entities!: ReturnType<typeof defineTenantEntities>;
  const conn: TestConnectionResult = await createTestConnection(
    { ...POSTGRES, synchronize: true, logging: false, tenantStrategy },
    () => {
      entities = defineTenantEntities({ schema: "public" });
      return { entities: Object.values(entities) };
    },
  );
  conn.em.extend(bufferPlugin());
  const runner = new PostgresTenantMigrationRunner(conn.em.getDriver() as PostgresDriver);
  for (const tenant of [a, b]) {
    await runner.ensureSchema(tenant);
    // The clone takes its keys from the sequence of the default schema. With one
    // of its own, each tenant has rows of the same keys.
    for (const table of ["btn_author", "btn_post", "btn_tag"]) {
      await rawQuery(`CREATE SEQUENCE "${tenant}"."${table}_key" OWNED BY "${tenant}"."${table}"."id"`);
      await rawQuery(`ALTER TABLE "${tenant}"."${table}" ALTER "id" SET DEFAULT nextval('"${tenant}"."${table}_key"')`);
    }
  }
  const tables = [
    ...["public", a, b].flatMap((schema) => OWN_TABLES.map((table) => `"${schema}"."${table}"`)),
    `"public"."btn_region"`,
  ];
  return {
    conn,
    entities,
    a,
    b,
    reset: async () => {
      await rawQuery(`TRUNCATE ${tables.join(", ")} RESTART IDENTITY CASCADE`);
    },
    close: async () => {
      for (const tenant of [a, b]) await rawQuery(`DROP SCHEMA IF EXISTS "${tenant}" CASCADE`);
      for (const table of [...OWN_TABLES, "btn_region"]) {
        await rawQuery(`DROP TABLE IF EXISTS "public"."${table}" CASCADE`);
      }
      await conn.cleanup();
    },
  };
}

if (!enabled) {
  it.skip("needs PostgreSQL", () => undefined);
} else {
  for (const strategy of ["search_path", "schema_qualified"] as const) {
    defineBufferTenantSuite(`PostgreSQL, ${strategy}`, () => connect(strategy));

    describe(`[Integration] PostgreSQL, ${strategy}: a buffer used with and without a tenant`, () => {
      let db: Awaited<ReturnType<typeof connect>>;
      let em: any;

      beforeAll(async () => {
        db = await connect(strategy);
        em = db.conn.em;
      }, 60000);
      afterAll(() => db?.close(), 30000);

      beforeEach(async () => {
        await db.reset();
        await em.save(db.entities.Author, { name: "default", posts: [{ title: "of default" }] });
        await MetadataContext.run(db.a, () =>
          em.save(db.entities.Author, { name: "tenant", posts: [{ title: "of tenant" }] }));
      });

      const names = async (): Promise<string[]> => {
        const [own] = await em.find(db.entities.Author);
        const [tenant] = (await MetadataContext.run(db.a, () => em.find(db.entities.Author))) as any[];
        return [own.name, tenant.name];
      };

      it("writes a row read from the default schema back to it", async () => {
        const buf = em.buffer();
        const author = await buf.findOne(db.entities.Author, { where: { id: 1 } });
        author.name = "changed";

        await MetadataContext.run(db.a, () => buf.flush());

        expect(await names()).toEqual(["changed", "tenant"]);
      });

      it("loads a relation of a row from the default schema there", async () => {
        const buf = em.buffer();
        const author = await buf.findOne(db.entities.Author, { where: { id: 1 } });

        const posts = (await MetadataContext.run(db.a, async () => author.posts)) as any[];

        expect(posts.map((post) => post.title)).toEqual(["of default"]);
      });

      it("loads the row of a reference made outside any tenant from the default schema", async () => {
        const buf = em.buffer();
        const author = buf.getReference(db.entities.Author, 1);
        author.name = "changed";

        await MetadataContext.run(db.a, () => buf.flush());

        expect(await names()).toEqual(["changed", "tenant"]);
      });

      it("inserts what was persisted outside any tenant in the tenant of the flush", async () => {
        const buf = em.buffer();
        buf.persist(Object.assign(new db.entities.Setting(), { name: "theme", value: "dark" }));

        await MetadataContext.run(db.a, () => buf.flush());

        expect(await em.find(db.entities.Setting)).toEqual([]);
        expect(await MetadataContext.run(db.a, () => em.find(db.entities.Setting))).toHaveLength(1);
      });
    });
  }
}
