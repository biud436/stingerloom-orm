/* eslint-disable @typescript-eslint/no-explicit-any */
import "reflect-metadata";
import { InheritanceResolver } from "../../src/core/InheritanceResolver";
import { WriteExecutor } from "../../src/core/entity-manager/WriteExecutor";

/** collectBatchInsertResults() on a MySQL whose generated keys are `ids`, for an INSERT that reported the first. */
function collect(ids: number[], transformer?: object, type = "int") {
  class Row {}
  const pk: any = {
    propertyKey: "id",
    name: "id",
    options: { type, primary: true, autoIncrement: true },
    transformer,
  };
  const read = (id: number) => ({ id: (transformer as any)?.from ? (transformer as any).from(id) : id, stored: id });
  const wanted = (where: any): number[] => [where.id].flat().map(Number);
  const executor = Object.create(WriteExecutor.prototype);
  executor.supportsInsertReturning = () => false;
  executor.ctx = {
    propKey: (col: any) => col.propertyKey,
    isMySqlFamily: () => true,
    isSqlite: () => false,
    getInheritanceResolver: () => new InheritanceResolver(),
    findInternal: async (_: any, { where }: any) => ids.filter((id) => wanted(where).includes(id)).map(read),
    findOneInternal: async (_: any, { where }: any) => ids.filter((id) => wanted(where).includes(id)).map(read)[0] ?? null,
  };
  return executor.collectBatchInsertResults(Row, pk, ids.map(() => ({})), { results: { insertId: ids[0], affectedRows: ids.length }, fields: [] }, null, {});
}

describe("reading back the rows of a batched INSERT", () => {
  const transformers = [["none", undefined], ["from alone", { from: (value: any) => `No.${value}` }]] as const;

  it.each(transformers)("refuses keys that are not the derived ones, transformer: %s", async (_, transformer) => {
    await expect(collect([1, 3, 5], transformer)).rejects.toThrow(/inserted 3 rows but could not read back 1 of them/);
  });

  it.each(transformers)("gives each row and its stored key, transformer: %s", async (_, transformer) => {
    const { rows, keys } = await collect([9, 10, 11], transformer);
    expect(rows.map((row: any) => row.stored)).toEqual([9, 10, 11]);
    expect(keys).toEqual([9, 10, 11]);
  });

  it("gives a bigint key that a number can hold as one", async () => {
    const { keys } = await collect([5, 6], { from: Number }, "bigint");
    expect(keys).toEqual([5, 6]);
  });
});
