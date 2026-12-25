import type { ColumnChange } from "../../src/core/generators/SchemaDiff";
import {
  columnChangeSteps,
  type JoinedForeignKey,
  linkColumnChanges,
} from "../../src/core/generators/linkedColumnChanges";

const change = (target: string, columnType: string, extra: Partial<ColumnChange> = {}): ColumnChange => {
  const [tableName, columnName] = target.split(".");
  return { tableName, columnName, columnType, ...extra };
};

/** `a.x:int -> b.y:int`, with more pairs after a comma. */
const foreignKey = (name: string, spec: string): JoinedForeignKey => {
  const pairs = spec.split(", ").map((pair) => pair.split(" -> ").map((side) => side.split(/[.:]/)));
  return {
    name,
    tableName: pairs[0][0][0],
    referencedTable: pairs[0][1][0],
    onDelete: "CASCADE",
    onUpdate: "NO ACTION",
    pairs: pairs.map(([from, to]) => ({
      column: from[1],
      type: from[2] ?? null,
      referencedColumn: to[1],
      referencedType: to[2] ?? null,
    })),
  };
};

describe("linkColumnChanges", () => {
  it("groups the changes that constraints join, directly or through another", () => {
    const changes = [
      change("p.id", "BIGINT(11)"),
      change("c.id", "BIGINT(11)"),
      change("c.p_id", "BIGINT(11)"),
      change("g.c_id", "BIGINT(11)"),
      change("other.n", "BIGINT(11)"),
    ];
    const groups = linkColumnChanges(changes, [
      foreignKey("fk_c_p", "c.p_id:int(11) -> p.id:int(11)"),
      foreignKey("fk_g_c", "g.c_id:int(11) -> c.id:int(11)"),
      foreignKey("fk_unrelated", "x.y:int -> z.id:int"),
    ]);
    expect(
      groups.map((g) => [
        g.columns.map((c) => `${c.tableName}.${c.columnName}`),
        g.foreignKeys.map((fk) => fk.constraintName),
      ]),
    ).toEqual([
      [["p.id", "c.p_id"], ["fk_c_p"]],
      [["c.id", "g.c_id"], ["fk_g_c"]],
    ]);
    expect(groups[0].foreignKeys[0].definition).toBe(
      "FOREIGN KEY (`p_id`) REFERENCES `p` (`id`) ON DELETE CASCADE ON UPDATE NO ACTION",
    );

    // Two constraints on one key are one group.
    const shared = linkColumnChanges(
      [change("p.id", "BIGINT"), change("a.p", "BIGINT"), change("b.p", "BIGINT")],
      [foreignKey("fa", "a.p:int -> p.id:int"), foreignKey("fb", "b.p:int -> p.id:int")],
    );
    expect(shared.map((g) => g.foreignKeys.length)).toEqual([2]);
  });

  it("matches names whatever their case", () => {
    expect(
      linkColumnChanges(
        [change("P.Id", "BIGINT"), change("c.p", "BIGINT")],
        [foreignKey("f", "c.P:int -> p.id:int")],
      ),
    ).toHaveLength(1);
  });

  it.each([
    ["only one side changes", [change("p.id", "BIGINT")], "c.p:int -> p.id:int"],
    ["the signs differ", [change("p.id", "BIGINT")], "c.p:bigint(20) unsigned -> p.id:int"],
    ["a column is in another database", [change("p.id", "BIGINT")], "c.p -> p.id:bigint"],
    [
      "the other database has a table of the same name",
      [change("p.id", "BIGINT"), change("c.p", "BIGINT")],
      "c.p:int -> p.id",
    ],
    [
      "the precisions differ",
      [
        change("p.id", "DECIMAL", { expectedPrecision: 12, expectedScale: 2 }),
        change("c.p", "DECIMAL", { expectedPrecision: 10, expectedScale: 2 }),
      ],
      "c.p:int -> p.id:int",
    ],
    [
      "another column of the key does not fit",
      [change("p.a", "BIGINT"), change("c.a", "BIGINT"), change("p.b", "BIGINT")],
      "c.a:int -> p.a:int, c.b:int -> p.b:int",
    ],
  ])("leaves the constraint alone when %s", (_title, changes, spec) => {
    expect(linkColumnChanges(changes, [foreignKey("f", spec)])).toEqual([]);
  });

  it("leaves a whole group alone when one of its constraints does not fit", () => {
    expect(
      linkColumnChanges(
        [change("p.id", "BIGINT"), change("a.p", "BIGINT")],
        [foreignKey("fa", "a.p:int -> p.id:int"), foreignKey("fb", "b.p:int -> p.id:int")],
      ),
    ).toEqual([]);
  });

  it.each([
    ["a longer string", [change("p.id", "VARCHAR(40)")], "c.p:varchar(10) -> p.id:varchar(10)"],
    ["char and varchar", [change("p.id", "CHAR(36)")], "c.p:varchar(36) -> p.id:varchar(36)"],
    ["a display width", [change("p.id", "BIGINT(11)")], "c.p:bigint(20) -> p.id:int(11)"],
  ])("takes %s on one side", (_title, changes, spec) => {
    expect(linkColumnChanges(changes, [foreignKey("f", spec)])).toHaveLength(1);
  });

  it("tells changes of length only from the others", () => {
    const longer = linkColumnChanges(
      [change("p.id", "VARCHAR(40)")],
      [foreignKey("f", "c.p:varchar(10) -> p.id:varchar(10)")],
    );
    expect(longer[0].lengthsOnly).toBe(true);
    const other = linkColumnChanges(
      [change("p.id", "VARCHAR(40)"), change("c.p", "VARCHAR(40)")],
      [foreignKey("f", "c.p:int -> p.id:int")],
    );
    expect(other[0].lengthsOnly).toBeUndefined();
  });

  it("does not count a change of nullability only", () => {
    expect(
      linkColumnChanges(
        [change("c.p", "INT", { typeChanged: false })],
        [foreignKey("f", "c.p:int -> p.id:int")],
      ),
    ).toEqual([]);
  });
});

describe("columnChangeSteps", () => {
  it("keeps the order and places a group where its first column is", () => {
    const [a, b, c] = [change("t.a", "INT"), change("t.b", "INT"), change("t.c", "INT")];
    const group = { columns: [a, c], foreignKeys: [] };
    expect(columnChangeSteps([a, b, c], [group])).toEqual([
      group,
      { columns: [b], foreignKeys: [] },
    ]);
    expect(columnChangeSteps([a], undefined)).toEqual([{ columns: [a], foreignKeys: [] }]);
  });
});
