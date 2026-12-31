/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * PostgreSQL: a lazy relation loads the row its key names in the schema the
 * row was read from, also when that is the default schema and the property is
 * read inside a tenant.
 */
import "reflect-metadata";
import { Column, Entity, ManyToOne, MetadataContext, PrimaryGeneratedColumn } from "../../src";
import type { PostgresDriver } from "../../src/dialects/postgres/PostgresDriver";
import { PostgresTenantMigrationRunner } from "../../src/dialects/postgres/PostgresTenantMigrationRunner";
import { createTestConnection, rawQuery, type TestConnectionResult } from "./helpers/test-connection";

const enabled = process.env.INTEGRATION_TEST === "true" && process.env.INTEGRATION_TEST_POSTGRES !== "false";
const tenant = `test_lrt_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;

(enabled ? describe : describe.skip).each(["search_path", "schema_qualified"] as const)(
  "[Integration] PostgreSQL, %s: a lazy relation read in another tenant context",
  (tenantStrategy) => {
    let conn: TestConnectionResult;
    let em: any;
    let Cat: any;

    beforeAll(async () => {
      conn = await createTestConnection(
        {
          type: "postgres",
          host: process.env.PG_HOST || "localhost",
          port: parseInt(process.env.PG_PORT || "5432", 10),
          username: process.env.PG_USER || "postgres",
          password: process.env.PG_PASSWORD || "postgres",
          database: process.env.PG_DATABASE || "multi_tenancy_db",
          synchronize: true,
          logging: false,
          tenantStrategy,
        },
        () => {
          @Entity({ name: "lrt_owner" })
          class LrtOwner {
            @PrimaryGeneratedColumn() id!: number;
            @Column({ type: "varchar", length: 20 }) name!: string;
          }
          @Entity({ name: "lrt_cat" })
          class LrtCat {
            @PrimaryGeneratedColumn() id!: number;
            @ManyToOne(() => LrtOwner, (owner) => owner.id, { joinColumn: "owner_id", lazy: true })
            owner!: any;
          }
          Cat = LrtCat;
          return { entities: [LrtOwner, LrtCat] };
        },
      );
      em = conn.em;
      await new PostgresTenantMigrationRunner(em.getDriver() as PostgresDriver).ensureSchema(tenant);
      for (const schema of ["public", tenant]) {
        await rawQuery(`INSERT INTO "${schema}"."lrt_owner" (id, name) VALUES (1, 'of ${schema === tenant ? "tenant" : "default"}')`);
        await rawQuery(`INSERT INTO "${schema}"."lrt_cat" (id, owner_id) VALUES (1, 1)`);
      }
    }, 60000);

    afterAll(async () => {
      await rawQuery(`DROP SCHEMA IF EXISTS "${tenant}" CASCADE`);
      await rawQuery(`DROP TABLE IF EXISTS "public"."lrt_cat", "public"."lrt_owner" CASCADE`);
      await conn.cleanup();
    }, 30000);

    const readCat = () => em.findOne(Cat, { where: { id: 1 } });

    it("loads the row of the default schema inside a tenant", async () => {
      const cat = await readCat();

      const owner = await MetadataContext.run(tenant, async () => cat.owner);

      expect(owner.name).toBe("of default");
    });

    it("loads the row of the tenant outside of it", async () => {
      const cat: any = await MetadataContext.run(tenant, readCat);

      expect((await cat.owner).name).toBe("of tenant");
    });
  },
);
