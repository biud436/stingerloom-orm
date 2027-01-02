/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * PostgreSQL uses an expression index only for a query that repeats its
 * expression, so the DDL of `@JsonIndex` and the SQL of a QueryDSL condition
 * have to write a path the same way.
 *
 * The tables are temporary and live in one transaction.
 */
import "reflect-metadata";
import { Column, Entity, JsonIndex, PrimaryGeneratedColumn, qAlias, SchemaGenerator } from "../../src";
import { getTestDrivers } from "./helpers/driver-config";
import { createTestConnection, type TestConnectionResult } from "./helpers/test-connection";

const postgres =
  process.env.INTEGRATION_TEST === "true"
    ? getTestDrivers().filter(({ type }) => type === "postgres")
    : [];

const describeEach = postgres.length > 0 ? describe.each(postgres) : describe.skip.each([{ label: "PostgreSQL", options: {} }]);

describeEach("[Integration][$label] QueryDSL conditions use the @JsonIndex of their path", ({ options }: any) => {
  let conn: TestConnectionResult;
  let entities: Record<"jsonb" | "json", any>;

  const entity = (type: "jsonb" | "json") => {
    @Entity({ name: `jip_${type}` })
    class Doc {
      @PrimaryGeneratedColumn() id!: number;
      @Column({ type })
      @JsonIndex({ name: "jip_role", path: "role", using: "btree" })
      @JsonIndex({ name: "jip_email", path: "contact.email", using: "btree" })
      @JsonIndex({ name: "jip_first", path: "tags[0]", using: "btree" })
      doc!: any;
    }
    return Doc;
  };

  beforeAll(async () => {
    conn = await createTestConnection({ ...options, synchronize: false, logging: false }, () => {
      entities = { jsonb: entity("jsonb"), json: entity("json") };
      return { entities: Object.values(entities) };
    });
  });

  afterAll(() => conn.cleanup());

  it.each(["jsonb", "json"] as const)("on a %s column", async (type) => {
    const em: any = conn.em;
    const Doc = entities[type];
    const d = (qAlias(Doc, "d") as any).doc;
    const conditions = {
      jip_role: [d.role.eq("admin"), d.role.in(["admin", "editor"]), d.role.gte("x")],
      jip_email: [d.contact.email.eq("a@x.com"), d.contact.email.between("a", "b")],
      jip_first: [d.path("tags[0]").eq("red")],
    };

    await em.transaction(async (tx: any) => {
      await tx.query(`CREATE TEMPORARY TABLE "jip_${type}" (id serial PRIMARY KEY, doc ${type}) ON COMMIT DROP`);
      for (const ddl of new SchemaGenerator({ dialect: "postgres" }).generateJsonIndexDDL(Doc)) {
        await tx.query(ddl.replace('"public".', ""));
      }
      // The table is empty, and a sequential scan of it costs nothing.
      await tx.query("SET LOCAL enable_seqscan = off");
      for (const [index, list] of Object.entries(conditions)) {
        for (const condition of list) {
          const query = em.createQueryBuilder(Doc, "d").where(condition).toSql();
          const plan = await tx.query(`EXPLAIN ${query.sql}`, query.values);
          expect(plan.map((row: any) => row["QUERY PLAN"]).join("\n")).toContain(index);
        }
      }
    });
  });
});
