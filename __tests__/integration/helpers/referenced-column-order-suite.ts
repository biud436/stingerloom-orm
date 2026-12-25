/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * The first start with a relation that references a unique column.
 *
 * synchronize created the foreign keys of a table before the unique indexes of
 * the next one, so the servers refused a key whose target was defined later or
 * was the table itself. The second start created it.
 */
import "reflect-metadata";
import { Column, Entity, Index, ManyToOne, OneToOne, PrimaryColumn, RelationColumn, UniqueIndex } from "../../../src";
import { createTestConnection } from "./test-connection";

const code = { type: "varchar", length: 10 } as const;

export function defineReferencedColumnOrderSuite(label: string, options: () => object): void {
  describe(`[Integration/${label}] the first start with a foreign key to a unique column`, () => {
    let conn: any;

    async function boot(entities: () => any[], mode: true | "safe" = true) {
      await conn?.cleanup();
      conn = undefined;
      conn = await createTestConnection(
        { ...options(), synchronize: { mode, continueOnError: false }, logging: false } as any,
        () => ({ entities: entities() }),
      );
    }

    afterEach(async () => {
      // A start that failed leaves tables without a connection of its own.
      conn ??= await createTestConnection({ ...options(), synchronize: false, logging: false } as any);
      if ((options() as any).type === "postgres") {
        await conn.em.query("DROP TABLE IF EXISTS rco_cat, rco_owner CASCADE");
      } else {
        // MySQL refuses to drop either of two tables that reference each other.
        if ((options() as any).type === "mysql") {
          for (const key of await foreignKeys("rco_owner")) {
            await conn.em.query(`ALTER TABLE rco_owner DROP FOREIGN KEY ${key}`);
          }
        }
        for (const table of ["rco_cat", "rco_owner"]) await conn.em.query(`DROP TABLE IF EXISTS ${table}`);
      }
      await conn.cleanup();
      conn = undefined;
    });

    async function foreignKeys(table: string): Promise<string[]> {
      if ((options() as any).type === "sqlite") {
        return (await conn.em.query(`PRAGMA foreign_key_list(${table})`)).map((row: any) => row.table);
      }
      const rows = await conn.em.query(
        "SELECT constraint_name AS name FROM information_schema.table_constraints " +
          `WHERE constraint_type = 'FOREIGN KEY' AND table_name = '${table}'`,
      );
      return rows.map((row: any) => row.name);
    }

    it("creates it when the referenced entity is defined later", async () => {
      await boot(() => {
        @Entity({ name: "rco_cat" })
        class Cat {
          @PrimaryColumn({ type: "int" }) id!: number;
          @RelationColumn({ name: "owner_code", referencedColumn: "code" })
          @ManyToOne(() => Owner, (owner: any) => owner.id)
          owner!: any;
        }
        @Entity({ name: "rco_owner" })
        @UniqueIndex(["code"])
        class Owner {
          @PrimaryColumn({ type: "int" }) id!: number;
          @Column(code) code!: string;
        }
        return [Cat, Owner];
      });
      expect(await foreignKeys("rco_cat")).toHaveLength(1);
    });

    it("creates one that references its own table", async () => {
      await boot(() => {
        @Entity({ name: "rco_cat" })
        @UniqueIndex(["code"])
        class Cat {
          @PrimaryColumn({ type: "int" }) id!: number;
          @Column(code) code!: string;
          @RelationColumn({ name: "mother_code", referencedColumn: "code" })
          @ManyToOne(() => Cat, (cat: any) => cat.id)
          mother!: any;
        }
        return [Cat];
      });
      expect(await foreignKeys("rco_cat")).toHaveLength(1);
    });

    it("creates those of two tables that reference each other, and the indexes on them", async () => {
      await boot(() => {
        @Entity({ name: "rco_owner" })
        @UniqueIndex(["code"])
        class Owner {
          @PrimaryColumn({ type: "int" }) id!: number;
          @Column(code) code!: string;
          @RelationColumn({ name: "favorite_code", referencedColumn: "code" })
          @ManyToOne(() => Cat, (cat: any) => cat.id)
          favorite!: any;
        }
        @Entity({ name: "rco_cat" })
        @UniqueIndex(["code"])
        @Index(["owner_code"], "rco_idx_owner")
        class Cat {
          @PrimaryColumn({ type: "int" }) id!: number;
          @Column(code) code!: string;
          @RelationColumn({ name: "owner_code", referencedColumn: "code" })
          @ManyToOne(() => Owner, (owner: any) => owner.id)
          owner!: any;
        }
        return [Owner, Cat];
      });
      expect(await foreignKeys("rco_owner")).toHaveLength(1);
      expect(await foreignKeys("rco_cat")).toHaveLength(1);
    });

    // An in-memory database is gone with its connection.
    const onServer = (options() as any).type === "sqlite" ? it.skip : it;

    onServer("adds a join column that safe mode does not rename, before its index", async () => {
      const entities = (joinColumn: string) => () => {
        @Entity({ name: "rco_owner" })
        class Owner {
          @PrimaryColumn({ type: "int" }) id!: number;
        }
        @Entity({ name: "rco_cat" })
        class Cat {
          @PrimaryColumn({ type: "int" }) id!: number;
          @RelationColumn({ name: joinColumn })
          @OneToOne(() => Owner)
          owner!: any;
        }
        return [Owner, Cat];
      };
      await boot(entities("ownerId"));
      await boot(entities("owner_id"), "safe");
      expect(await foreignKeys("rco_cat")).toHaveLength(2);
      const index = await conn.em.query(
        (options() as any).type === "postgres"
          ? "SELECT indexdef AS name FROM pg_indexes WHERE tablename = 'rco_cat' AND indexdef LIKE '%UNIQUE%owner_id%'"
          : "SHOW INDEX FROM rco_cat WHERE column_name = 'owner_id' AND non_unique = 0",
      );
      expect(index).toHaveLength(1);
    });
  });
}
