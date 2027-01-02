/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * The values of query builder conditions: every method that compares a column
 * with a value compares it as the column stores it, and `where()` means the
 * same inside a group as outside one.
 */
import "reflect-metadata";
import sql from "sql-template-tag";
import { Column, Entity, ManyToOne, OneToMany, PrimaryColumn } from "../../../src";
import type { DatabaseClientOptions } from "../../../src/core/DatabaseClientOptions";
import { createTestConnection, dropTestTable, type TestConnectionResult } from "./test-connection";

const cents = {
  to: (value: number | null) => (value === null ? null : Math.round(value * 100)),
  from: (value: number | null) => (value === null ? null : Number(value) / 100),
};

export function defineBuilderOperandsSuite(
  label: string,
  connection: () => Partial<DatabaseClientOptions>,
): void {
  describe(`[Integration] ${label}: values of query builder conditions`, () => {
    let conn: TestConnectionResult;
    let em: any;
    let E: { Shop: any; Item: any };

    const names = async (build: (qb: any) => any) => {
      const qb = em.createQueryBuilder(E.Item, "i");
      build(qb);
      return (await qb.orderBy({ id: "ASC" }).getMany()).map((item: any) => item.name);
    };

    beforeAll(async () => {
      conn = await createTestConnection({ ...connection(), synchronize: true, logging: false }, () => {
        @Entity({ name: "bop_shop" })
        class Shop {
          @PrimaryColumn({ type: "int" }) id!: number;
          @OneToMany(() => Item, { mappedBy: "shop" }) items!: any[];
        }
        @Entity({ name: "bop_item" })
        class Item {
          @PrimaryColumn({ type: "int" }) id!: number;
          @Column({ type: "varchar", length: 20 }) name!: string;
          @Column({ name: "price_cents", type: "int", nullable: true, transformer: cents }) price!: number | null;
          @Column({ type: "jsonb", nullable: true }) note!: any;
          @Column({
            type: "date",
            transformer: { to: (value: any) => value.at, from: (value: any) => ({ at: new Date(value) }) },
          })
          day!: { at: Date };
          @ManyToOne(() => Shop, (shop: any) => shop.items, { joinColumn: "shop_id" }) shop!: any;
        }
        E = { Shop, Item };
        return { entities: [Shop, Item] };
      });
      em = conn.em;
      await em.insertMany(E.Shop, [{ id: 1 }, { id: 2 }]);
      const at = (day: number) => ({ at: new Date(2027, 0, day) });
      await em.insertMany(E.Item, [
        { id: 1, name: "ann", price: 1, note: "x", day: at(1), shop: { id: 1 } },
        { id: 2, name: "bob", price: 2, note: "y", day: at(2), shop: { id: 1 } },
        { id: 3, name: "cat", price: 3, note: "z", day: at(3), shop: { id: 2 } },
        { id: 4, name: "dan", price: null, note: null, day: at(4), shop: { id: 2 } },
      ]);
    }, 30000);

    afterAll(async () => {
      for (const table of ["bop_item", "bop_shop"]) await dropTestTable(table).catch(() => undefined);
      await conn?.cleanup();
    }, 15000);

    const cases: [string, any[], string[]][] = [
      ["a value", ["price", 2], ["bob"]],
      ["an array", ["price", [1, 3]], ["ann", "cat"]],
      ["null", ["price", null], ["dan"]],
      ["=", ["price", "=", 2], ["bob"]],
      ["= null", ["price", "=", null], ["dan"]],
      ["!=", ["price", "!=", 2], ["ann", "cat"]],
      ["<> null", ["price", "<>", null], ["ann", "bob", "cat"]],
      [">", ["price", ">", 2], ["cat"]],
      [">=", ["price", ">=", 2], ["bob", "cat"]],
      ["<", ["price", "<", 2], ["ann"]],
      ["<=", ["price", "<=", 2], ["ann", "bob"]],
      ["IN", ["price", "IN", [1, 2]], ["ann", "bob"]],
      ["IN with one value", ["price", "IN", 2], ["bob"]],
      ["NOT IN", ["price", "not in", [1, 2]], ["cat"]],
      ["BETWEEN", ["price", "BETWEEN", [1, 2]], ["ann", "bob"]],
      ["IS NULL", ["price", "IS NULL", null], ["dan"]],
      ["IS NOT NULL", ["price", "IS NOT NULL", null], ["ann", "bob", "cat"]],
      ["LIKE", ["name", "LIKE", "b%"], ["bob"]],
      ["NOT LIKE", ["name", "NOT LIKE", "b%"], ["ann", "cat", "dan"]],
      ["ILIKE", ["name", "ILIKE", "B%"], ["bob"]],
      ["a sql fragment", ["price", sql`${200}`], ["bob"]],
      ["> a sql fragment", ["price", ">", sql`${200}`], ["cat"]],
      ["an alias", ["i.price", 2], ["bob"]],
      ["a database column", ["price_cents", 2], ["bob"]],
      ["a transformer that gives a Date", ["day", { at: new Date(2027, 0, 2) }], ["bob"]],
    ];

    it.each(cases)("where() with %s", async (_name, args, expected) => {
      expect(await names((qb) => qb.where(...args))).toEqual(expected);
      expect(await names((qb) => qb.andWhereGroup((g: any) => g.where(...args)))).toEqual(expected);
      expect(await names((qb) => qb.where("id", 0).orWhereGroup((g: any) => g.where(...args)))).toEqual(expected);
    });

    const lists: [string, (target: any) => any, string[]][] = [
      ["whereIn()", (q) => q.whereIn("price", [1, 2]), ["ann", "bob"]],
      ["whereNotIn()", (q) => q.whereNotIn("price", [1, 2]), ["cat"]],
      ["whereNotIn() with a sql fragment", (q) => q.whereNotIn("price", [1, sql`${200}`]), ["cat"]],
      ["whereNotIn() with no value", (q) => q.whereNotIn("price", []), ["ann", "bob", "cat", "dan"]],
      ["whereBetween()", (q) => q.whereBetween("price", 2, 3), ["bob", "cat"]],
      ["whereBetween() with an alias", (q) => q.whereBetween("i.price", 2, 3), ["bob", "cat"]],
      [
        "whereBetween() with a transformer that gives a Date",
        (q) => q.whereBetween("day", { at: new Date(2027, 0, 2) }, { at: new Date(2027, 0, 3) }),
        ["bob", "cat"],
      ],
      ["whereLike()", (q) => q.whereLike("name", "b%"), ["bob"]],
    ];

    it.each(lists)("%s", async (_name, build, expected) => {
      expect(await names(build)).toEqual(expected);
      expect(await names((qb) => qb.andWhereGroup(build))).toEqual(expected);
    });

    it("the columns of a joined entity", async () => {
      const shops = async (build: (qb: any) => any) => {
        const qb = em.createQueryBuilder(E.Shop, "s").innerJoin(E.Item, "p", (join: any) => join.on("p.shop_id", "=", "s.id"));
        build(qb);
        return (await qb.orderBy({ id: "ASC" }).getMany()).map((shop: any) => shop.id);
      };
      expect(await shops((qb) => qb.whereNotIn("p.price", [1, 2]))).toEqual([2]);
      expect(await shops((qb) => qb.whereBetween("p.price", 2.5, 3))).toEqual([2]);
      expect(await shops((qb) => qb.andWhereGroup((g: any) => g.where("p.price", 3)))).toEqual([2]);
    });

    it("onVal() of a join with null", async () => {
      const joined = (operator: string) =>
        names((qb) =>
          qb.innerJoin(E.Item, "j", (join: any) => join.on("j.id", "=", "i.id").onVal("j.price", operator, null)),
        );
      expect(await joined("=")).toEqual(["dan"]);
      expect(await joined("!=")).toEqual(["ann", "bob", "cat"]);
      expect(await joined("<>")).toEqual(["ann", "bob", "cat"]);
    });

    it("whereHas() and withCount() callbacks", async () => {
      const shops = await em
        .createQueryBuilder(E.Shop, "s")
        .whereHas("items", (sub: any) => sub.whereNotIn("price", [1, 2]))
        .getMany();
      expect(shops.map((shop: any) => shop.id)).toEqual([2]);
      const counts = await em
        .createQueryBuilder(E.Shop, "s")
        .select(["id"])
        .withCount("items", "n", (sub: any) => sub.whereBetween("price", 1, 2))
        .orderBy({ id: "ASC" })
        .getRawMany();
      expect(counts.map((row: any) => Number(row.n))).toEqual([2, 0]);
    });

    it("a plain string for a JSON column", async () => {
      // MySQL compares a JSON column with IN by text, so only = is portable.
      expect(await names((qb) => qb.andWhereGroup((g: any) => g.where("note", "x")))).toEqual(["ann"]);
      expect(await names((qb) => qb.andWhereGroup((g: any) => g.where("note", "!=", "x")))).toEqual(["bob", "cat"]);
    });

    it("refuses a BETWEEN without two bounds", async () => {
      const message = /BETWEEN operator requires an array/;
      expect(() => em.createQueryBuilder(E.Item, "i").where("price", "BETWEEN", 2)).toThrow(message);
      expect(() =>
        em.createQueryBuilder(E.Item, "i").andWhereGroup((g: any) => g.where("price", "BETWEEN", 2)),
      ).toThrow(message);
    });
  });
}
