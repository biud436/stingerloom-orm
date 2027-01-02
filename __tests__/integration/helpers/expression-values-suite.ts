/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Plain values inside an expression of the query builder keep their own type:
 * a number a `CASE` gives is a number, and a fraction can be added to an
 * integer column. The helpers that read a text or a number answer alike on
 * every database.
 */
import "reflect-metadata";
import { Column, Entity, Expressions as exp, PrimaryColumn, qAlias } from "../../../src";
import type { DatabaseClientOptions } from "../../../src/core/DatabaseClientOptions";
import { createTestConnection, dropTestTable, type TestConnectionResult } from "./test-connection";

export function defineExpressionValuesSuite(
  label: string,
  connection: () => Partial<DatabaseClientOptions>,
): void {
  describe(`[Integration] ${label}: plain values inside an expression`, () => {
    let conn: TestConnectionResult;
    let em: any;
    let Item: any;
    let i: any;

    /** The value of one expression for each row, by id. */
    const values = async (expression: any) =>
      (await em.createQueryBuilder(Item, "i").select([expression.as("v")]).orderBy({ id: "ASC" }).getRawMany()).map((row: any) => row.v);
    const numbers = async (expression: any) => (await values(expression)).map(Number);
    const ids = async (condition: any) =>
      (await em.createQueryBuilder(Item, "i").where(condition).orderBy({ id: "ASC" }).getMany()).map((row: any) => row.id);

    beforeAll(async () => {
      conn = await createTestConnection({ ...connection(), synchronize: true, logging: false }, () => {
        @Entity({ name: "exv_item" })
        class ValueItem {
          @PrimaryColumn({ type: "int" }) id!: number;
          @Column({ type: "varchar", length: 20 }) name!: string;
          @Column({ type: "int" }) stock!: number;
          @Column({ type: "double" }) weight!: number;
          @Column({ type: "decimal", precision: 12, scale: 2 }) price!: any;
        }
        Item = ValueItem;
        return { entities: [ValueItem] };
      });
      em = conn.em;
      i = qAlias(Item, "i");
      await em.insertMany(Item, [
        { id: 1, name: "9.75", stock: 9, weight: 123456789.125, price: 10.25 },
        { id: 2, name: "héllo", stock: 10, weight: 0.125, price: 3.1 },
      ]);
    });

    afterAll(async () => {
      await dropTestTable("exv_item");
      await conn.cleanup();
    });

    it("a CASE of numbers gives numbers", async () => {
      const rank = exp.iff(i.stock.gt(9), 10, 2);
      expect(await values(rank)).toEqual([2, 10]);
      // As texts, "10" comes before "9".
      expect(await ids(rank.gt(9))).toEqual([2]);
      expect(await values(rank.add(1))).toEqual([3, 11]);
      expect(await values(exp.mapValues(i.name, { "9.75": 1 }, -1))).toEqual([1, -1]);
      expect(await values(exp.iff(i.stock.gt(9), 1, null))).toEqual([null, 1]);
      const sorted = await em.createQueryBuilder(Item, "i").orderBy(rank.desc()).getMany();
      expect(sorted.map((row: any) => row.id)).toEqual([2, 1]);
    });

    it("a CASE of booleans, large numbers and fractions keeps them", async () => {
      expect((await values(exp.iff(i.stock.gt(9), true, false))).map(Boolean)).toEqual([false, true]);
      expect(await numbers(exp.iff(i.stock.gt(9), 5_000_000_000, 0))).toEqual([0, 5_000_000_000]);
      expect(await numbers(exp.iff(i.stock.gt(9), 0.5, 1))).toEqual([1, 0.5]);
      expect(await numbers(exp.iff(i.stock.gt(9), i.stock, 0.5))).toEqual([0.5, 10]);
      expect(await values(exp.iff(i.stock.gt(9), "many", "few"))).toEqual(["few", "many"]);
    });

    it("a fraction works with an integer column", async () => {
      expect(await numbers(i.stock.add(0.5))).toEqual([9.5, 10.5]);
      expect(await numbers(i.stock.mul(1.5).sub(0.25))).toEqual([13.25, 14.75]);
      expect(await numbers(exp.coalesce(i.stock, 0.5))).toEqual([9, 10]);
      expect(await numbers(exp.greatest(i.stock, 9.5))).toEqual([9.5, 10]);
      expect(await ids(i.stock.add(1).gt(10.5))).toEqual([2]);
      expect(await ids(i.stock.mul(1).lt(5_000_000_000))).toEqual([1, 2]);
      // A decimal column stays exact.
      expect(await numbers(i.price.mul(0.1).round(3))).toEqual([1.025, 0.31]);
    });

    it("concat() joins plain values", async () => {
      expect(await values(i.name.concat(" / ", i.stock))).toEqual(["9.75 / 9", "héllo / 10"]);
      expect(await values(i.name.concat("#", 1))).toEqual(["9.75#1", "héllo#1"]);
      expect(await values(i.name.replace("9", 8))).toEqual(["8.75", "héllo"]);
      expect(await values(i.name.indexOf(7))).toEqual([2, -1]);
    });

    it("length() counts characters", async () => {
      expect(await numbers(i.name.length())).toEqual([4, 5]);
      expect(await ids(i.name.length().gt(4))).toEqual([2]);
    });

    it("round(digits) takes any number column", async () => {
      expect(await numbers(i.weight.round(1))).toEqual([123456789.1, 0.1]);
      expect(await numbers(i.price.round(1))).toEqual([10.3, 3.1]);
      expect(await numbers(i.stock.round(1))).toEqual([9, 10]);
    });

    it("floatValue() keeps the fraction and the precision", async () => {
      expect(await values(i.weight.floatValue())).toEqual([123456789.125, 0.125]);
      expect(await values(i.price.floatValue())).toEqual([10.25, 3.1]);
      expect(await values(i.stock.floatValue().div(4))).toEqual([2.25, 2.5]);
    });
  });
}
