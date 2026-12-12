/**
 * Reading a column default back from the catalog and matching it to the
 * declared `@Column({ default })`.
 *
 * The catalog spellings below are the ones PostgreSQL 16, MariaDB 11.8 and
 * MySQL 8 report for columns created with the declared defaults. A mismatch
 * here would make every `migrate:generate` write the same SET DEFAULT again.
 */
import {
  defaultMatches,
  readMySqlDefault,
  readPostgresDefault,
} from "../../src/core/generators/columnDefaults";

const pg = readPostgresDefault;
const mariaDb = (raw: string | null, columnType = "varchar(20)") =>
  readMySqlDefault(raw, "", columnType, true);
const mySql = (raw: string | null, extra = "", columnType = "varchar(20)") =>
  readMySqlDefault(raw, extra, columnType, false);

describe("readPostgresDefault", () => {
  it("has nothing to restore for no default or DEFAULT NULL", () => {
    expect(pg(null)).toEqual({ value: undefined });
    expect(pg("NULL::character varying")).toEqual({ value: { kind: "null" } });
  });

  it("restores a default with the text PostgreSQL printed", () => {
    expect(pg("'it''s \\ x'::character varying")).toEqual({
      value: { kind: "string", value: "it's \\ x" },
      raw: "'it''s \\ x'::character varying",
      sql: "'it''s \\ x'::character varying",
    });
    expect(pg("'-1'::integer").sql).toBe("'-1'::integer");
    expect(pg("CURRENT_TIMESTAMP").sql).toBe("CURRENT_TIMESTAMP");
  });
});

describe("readMySqlDefault", () => {
  it("restores MariaDB's quoted literal as written", () => {
    expect(mariaDb("'it''s \\\\ x'")).toEqual({
      value: { kind: "string", value: "it's \\ x" },
      raw: "'it''s \\\\ x'",
      sql: "'it''s \\\\ x'",
    });
  });

  it("has nothing to restore for MariaDB's NULL", () => {
    expect(mariaDb("NULL").sql).toBeUndefined();
    expect(mariaDb(null).sql).toBeUndefined();
  });

  it("restores MariaDB's numbers bare and its expressions in parentheses", () => {
    expect(mariaDb("1.50", "decimal(10,2)").sql).toBe("1.50");
    expect(mariaDb("current_timestamp()", "datetime").sql).toBe("(CURRENT_TIMESTAMP)");
    expect(mariaDb("uuid()").sql).toBe("(uuid())");
  });

  it("quotes MySQL's bare text literal to restore it, and leaves a number bare", () => {
    expect(mySql("it's \\ x").sql).toBe("'it''s \\\\ x'");
    expect(mySql("0", "", "varchar(20)").sql).toBe("'0'");
    expect(mySql("0", "", "int").sql).toBe("0");
    expect(mySql("1", "", "tinyint(1)").sql).toBe("1");
  });

  it("restores a MySQL expression default in parentheses, without its character set introducer", () => {
    expect(mySql("CURRENT_TIMESTAMP", "DEFAULT_GENERATED", "datetime").sql).toBe(
      "(CURRENT_TIMESTAMP)",
    );
    expect(mySql("_utf8mb4\\'{}\\'", "DEFAULT_GENERATED", "json").sql).toBe("('{}')");
  });
});

