import { readSqliteTableSql } from "../../src/introspection/catalog/sqliteTableSql";

describe("readSqliteTableSql", () => {
  const checks = (sql: string) => readSqliteTableSql(sql).checks;

  it("reads column and table CHECK constraints with their names", () => {
    expect(
      checks(`CREATE TABLE t (
        price INTEGER NOT NULL CHECK (price > 0),
        kind TEXT CONSTRAINT "known kind" CHECK (kind IN ('a', 'b')),
        a INTEGER, b INTEGER,
        CONSTRAINT ab CHECK (a < b),
        check((a + b) > 0)
      )`),
    ).toEqual([
      { definition: "CHECK (price > 0)" },
      { name: "known kind", definition: "CHECK (kind IN ('a', 'b'))" },
      { name: "ab", definition: "CHECK (a < b)" },
      { definition: "CHECK ((a + b) > 0)" },
    ]);
  });

  it("does not take text, comments or names for a constraint", () => {
    expect(
      checks(`CREATE TABLE "check (x)" (
        "check" INTEGER, [check] TEXT, \`check\` TEXT DEFAULT 'CHECK (x), it''s',
        -- CHECK (old > 0),
        /* CHECK (older > 0) */
        checked INTEGER DEFAULT (length('CHECK ('))
      )`),
    ).toEqual([]);
  });

  it("keeps a parenthesis inside a string out of the count", () => {
    expect(checks("CREATE TABLE t (a TEXT CHECK (a <> ')' AND a <> '('), b INTEGER CHECK (b > 0))")).toEqual([
      { definition: "CHECK (a <> ')' AND a <> '(')" },
      { definition: "CHECK (b > 0)" },
    ]);
  });

  it("leaves the comments out of an expression", () => {
    expect(checks("CREATE TABLE t (a TEXT CHECK (a <> '--' -- not a dash\n AND /* nor empty */ a <> ''))")).toEqual([
      { definition: "CHECK (a <> '--'  \n AND   a <> '')" },
    ]);
  });

  it("reads a column's collation, not one inside an index or an expression", () => {
    const { collations } = readSqliteTableSql(
      `CREATE TABLE t (Name TEXT COLLATE NOCASE, "a b" TEXT COLLATE "RTRIM", c TEXT CHECK (c = 'x' COLLATE NOCASE), UNIQUE (c COLLATE NOCASE))`,
    );
    expect([...collations]).toEqual([
      ["name", "NOCASE"],
      ["a b", "RTRIM"],
    ]);
  });

  it("reads the foreign keys that are checked at COMMIT", () => {
    const { deferredKeys } = readSqliteTableSql(
      `CREATE TABLE t (
        A_id INTEGER REFERENCES a (id) DEFERRABLE INITIALLY DEFERRED,
        b_id INTEGER REFERENCES b (id) NOT DEFERRABLE INITIALLY DEFERRED,
        c_id INTEGER REFERENCES c (id) DEFERRABLE INITIALLY IMMEDIATE,
        d_id INTEGER REFERENCES d (id) DEFERRABLE,
        x INTEGER, "y z" INTEGER,
        CONSTRAINT xy FOREIGN KEY (x, "y z") REFERENCES e (x, y) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED
      )`,
    );
    expect(deferredKeys).toEqual([["a_id"], ["x", "y z"]]);
  });

  it.each<[string, boolean]>([
    ["CREATE TABLE t (id INTEGER PRIMARY KEY) WITHOUT ROWID", true],
    ["CREATE TABLE t (id INTEGER PRIMARY KEY) STRICT, without /* no */ rowid", true],
    ["CREATE TABLE t (id INTEGER PRIMARY KEY)", false],
    ["CREATE TABLE t (id INTEGER PRIMARY KEY /* not WITHOUT ROWID */) -- WITHOUT ROWID", false],
    ["CREATE TABLE t (id INTEGER PRIMARY KEY, note TEXT DEFAULT 'WITHOUT ROWID')", false],
    ['CREATE TABLE "WITHOUT ROWID" (id INTEGER PRIMARY KEY)', false],
  ])("finds the rowid option of %s", (statement, expected) => {
    expect(readSqliteTableSql(statement).withoutRowid).toBe(expected);
  });

  it.each(["", "CREATE TABLE x", "CREATE TABLE x (…)", "CREATE TABLE x (a CHECK (", "CREATE TABLE x (a CHECK"])(
    "reads nothing from %j",
    (statement) => {
      expect(readSqliteTableSql(statement)).toEqual({
        checks: [], collations: new Map(), deferredKeys: [], withoutRowid: false, autoincrement: false,
      });
    },
  );
});
