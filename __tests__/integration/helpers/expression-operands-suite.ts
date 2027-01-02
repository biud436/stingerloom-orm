/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * The other side of a comparison, and an argument of a helper, may be any
 * expression: a column, a JSON path, an aggregate or a subquery. Each is
 * rendered into the statement, never bound as an object.
 */
import "reflect-metadata";
import { Column, Entity, Expressions as exp, PrimaryColumn, qAlias } from "../../../src";
import type { DatabaseClientOptions } from "../../../src/core/DatabaseClientOptions";
import { createTestConnection, dropTestTable, type TestConnectionResult } from "./test-connection";

export function defineExpressionOperandsSuite(
  label: string,
  connection: () => Partial<DatabaseClientOptions>,
): void {
  describe(`[Integration] ${label}: expressions as operands`, () => {
    let conn: TestConnectionResult;
    let em: any;
    let Person: any;
    let p: any;

    const query = () => em.createQueryBuilder(Person, "p");
    const ids = async (condition: any) =>
      (await query().where(condition).orderBy({ id: "ASC" }).getMany()).map((row: any) => row.id);
    const values = async (expression: any) =>
      (await query().select([expression.as("v")]).orderBy({ id: "ASC" }).getRawMany()).map((row: any) => row.v);

    beforeAll(async () => {
      conn = await createTestConnection({ ...connection(), synchronize: true, logging: false }, () => {
        @Entity({ name: "exo_person" })
        class OperandPerson {
          @PrimaryColumn({ type: "int" }) id!: number;
          @Column({ type: "varchar", length: 20 }) name!: string;
          @Column({ type: "varchar", length: 20 }) team!: string;
          @Column({ type: "int" }) age!: number;
          @Column({ type: "jsonb", nullable: true }) doc!: any;
        }
        Person = OperandPerson;
        return { entities: [OperandPerson] };
      });
      em = conn.em;
      p = qAlias(Person, "p");
      await em.insertMany(Person, [
        { id: 1, name: "ann", team: "a", age: 9, doc: { name: "ann", age: 10, tags: ["x", "y"] } },
        { id: 2, name: "bob", team: "a", age: 30, doc: { name: "rob", age: 30, tags: [] } },
        { id: 3, name: "cho", team: "b", age: 100, doc: { name: null, age: 18, tags: ["z"] } },
      ]);
    });

    afterAll(async () => {
      await dropTestTable("exo_person");
      await conn.cleanup();
    });

    it("compares a column with a JSON path", async () => {
      expect(await ids(p.name.eq(p.doc.name))).toEqual([1]);
      expect(await ids(p.name.neq(p.doc.name))).toEqual([2]);
      expect(await ids(p.name.in([p.doc.name, "cho"]))).toEqual([1, 3]);
    });

    it("compares a JSON path with a column", async () => {
      expect(await ids(p.doc.name.eq(p.name))).toEqual([1]);
      expect(await ids(p.doc.name.in([p.name, "rob"]))).toEqual([1, 2]);
      expect(await ids(p.doc.age.gt(p.age))).toEqual([1]);
      expect(await ids(p.doc.age.between(p.age, 30))).toEqual([1, 2]);
      expect(await ids(p.doc.age.eq(p.age.stringValue()))).toEqual([2]);
      expect(await ids(p.doc.tags.arrayLength().lt(p.id))).toEqual([2, 3]);
    });

    it("takes a JSON path as an argument of a helper", async () => {
      expect(await values(exp.iff(p.age.gt(20), p.doc.name, "young"))).toEqual(["young", "rob", null]);
      expect(await values(p.name.concat("/", exp.coalesce(p.doc.name, "-")))).toEqual(["ann/ann", "bob/rob", "cho/-"]);
      expect(await values(exp.mapValues(p.doc.name, { ann: "A", rob: "R" }, "?"))).toEqual(["A", "R", "?"]);
      expect((await values(exp.greatest(p.doc.tags.arrayLength(), 1))).map(Number)).toEqual([2, 1, 1]);
      const longest = await query().select([exp.max(p.doc.name).as("v")]).getRawMany();
      expect(longest).toEqual([{ v: "rob" }]);
    });

    it("takes an aggregate as an operand", async () => {
      const spread = p.age.max().sub(p.age.min()).as("v");
      const byTeam = () => query().select([p.team.as("team"), spread]).groupBy(["p.team"]).orderBy({ team: "ASC" });
      expect((await byTeam().getRawMany()).map((row: any) => Number(row.v))).toEqual([21, 0]);
      const wide = await byTeam().having(p.age.max().toScalar().gt(p.age.min())).getRawMany();
      expect(wide.map((row: any) => row.team)).toEqual(["a"]);
      const named = await query().select([exp.iff(p.id.count().gt(2), p.name.max(), "few").as("v")]).getRawMany();
      expect(named).toEqual([{ v: "cho" }]);
    });

    it("compares a derived value with a subquery", async () => {
      const oldest = () => em.createQueryBuilder(Person, "o").select([(qAlias(Person, "o") as any).age.max().as("m")]);
      expect(await ids(p.age.add(0).eq(oldest()))).toEqual([3]);
      expect(await ids(p.age.add(70).gte(oldest()))).toEqual([2, 3]);
    });
  });
}
