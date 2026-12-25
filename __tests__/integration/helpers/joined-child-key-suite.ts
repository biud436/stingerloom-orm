/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * The key that the rows of a JOINED hierarchy share, for every kind of key.
 *
 * The child's row took the insert id as its key: 0 for a key the database
 * does not generate, on a server without RETURNING. Of a composite key only
 * the first column was used, by save(), by the joins between the tables, by
 * the foreign key and by the statements that delete and update by key.
 */
import "reflect-metadata";
import {
  Column,
  DeletedAt,
  DiscriminatorColumn,
  DiscriminatorValue,
  Entity,
  Inheritance,
  OneToOne,
  PrimaryColumn,
  PrimaryGeneratedColumn,
  RelationColumn,
  SnakeNamingStrategy,
  raw,
  sql,
} from "../../../src";
import { WriteExecutor } from "../../../src/core/entity-manager/WriteExecutor";
import { DatabaseClient } from "../../../src/DatabaseClient";
import { MetadataContext } from "../../../src/metadata/MetadataContext";
import { createTestConnection } from "./test-connection";

const ROOT = "jck_root";
const CHILD = "jck_child";
const ACCOUNT = "jck_account";

type Key = "generated" | "uuid" | "stated" | "composite" | "named" | "camel" | "date" | "default" | "relation";

function define(key: Key) {
  class Account {
    id!: number;
  }
  PrimaryColumn({ type: "int" })(Account.prototype, "id");
  Entity({ name: ACCOUNT })(Account);

  class Root {
    id!: any;
    account!: Account;
    deletedAt!: Date | null;
    region!: number;
    name!: string;
  }
  if (key === "generated") PrimaryGeneratedColumn()(Root.prototype, "id");
  if (key === "uuid") PrimaryGeneratedColumn("uuid")(Root.prototype, "id");
  if (key === "stated") PrimaryColumn({ type: "varchar", length: 20 })(Root.prototype, "id");
  if (key === "composite") {
    PrimaryColumn({ type: "int" })(Root.prototype, "region");
    PrimaryColumn({ type: "int" })(Root.prototype, "id");
  }
  if (key === "named") {
    PrimaryColumn({ type: "int", name: "region_no" })(Root.prototype, "region");
    PrimaryColumn({ type: "int", name: "animal_no" })(Root.prototype, "id");
  }
  if (key === "camel") PrimaryColumn({ type: "int" })(Root.prototype, "rootNo");
  if (key === "date") PrimaryColumn({ type: "datetime" })(Root.prototype, "id");
  if (key === "default") PrimaryColumn({ type: "varchar", length: 20, default: "k9" })(Root.prototype, "id");
  if (key === "relation") {
    PrimaryColumn({ type: "int" })(Root.prototype, "id");
    OneToOne(() => Account)(Root.prototype, "account");
    RelationColumn({ name: "id" })(Root.prototype, "account");
  }
  Column({ type: "varchar", length: 20 })(Root.prototype, "name");
  DeletedAt()(Root.prototype, "deletedAt");
  Inheritance({ strategy: "JOINED" })(Root);
  DiscriminatorColumn({ name: "kind", type: "varchar", length: 20 })(Root);
  Entity({ name: ROOT })(Root);

  class Child extends Root {
    extra!: string;
  }
  Column({ type: "varchar", length: 20 })(Child.prototype, "extra");
  DiscriminatorValue("child")(Child);
  Entity({ name: CHILD })(Child);
  return key === "relation" ? { Root, Child, Account } : { Root, Child };
}