describe("defaultMatches", () => {
  it("treats no default and DEFAULT NULL alike", () => {
    expect(defaultMatches(null, pg(null))).toBe(true);
    expect(defaultMatches(null, pg("NULL::character varying"))).toBe(true);
    expect(defaultMatches(null, mariaDb("NULL"))).toBe(true);
    expect(defaultMatches(null, mySql(null))).toBe(true);
    expect(defaultMatches(null, pg("'a'::character varying"))).toBe(false);
    expect(defaultMatches("a", pg(null))).toBe(false);
  });

  it("matches a string to the same text in each server's spelling", () => {
    expect(defaultMatches("it's \\ x", pg("'it''s \\ x'::character varying"))).toBe(true);
    expect(defaultMatches("it's \\ x", mariaDb("'it''s \\\\ x'"))).toBe(true);
    expect(defaultMatches("it's \\ x", mySql("it's \\ x"))).toBe(true);
    expect(defaultMatches("", pg("''::character varying"))).toBe(true);
    expect(defaultMatches("a", pg(`'a'::"public"."status_enum"`))).toBe(true);
    expect(defaultMatches("{}", pg("'{}'::text[]"))).toBe(true);
    expect(defaultMatches("NULL", mariaDb("'NULL'"))).toBe(true);
    expect(defaultMatches("draft", pg("'active'::character varying"))).toBe(false);
  });

  it("matches a number in any spelling", () => {
    expect(defaultMatches(1.5, mariaDb("1.50", "decimal(10,2)"))).toBe(true);
    expect(defaultMatches(1.5, pg("1.5"))).toBe(true);
    expect(defaultMatches(-1, pg("'-1'::integer"))).toBe(true);
    expect(defaultMatches(-1.5, pg("'-1.5'::numeric"))).toBe(true);
    expect(defaultMatches(0, pg("0"))).toBe(true);
    expect(defaultMatches(0, mySql("0", "", "int"))).toBe(true);
    expect(defaultMatches("1.5", mariaDb("1.50", "decimal(10,2)"))).toBe(true);
    expect(defaultMatches(2, pg("1"))).toBe(false);
  });

  it("matches a boolean to true/false or 1/0", () => {
    expect(defaultMatches(true, pg("true"))).toBe(true);
    expect(defaultMatches(true, mariaDb("1", "tinyint(1)"))).toBe(true);
    expect(defaultMatches(false, mySql("0", "", "tinyint(1)"))).toBe(true);
    expect(defaultMatches(false, pg("true"))).toBe(false);
  });

  it("matches the same JSON value however the server spaced or ordered it", () => {
    expect(defaultMatches('{"b":1,"a":[1,2]}', pg(`'{"a": [1, 2], "b": 1}'::jsonb`))).toBe(true);
    expect(defaultMatches('{"a":1}', pg(`'{"a": 2}'::jsonb`))).toBe(false);
  });

  it("matches a date to the same date with a zero time", () => {
    expect(defaultMatches("2020-01-01", mariaDb("'2020-01-01 00:00:00'", "datetime"))).toBe(true);
    expect(defaultMatches("2020-01-01", pg("'2020-01-01'::date"))).toBe(true);
    expect(defaultMatches("2020-01-01", mariaDb("'2020-01-01 10:00:00'", "datetime"))).toBe(false);
  });

  it("matches an expression to the server's spelling of it", () => {
    expect(defaultMatches("(CURRENT_TIMESTAMP)", pg("CURRENT_TIMESTAMP"))).toBe(true);
    expect(defaultMatches("(now())", pg("now()"))).toBe(true);
    expect(defaultMatches("(CURRENT_TIMESTAMP)", pg("now()"))).toBe(true);
    expect(defaultMatches("(CURRENT_TIMESTAMP)", mariaDb("current_timestamp()", "datetime"))).toBe(true);
    expect(defaultMatches("(now())", mariaDb("current_timestamp()", "datetime"))).toBe(true);
    expect(
      defaultMatches("(CURRENT_TIMESTAMP)", mySql("CURRENT_TIMESTAMP", "DEFAULT_GENERATED", "datetime")),
    ).toBe(true);
    expect(defaultMatches("(now())", mySql("now()", "DEFAULT_GENERATED", "datetime"))).toBe(true);
    expect(defaultMatches("(CURRENT_DATE)", pg("CURRENT_DATE"))).toBe(true);
    expect(defaultMatches("(gen_random_uuid())", pg("gen_random_uuid()"))).toBe(true);
    expect(defaultMatches("(uuid())", mariaDb("uuid()"))).toBe(true);
    expect(defaultMatches("('{}'::jsonb)", pg("'{}'::jsonb"))).toBe(true);
    expect(defaultMatches("('{}')", mySql("_utf8mb4\\'{}\\'", "DEFAULT_GENERATED", "json"))).toBe(true);
    expect(defaultMatches("(CURRENT_DATE)", pg("CURRENT_TIMESTAMP"))).toBe(false);
  });

  it("does not match a quoted string to an expression of the same text", () => {
    expect(defaultMatches("CURRENT_TIMESTAMP", pg("CURRENT_TIMESTAMP"))).toBe(false);
    expect(defaultMatches("uuid()", mariaDb("uuid()"))).toBe(false);
  });

  it("leaves a sequence's default alone", () => {
    expect(defaultMatches(0, pg("nextval('t_id_seq'::regclass)"))).toBe(true);
  });
});
