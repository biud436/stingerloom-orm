import {
  convertsValues,
  generatedKeyDefault,
  postgresTypeActions,
} from "../../src/core/generators/postgresTypeChange";
import type { ColumnChange } from "../../src/core/generators/SchemaDiff";

const change = (partial: Partial<ColumnChange>): ColumnChange => ({
  tableName: "t",
  columnName: "c",
  columnType: "INTEGER",
  comparisonType: "INTEGER",
  currentType: "character varying",
  currentColumnType: "character varying(20)",
  currentDefault: null,
  ...partial,
});

/** The action that changes the type, for a column without a default. */
const typeAction = (from: string, to: string, direction: "up" | "down" = "up") =>
  postgresTypeActions(
    change({ currentType: from, comparisonType: to }),
    '"c"',
    "NEW",
    direction,
  );

describe("the cast a type change needs", () => {
  it.each([
    ["character varying", "INTEGER", "::NEW"],
    ["text", "UUID", "::NEW"],
    ["text", "JSONB", "::NEW"],
    ["character varying(20)", "USER-DEFINED", "::NEW"],
    ["text", "ARRAY", "::NEW"],
    ["boolean", "INTEGER", "::NEW"],
    // The direct cast would make 2 TRUE; by way of text it is refused.
    ["integer", "BOOLEAN", "::text::NEW"],
  ])("%s to %s", (from, to, cast) => {
    expect(typeAction(from, to)).toEqual([`ALTER COLUMN "c" TYPE NEW USING "c"${cast}`]);
  });

  it.each([
    ["integer", "BIGINT"],
    ["integer", "CHARACTER VARYING"],
    ["character varying", "TEXT"],
    ["USER-DEFINED", "CHARACTER VARYING"],
    ["timestamp without time zone", "TIMESTAMPTZ"],
    // No cast at all: PostgreSQL's own error says so.
    ["bigint", "BOOLEAN"],
    ["integer", "UUID"],
    // Backslashes in the text would be read as escapes.
    ["text", "BYTEA"],
  ])("none for %s to %s", (from, to) => {
    expect(typeAction(from, to)).toEqual(['ALTER COLUMN "c" TYPE NEW']);
  });

  it("reads the text a bytea was written as back in down()", () => {
    expect(typeAction("bytea", "TEXT", "up")).toEqual(['ALTER COLUMN "c" TYPE NEW']);
    expect(typeAction("bytea", "TEXT", "down")).toEqual([
      'ALTER COLUMN "c" TYPE NEW USING "c"::NEW',
    ]);
  });
});

describe("generatedKeyDefault", () => {
  it.each([
    [{ generationStrategy: "uuid" }, null, "(gen_random_uuid())"],
    [{ generationStrategy: "uuid" }, "(gen_random_uuid())::text", "(gen_random_uuid())"],
    [{ generationStrategy: "uuid" }, "uuid_generate_v4()", "(uuid_generate_v4())"],
    [
      { generationStrategy: "uuid" },
      "(extensions.uuid_generate_v4())::text",
      "(extensions.uuid_generate_v4())",
    ],
    [
      { generationStrategy: "uuid" },
      '"My Ext".uuid_generate_v4()',
      '("My Ext".uuid_generate_v4())',
    ],
    [
      { autoIncrement: true },
      `(nextval('"T_id_seq"'::regclass))::text`,
      `(nextval('"T_id_seq"'::regclass))`,
    ],
    [{ autoIncrement: true }, null, undefined],
    [{ generationStrategy: "uuid-v7" }, "'x'::text", undefined],
    [undefined, "now()", undefined],
  ])("%j over %s", (options, current, expected) => {
    expect(generatedKeyDefault(options, current)).toBe(expected);
  });
});

describe("postgresTypeActions", () => {
  it("converts the values, and nothing more on a column without a default", () => {
    const col = change({});
    expect(postgresTypeActions(col, '"c"', "INTEGER", "up")).toEqual([
      'ALTER COLUMN "c" TYPE INTEGER USING "c"::INTEGER',
    ]);
    expect(postgresTypeActions(col, '"c"', "character varying(20)", "down")).toEqual([
      'ALTER COLUMN "c" TYPE character varying(20)',
    ]);
  });

  it("drops the default around the change and sets the declared one", () => {
    const col = change({ defaultValue: 7, currentDefault: "'7'::character varying" });
    expect(postgresTypeActions(col, '"c"', "INTEGER", "up")).toEqual([
      'ALTER COLUMN "c" DROP DEFAULT',
      'ALTER COLUMN "c" TYPE INTEGER USING "c"::INTEGER',
      'ALTER COLUMN "c" SET DEFAULT 7',
    ]);
    expect(postgresTypeActions(col, '"c"', "character varying(20)", "down")).toEqual([
      'ALTER COLUMN "c" DROP DEFAULT',
      'ALTER COLUMN "c" TYPE character varying(20)',
      `ALTER COLUMN "c" SET DEFAULT '7'::character varying`,
    ]);
  });

  it("restores a default the entity does not declare only in down()", () => {
    const col = change({ currentDefault: "'x'::character varying" });
    expect(postgresTypeActions(col, '"c"', "INTEGER", "up")).toEqual([
      'ALTER COLUMN "c" DROP DEFAULT',
      'ALTER COLUMN "c" TYPE INTEGER USING "c"::INTEGER',
    ]);
    expect(postgresTypeActions(col, '"c"', "character varying(20)", "down")).toEqual([
      'ALTER COLUMN "c" TYPE character varying(20)',
      `ALTER COLUMN "c" SET DEFAULT 'x'::character varying`,
    ]);
  });

  it("removes the default of a column declared with `default: null`, both ways", () => {
    const col = change({
      columnType: "VARCHAR(20)",
      comparisonType: "CHARACTER VARYING",
      currentType: "integer",
      defaultValue: null,
      currentDefault: "7",
    });
    expect(postgresTypeActions(col, '"c"', "VARCHAR(20)", "up")).toEqual([
      'ALTER COLUMN "c" DROP DEFAULT',
      'ALTER COLUMN "c" TYPE VARCHAR(20)',
    ]);
    expect(postgresTypeActions(col, '"c"', "integer", "down")).toEqual([
      'ALTER COLUMN "c" TYPE integer USING "c"::integer',
      'ALTER COLUMN "c" SET DEFAULT 7',
    ]);
  });

  it("drops the default of a hand-built change, which does not say if there is one", () => {
    expect(
      postgresTypeActions(change({ currentDefault: undefined }), '"c"', "INTEGER", "up"),
    ).toEqual([
      'ALTER COLUMN "c" DROP DEFAULT',
      'ALTER COLUMN "c" TYPE INTEGER USING "c"::INTEGER',
    ]);
  });

  it("writes only the type where PostgreSQL converts by itself", () => {
    const col = change({
      columnType: "BIGINT",
      comparisonType: "BIGINT",
      currentType: "integer",
      defaultValue: 1,
    });
    expect(convertsValues(col)).toBe(false);
    expect(postgresTypeActions(col, '"c"', "BIGINT", "up")).toEqual([
      'ALTER COLUMN "c" TYPE BIGINT',
    ]);
  });

  it("converts nothing on a nullability change", () => {
    expect(convertsValues(change({ typeChanged: false }))).toBe(false);
  });
});