export function defineJoinedChildKeySuite(
  label: string,
  type: string,
  options: () => Record<string, any>,
): void {
  /** Runs `body` with the tables of `define(key)`, created for it and dropped again. */
  const connected = async (
    key: Key,
    body: (em: any, entities: ReturnType<typeof define>) => Promise<void>,
    more: Record<string, unknown> = {},
  ) => {
    let entities!: ReturnType<typeof define>;
    const conn = await createTestConnection({ ...options(), synchronize: true, logging: false, ...more }, () => {
      entities = define(key);
      return { entities: Object.values(entities) };
    }).catch(async (error) => {
      // A boot that fails has no cleanup() to give.
      await DatabaseClient.getInstance().close();
      throw error;
    });
    const em: any = conn.em;
    try {
      await body(em, entities);
    } finally {
      for (const table of [CHILD, ROOT, ACCOUNT]) await em.query(`DROP TABLE IF EXISTS ${table}`);
      await conn.cleanup();
    }
  };

  // PostgreSQL always has RETURNING. MySQL has none, and neither do older
  // versions of MariaDB and SQLite.
  const servers = type === "postgres" ? ["with RETURNING"] : ["with RETURNING", "without RETURNING"];

  describe.each(servers)(`[Integration][${label}] save() of a JOINED child, %s`, (server) => {
    beforeEach(() => {
      if (server === "without RETURNING") {
        jest.spyOn(WriteExecutor.prototype as any, "supportsInsertReturning").mockReturnValue(false);
      }
    });
    afterEach(() => jest.restoreAllMocks());

    it.each<[Key, Record<string, unknown>]>([
      ["generated", {}],
      ["uuid", {}],
      ["stated", { id: "k1" }],
    ])("gives both rows a %s key", async (key, stated) => {
      await connected(key, async (em, { Child }) => {
        const item: any = { ...stated, name: "n", extra: "e" };
        const saved = await em.save(Child, item);
        expect(saved).toMatchObject({ ...stated, name: "n", extra: "e" });
        expect(saved.id).toBeTruthy();
        expect(item.id).toBe(saved.id);
        expect(await em.query(`SELECT id FROM ${ROOT}`)).toEqual([{ id: saved.id }]);
        expect(await em.query(`SELECT id FROM ${CHILD}`)).toEqual([{ id: saved.id }]);
      });
    }, 60000);

    it("saves several children with uuid keys, and one of them again", async () => {
      await connected("uuid", async (em, { Child }) => {
        const saved = await em.saveMany(Child, [
          { name: "a", extra: "1" },
          { name: "b", extra: "2" },
        ]);
        expect(saved.map((child: any) => [child.name, child.extra])).toEqual([["a", "1"], ["b", "2"]]);
        await em.save(Child, { ...saved[1], extra: "3" });
        const [read] = await em.find(Child, { where: { id: saved[1].id } });
        expect(read).toMatchObject({ name: "b", extra: "3" });
      });
    }, 60000);

    it("gives both rows a key that a relation states", async () => {
      await connected("relation", async (em, { Child, Account }: any) => {
        const account = await em.save(Account, { id: 4 });
        await em.save(Child, { account, name: "n", extra: "e" });
        expect(await em.query(`SELECT id FROM ${CHILD}`)).toEqual([{ id: 4 }]);
      });
    }, 60000);

    it("refuses a child whose key only the database knows", async () => {
      await connected("default", async (em, { Child }) => {
        const saving = em.save(Child, { name: "n", extra: "e" });
        if (server === "with RETURNING" && type !== "mysql") {
          expect((await saving).id).toBe("k9");
        } else {
          await expect(saving).rejects.toThrow(/does not report it/);
          expect(await em.query(`SELECT id FROM ${ROOT}`)).toEqual([]);
        }
      });
    }, 60000);

    if (type === "mysql" || type === "mariadb") {
      it("takes the key of an AUTO_INCREMENT column the entity does not declare as one", async () => {
        await connected("relation", async (em, { Child, Account }: any) => {
          for (const id of [1, 2]) await em.save(Account, { id });
          await em.query(`SET FOREIGN_KEY_CHECKS = 0`);
          await em.query(`ALTER TABLE ${ROOT} MODIFY COLUMN id INT NOT NULL AUTO_INCREMENT`);
          await em.query(`SET FOREIGN_KEY_CHECKS = 1`);
          await em.save(Child, { name: "n", extra: "a" });
          await em.save(Child, { id: null, name: "n", extra: "b" });
          expect(await em.query(`SELECT id, extra FROM ${CHILD} ORDER BY id`)).toEqual([
            { id: 1, extra: "a" },
            { id: 2, extra: "b" },
          ]);
        });
      }, 60000);
    }

    it("gives both rows a key that a naming strategy names", async () => {
      await connected("camel", async (em, { Child }) => {
        const child = { rootNo: 7, name: "n", extra: "e" };
        expect(await em.save(Child, { ...child })).toMatchObject(child);
        expect(await em.find(Child)).toMatchObject([child]);
        expect(await em.query(`SELECT root_no, extra FROM ${CHILD}`)).toEqual([{ root_no: 7, extra: "e" }]);
      }, { namingStrategy: new SnakeNamingStrategy() });
    }, 60000);

    describe.each<[string, Key, string, string]>([
      ["a composite key", "composite", "region", "id"],
      ["a composite key whose columns have other names", "named", "region_no", "animal_no"],
    ])("with %s", (_, key, regionColumn, idColumn) => {
      /** Two rows that share the first column of the key, and one that does not. */
      const filled = (body: (em: any, entities: { Root: any; Child: any }) => Promise<void>) =>
        connected(key, async (em, entities) => {
          for (const [region, id] of [[3, 5], [3, 6], [4, 5]]) {
            const saved = await em.save(entities.Child, { region, id, name: `n${region}${id}`, extra: `e${region}${id}` });
            expect(saved).toMatchObject({ region, id, name: `n${region}${id}`, extra: `e${region}${id}` });
          }
          await body(em, entities);
        });
      const shown = (rows: any[]) => rows.map((row) => `${row.region}${row.id} ${row.name} ${row.extra}`).sort();
      const all = ["35 n35 e35", "36 n36 e36", "45 n45 e45"];

      it("reads each row once, from the child and from the root", async () => {
        await filled(async (em, { Root, Child }) => {
          expect(shown(await em.find(Child))).toEqual(all);
          expect(shown(await em.find(Root))).toEqual(all);
          expect(shown(await em.createQueryBuilder(Child, "c").getMany())).toEqual(all);
          expect(shown(await em.createQueryBuilder(Root, "r").getMany())).toEqual(all);
          expect(await em.count(Child, { extra: "e36" })).toBe(1);
          expect(await em.count(Child)).toBe(3);
          expect(shown((await em.findWithPage(Child, { page: 1, pageSize: 2, orderBy: { extra: "DESC" } })).data)).toEqual(all.slice(1));
        });
      }, 60000);

      it("updates and deletes only the row the criteria name", async () => {
        await filled(async (em, { Root, Child }) => {
          const one = { region: 3, id: 6 };
          await em.updateMany(Child, { name: "new", extra: "new" }, { where: one });
          expect(shown(await em.find(Child))).toEqual([all[0], "36 new new", all[2]]);
          await em.softDelete(Child, one);
          expect(shown(await em.find(Child))).toEqual([all[0], all[2]]);
          await em.restore(Child, one);
          expect((await em.delete(Child, one)).affected).toBe(1);
          expect(shown(await em.find(Child))).toEqual([all[0], all[2]]);
          expect((await em.delete(Root, { region: 3, id: 5 })).affected).toBe(1);
          expect(shown(await em.find(Root))).toEqual([all[2]]);
          expect(await em.query(`SELECT ${regionColumn} AS region, ${idColumn} AS id FROM ${CHILD}`)).toEqual([{ region: 4, id: 5 }]);
        });
      }, 60000);

      it("keeps a tenant to the rows whose whole key is its own", async () => {
        await connected(
          key,
          async (em, { Child }) => {
            const as = <T>(tenant: string, body: () => Promise<T>) => MetadataContext.run(tenant, body);
            await as("a", () => em.save(Child, { region: 3, id: 5, name: "a", extra: "a" }));
            await as("b", () => em.save(Child, { region: 3, id: 6, name: "b", extra: "b" }));
            await as("a", async () => {
              expect(await em.count(Child)).toBe(1);
              expect(shown(await em.find(Child))).toEqual(["35 a a"]);
              expect(shown(await em.createQueryBuilder(Child, "c").getMany())).toEqual(["35 a a"]);
              expect(shown((await em.findWithCursor(Child, { take: 5, orderBy: "id" })).data)).toEqual(["35 a a"]);
              await em.createUpdateBuilder(Child).set({ extra: "new" }).where(sql`${raw(regionColumn)} = ${3}`).execute();
            });
            expect(await em.query(`SELECT ${idColumn} AS id, extra FROM ${CHILD} ORDER BY ${idColumn}`)).toEqual([
              { id: 5, extra: "new" },
              { id: 6, extra: "b" },
            ]);
          },
          { tenantStrategy: "tenant_column" },
        );
      }, 60000);

      it("references the root's row by every column", async () => {
        await filled(async (em) => {
          const orphan = em.query(`INSERT INTO ${CHILD} (${regionColumn}, ${idColumn}, extra) VALUES (4, 6, 'x')`);
          expect(await orphan.then(() => false, () => true)).toBe(true);
        });
      }, 60000);
    });
  });
}
