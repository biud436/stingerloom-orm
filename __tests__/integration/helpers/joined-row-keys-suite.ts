/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * A query builder that selects a to-many join folds the joined rows into
 * entities by their primary keys. Keys whose text is the same, such as dates
 * within one second or binary keys that are no valid text, folded several
 * rows into one, so the result lacked rows.
 */
import "reflect-metadata";
import { Column, Entity, ManyToOne, OneToMany, PrimaryColumn, RelationColumn, qAlias } from "../../../src";
import type { DatabaseClientOptions } from "../../../src/core/DatabaseClientOptions";
import { ColumnTypeRegistry } from "../../../src/core/ColumnTypeRegistry";
import { createTestConnection, dropTestTable, type TestConnectionResult } from "./test-connection";

// The dependent first, so the tables can be dropped in this order.
const TABLES = ["jrk_child", "jrk_parent"];

const TYPES = {
  jrk_binary: { mysql: "VARBINARY(16)", postgres: "BYTEA", sqlite: "BLOB" },
  jrk_moment: { mysql: "DATETIME(3)", postgres: "TIMESTAMP(3)", sqlite: "TEXT" },
};

const KEYS: Array<[string, keyof typeof TYPES, (n: number) => any]> = [
  ["binary keys", "jrk_binary", (n) => Buffer.from([0xf0 + n, 1])],
  ["dates a millisecond apart", "jrk_moment", (n) => new Date(Date.UTC(2026, 0, 2, 3, 4, 5, n))],
];

export function defineJoinedRowKeysSuite(
  label: string,
  connection: () => Partial<DatabaseClientOptions>,
): void {
  describe.each(KEYS)(`[${label}] joined rows with %s`, (_name, type, key) => {
    let conn: TestConnectionResult;
    let E: { Parent: any; Child: any };

    beforeAll(async () => {
      const first = await createTestConnection({ ...connection(), synchronize: false, logging: false }, () => ({
        entities: [],
      }));
      for (const table of TABLES) await dropTestTable(table);
      await first.cleanup();
      ColumnTypeRegistry.getInstance().register(type, TYPES[type]);
      conn = await createTestConnection({ ...connection(), synchronize: true, logging: false }, () => {
        @Entity({ name: "jrk_parent" })
        class Parent {
          @PrimaryColumn({ type: type as any }) id!: any;
          @Column({ type: "varchar", length: 10 }) name!: string;
          @OneToMany(() => Child, { mappedBy: "parent" }) children!: any[];
        }
        @Entity({ name: "jrk_child" })
        class Child {
          @PrimaryColumn({ type: type as any }) id!: any;
          @Column({ type: "varchar", length: 10 }) name!: string;
          @ManyToOne(() => Parent, (parent) => parent.children)
          @RelationColumn({ name: "parent_id", type: type as any })
          parent!: any;
        }
        E = { Parent, Child };
        return { entities: [Parent, Child] };
      });
      const parents = [1, 2].map((n) => ({ id: key(n), name: `p${n}` }));
      for (const parent of parents) await conn.em.save(E.Parent, parent);
      for (const n of [1, 2, 3, 4]) {
        await conn.em.save(E.Child, { id: key(n), name: `c${n}`, parent: parents[n <= 3 ? 0 : 1] });
      }
    }, 60000);

    afterAll(async () => {
      for (const table of TABLES) await dropTestTable(table);
      await conn.cleanup();
      ColumnTypeRegistry.getInstance().unregister(type);
    }, 60000);

    it("come back as one entity per row", async () => {
      const p = qAlias(E.Parent, "p") as any;
      const rows = (await conn.em
        .createQueryBuilder(p)
        .leftJoinRelationAndSelect("children", "c")
        .orderBy(p.name.asc())
        .getMany()) as any[];
      expect(
        rows.map((row) => [row.name, row.children.map((child: any) => child.name).sort()]),
      ).toEqual([
        ["p1", ["c1", "c2", "c3"]],
        ["p2", ["c4"]],
      ]);
    });
  });
}
