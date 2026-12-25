import {
  dropColumnSql,
  indexesBlockingDrops,
} from "../../src/core/generators/columnDropIndexes";

const index = (
  name: string,
  columns: string[] | null,
  options: { unique?: boolean; constraint?: boolean; definition?: string } = {},
) => ({
  name,
  columns,
  unique: options.unique ?? false,
  constraint: options.constraint ?? false,
  definition: options.definition ?? null,
});
const indexesBlockingDrop = (
  column: string,
  indexes: ReturnType<typeof index>[],
  foreignKeys: Array<{ name: string; columns: string[] }>,
  dialect: "mysql" | "postgres" | "sqlite",
) => indexesBlockingDrops([column], indexes, foreignKeys, dialect)[0];
const names = (indexes: Array<{ indexName: string }>) => indexes.map((i) => i.indexName);

describe("indexesBlockingDrops", () => {
  it("is a unique index over several columns on MySQL", () => {
    const indexes = [
      index("PRIMARY", ["b", "id"], { unique: true, constraint: true }),
      index("uq_ab", ["a", "B"], { unique: true }),
      index("uq_b", ["b"], { unique: true }),
      index("ix_ab", ["a", "b"]),
      index("uq_ac", ["a", "c"], { unique: true }),
    ];
    expect(names(indexesBlockingDrop("b", indexes, [], "mysql"))).toEqual(["uq_ab"]);
  });

  it("is none on PostgreSQL", () => {
    expect(indexesBlockingDrop("b", [index("ix_b", ["b"])], [], "postgres")).toEqual([]);
  });

  it("replaces the index of a foreign key only when no other one serves it", () => {
    const unique = index("uq_pb", ["p", "b"], { unique: true });
    const fk = { name: "fk_p", columns: ["p"] };
    const replacements = (...others: ReturnType<typeof index>[]) =>
      indexesBlockingDrop("b", [unique, ...others], [fk], "mysql")[0].replacements;

    expect(replacements()).toEqual([fk]);
    expect(replacements(index("ix_pc", ["p", "c"]))).toEqual([]);
    // The server leaves (p) of this one.
    expect(replacements(index("ix_bp", ["b", "p"]))).toEqual([]);
    expect(replacements(index("ix_cp", ["c", "p"]))).toEqual([fk]);
    // Two of them: one index is enough.
    const two = indexesBlockingDrop(
      "b",
      [unique, index("uq_pbc", ["p", "b", "c"], { unique: true })],
      [fk, { name: "fk_p2", columns: ["P"] }],
      "mysql",
    );
    expect(two.flatMap((i) => i.replacements)).toEqual([fk]);
  });

  it("takes the columns in order, each without what went before it", () => {
    const fk = { name: "fk_a", columns: ["a"] };
    const indexes = [
      index("u1", ["a", "b"], { unique: true }),
      index("u2", ["a", "c"], { unique: true }),
      index("u3", ["b", "c"], { unique: true }),
    ];
    expect(indexesBlockingDrops(["b", "c"], indexes, [fk], "mysql")).toEqual([
      // u2 still serves the foreign key.
      [
        { indexName: "u1", replacements: [] },
        { indexName: "u3", replacements: [] },
      ],
      [{ indexName: "u2", replacements: [fk] }],
    ]);
    expect(
      indexesBlockingDrops(["b", "c"], [index("i", ["b", "c"])], [], "sqlite").map(names),
    ).toEqual([["i"], []]);
  });

  it.each([
    ['CREATE INDEX i ON t ("a") WHERE "state" IS NOT NULL', true],
    ["CREATE INDEX i ON t (a) WHERE State = 1", true],
    ["CREATE INDEX i ON t (a) WHERE [state] = 1", true],
    ["CREATE INDEX i ON t (lower(`state`))", true],
    ['CREATE INDEX "state" ON "state" (a)', false],
    ["CREATE INDEX i ON t (a) WHERE a = 'state'", false],
    ["CREATE INDEX i ON t (state(a))", false],
    ["CREATE INDEX i ON t (states)", false],
    ["CREATE INDEX i ON t (CAST(a AS state))", false],
    ["CREATE INDEX i ON t (CAST(a AS varchar(9)), state)", true],
    ["CREATE INDEX i ON t (a COLLATE state)", false],
    ["CREATE INDEX i ON t (a COLLATE nocase, state)", true],
  ])("reads the definition of a SQLite index: %s", (definition, blocks) => {
    const found = indexesBlockingDrop(
      "state",
      [index("i", null, { definition })],
      [],
      "sqlite",
    );
    expect(found).toHaveLength(blocks ? 1 : 0);
  });

  it("does not take the sort order of a key for a column", () => {
    const definition = 'CREATE INDEX i ON t ("a" DESC)';
    expect(indexesBlockingDrop("desc", [index("i", ["a"], { definition })], [], "sqlite")).toEqual([]);
    expect(
      indexesBlockingDrop("desc", [index("i", ["desc"], { definition })], [], "sqlite"),
    ).toHaveLength(1);
  });

  it("leaves out an index that belongs to a constraint", () => {
    expect(
      indexesBlockingDrop("b", [index("auto", ["b"], { constraint: true })], [], "sqlite"),
    ).toEqual([]);
  });
});

describe("dropColumnSql", () => {
  const blocking = [{ indexName: "uq", replacements: [{ name: "fk", columns: ["p", "q"] }] }];

  it("is one statement on MySQL", () => {
    expect(dropColumnSql("`t`", "b", blocking, "mysql", (n) => `\`${n}\``)).toEqual([
      "ALTER TABLE `t` DROP INDEX `uq`, ADD INDEX `fk` (`p`, `q`), DROP COLUMN `b`",
    ]);
  });

  it("drops the indexes first on SQLite", () => {
    expect(dropColumnSql('"t"', "b", blocking, "sqlite", (n) => `"${n}"`)).toEqual([
      'DROP INDEX "uq"',
      'ALTER TABLE "t" DROP COLUMN "b"',
    ]);
  });
});
