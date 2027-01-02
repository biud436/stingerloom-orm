/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Conditions on a JSON path compare by value: a number by its size, a boolean
 * as a boolean, `null` as null. A `jsonb` and a `json` column answer alike,
 * and so does every database.
 */
import "reflect-metadata";
import { Column, Entity, Expressions, PrimaryColumn, qAlias } from "../../../src";
import type { DatabaseClientOptions } from "../../../src/core/DatabaseClientOptions";
import { createTestConnection, dropTestTable, type TestConnectionResult } from "./test-connection";

const at = (day: number) => new Date(Date.UTC(2027, 0, day));

const DOCS: Record<number, any> = {
  1: { age: 9, ratio: -2.5, text: "9", ok: true, tags: ["a", "b"], deep: { age: 9, note: null }, seen: at(1) },
  2: { age: 18, ratio: 1.5, text: "18", ok: false, tags: [], deep: { age: 18, note: "n" }, seen: at(2) },
  3: { age: 100, ratio: 10.25, text: "100", ok: true, tags: ["c"], deep: { age: 100 }, seen: at(3) },
  4: { age: "none", ok: null, tags: "a", deep: { a: "a" } },
};

export function defineJsonOperandsSuite(
  label: string,
  connection: () => Partial<DatabaseClientOptions>,
): void {
  const sqlite = label === "SQLite";

  describe.each(["jsonb", "json"] as const)(`[Integration] ${label}: conditions on a path of a %s column`, (type) => {
    let conn: TestConnectionResult;
    let em: any;
    let Doc: any;
    let d: any;

    const ids = async (condition: any) =>
      (await em.createQueryBuilder(Doc, "d").where(condition).orderBy({ id: "ASC" }).getMany()).map((row: any) => row.id);

    beforeAll(async () => {
      conn = await createTestConnection({ ...connection(), synchronize: true, logging: false }, () => {
        @Entity({ name: `jop_${type}` })
        class JsonDoc {
          @PrimaryColumn({ type: "int" }) id!: number;
          @Column({ type }) doc!: any;
        }
        Doc = JsonDoc;
        return { entities: [JsonDoc] };
      });
      em = conn.em;
      d = (qAlias(Doc, "d") as any).doc;
      await em.insertMany(Doc, Object.entries(DOCS).map(([id, doc]) => ({ id: Number(id), doc })));
    });

    afterAll(async () => {
      await dropTestTable(`jop_${type}`);
      await conn.cleanup();
    });

    it("compares a number by its size", async () => {
      expect(await ids(d.deep.age.gte(18))).toEqual([2, 3]);
      expect(await ids(d.deep.age.gt(18))).toEqual([3]);
      expect(await ids(d.deep.age.lt(18))).toEqual([1]);
      expect(await ids(d.deep.age.lte(18n))).toEqual([1, 2]);
      expect(await ids(d.deep.age.between(10, 100))).toEqual([2, 3]);
      expect(await ids(d.ratio.lt(0))).toEqual([1]);
      expect(await ids(d.ratio.gt(1.5))).toEqual([3]);
      expect(await ids(d.age.eq(18))).toEqual([2]);
      expect(await ids(d.age.in([9, 100]))).toEqual([1, 3]);
    });

    it("does not fail on a document that holds other text there", async () => {
      expect(await ids(d.age.between(10, 50))).toEqual([2]);
      // MySQL reads the text "none" as the number 0.
      expect(await ids(d.age.lt(18))).toEqual(label === "MySQL" ? [1, 4] : [1]);
    });

    it("compares a boolean as a boolean", async () => {
      expect(await ids(d.ok.eq(true))).toEqual([1, 3]);
      expect(await ids(d.ok.eq(false))).toEqual([2]);
      expect(await ids(d.ok.in([true, false]))).toEqual([1, 2, 3]);
      expect(await ids(Expressions.and(d.ok.notIn([true]), d.ok.isNotNull()))).toEqual([2]);
    });

    it("takes a missing key and a JSON null as null", async () => {
      expect(await ids(d.deep.note.isNull())).toEqual([1, 3, 4]);
      expect(await ids(d.deep.note.isNotNull())).toEqual([2]);
      expect(await ids(d.ok.isNull())).toEqual([4]);
      expect(await ids(d.ok.eq(null))).toEqual([4]);
      expect(await ids(d.ok.neq(null))).toEqual([1, 2, 3]);
      expect(await ids(d.ok.ne(null))).toEqual([1, 2, 3]);
    });

    it("reads a JSON null as null", async () => {
      const rows = await em
        .createQueryBuilder(Doc, "d")
        .select([d.deep.note.as("note"), Expressions.coalesce(d.deep.note, "none").as("filled")])
        .orderBy({ id: "ASC" })
        .getRawMany();
      expect(rows.map((row: any) => [row.note, row.filled])).toEqual([
        [null, "none"],
        ["n", "n"],
        [null, "none"],
        [null, "none"],
      ]);
    });

    it("compares a Date with the ISO string that JSON stores", async () => {
      expect(await ids(d.seen.eq(at(2)))).toEqual([2]);
      expect(await ids(d.seen.gte(at(2)))).toEqual([2, 3]);
      expect(await ids(d.seen.between(at(1), at(2)))).toEqual([1, 2]);
      expect(await ids(d.seen.in([at(3)]))).toEqual([3]);
    });

    it("contains(): a scalar equals the value or an element of the array there", async () => {
      expect(await ids(d.tags.contains("a"))).toEqual([1, 4]);
      expect(await ids(d.tags.contains("z"))).toEqual([]);
      expect(await ids(d.deep.age.contains(18))).toEqual([2]);
      expect(await ids(d.ok.contains(true))).toEqual([1, 3]);
      expect(await ids(d.deep.contains("a"))).toEqual([]);
      if (!sqlite) expect(await ids(d.contains({ deep: { age: 18 } }))).toEqual([2]);
    });

    it("hasKey() finds a key that holds null", async () => {
      expect(await ids(d.hasKey("ok"))).toEqual([1, 2, 3, 4]);
      expect(await ids(d.deep.hasKey("note"))).toEqual([1, 2]);
    });

    it("arrayLength() and typeOf() read the value there", async () => {
      expect(await ids(d.path("tags").typeOf().eq("array"))).toEqual([1, 2, 3]);
      expect(await ids(d.deep.typeOf().eq("object"))).toEqual([1, 2, 3, 4]);
      const arrays = qAlias(Doc, "d") as any;
      const lengths = await em
        .createQueryBuilder(Doc, "d")
        .where(arrays.id.lt(4))
        .andWhere(d.tags.arrayLength().gte(1))
        .orderBy({ id: "ASC" })
        .getMany();
      expect(lengths.map((row: any) => row.id)).toEqual([1, 3]);
    });
  });
}
