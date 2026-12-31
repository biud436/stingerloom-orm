/* eslint-disable @typescript-eslint/no-explicit-any */
import sql, { raw } from "../../utils/sqlTag";
import type { ReferentialAction } from "../../types/ReferentialAction";
import {
  CanonicalType,
  ColumnIR,
  DefaultValue,
  ForeignKeyIR,
  IndexIR,
  sameType,
  TableIR,
} from "../SchemaIR";
import {
  addKeyOption,
  bool,
  CatalogQueryFn,
  CatalogReader,
  CatalogServerInfo,
  DialectTypes,
  field,
  normalizeRows,
  num,
  text,
  TypeFidelity,
} from "./DialectCatalog";
import { parseSqlDefault } from "./sqlLiterals";
import { readSqliteTableSql } from "./sqliteTableSql";
import { OrmError } from "../../errors/OrmError";
import { OrmErrorCode } from "../../errors/OrmErrorCode";

/**
 * Escapes an identifier for `PRAGMA <name>(<ident>)`. PRAGMA arguments cannot
 * be bound, so this is the only sanctioned way to put a name into one.
 */
export function escapeSqliteIdentifier(identifier: string): string {
  if (/[\x00\x1a]/.test(identifier)) {
    throw new OrmError(
      OrmErrorCode.INVALID_QUERY,
      `SQLite identifier '${identifier}' contains a NUL or substitute character.`,
    );
  }
  return `"${identifier.replace(/"/g, '""')}"`;
}

/**
 * Parses a SQLite declared type. SQLite keeps whatever the CREATE TABLE said,
 * so the declared name carries the author's intent (`BOOLEAN`, `DATETIME`);
 * a name it does not know is read by SQLite's own affinity rules.
 *
 * `TEXT(n)` is this ORM's spelling for a varchar on SQLite, so it reads as a
 * bounded string — otherwise a database the ORM created would come back with
 * every varchar turned into unbounded text.
 */
function parseSqliteType(nativeType: string): CanonicalType {
  const native = nativeType.trim();
  const match = /^([a-z][a-z0-9_ ]*?)\s*(?:\(\s*([0-9\s,]*)\))?$/i.exec(native);
  if (!match) return byAffinity(native);
  const name = match[1].toUpperCase().replace(/\s+/g, " ");
  const args = (match[2] ?? "")
    .split(",")
    .map((a) => a.trim())
    .filter((a) => a !== "")
    .map(Number);

  switch (name) {
    case "INTEGER":
    case "INT":
    case "INT4":
    case "MEDIUMINT":
      return { kind: "integer", bytes: 4, unsigned: false };
    case "TINYINT":
      return { kind: "integer", bytes: 1, unsigned: false };
    case "SMALLINT":
    case "INT2":
      return { kind: "integer", bytes: 2, unsigned: false };
    case "BIGINT":
    case "INT8":
    case "UNSIGNED BIG INT":
      return { kind: "integer", bytes: 8, unsigned: false };
    case "BOOLEAN":
    case "BOOL":
      return { kind: "boolean" };
    case "REAL":
    case "DOUBLE":
    case "DOUBLE PRECISION":
    case "FLOAT":
      return { kind: "float", bytes: 8 };
    case "NUMERIC":
    case "DECIMAL":
      return { kind: "decimal", precision: args[0] ?? null, scale: args[1] ?? null };
    case "VARCHAR":
    case "VARYING CHARACTER":
    case "NVARCHAR":
    case "NATIVE CHARACTER VARYING":
      return { kind: "string", fixed: false, length: args[0] ?? null };
    case "CHAR":
    case "CHARACTER":
    case "NCHAR":
    case "NATIVE CHARACTER":
      return args.length > 0
        ? { kind: "string", fixed: true, length: args[0] }
        : { kind: "text", size: "unbounded" };
    case "TEXT":
      return args.length > 0
        ? { kind: "string", fixed: false, length: args[0] }
        : { kind: "text", size: "unbounded" };
    case "CLOB":
      return { kind: "text", size: "unbounded" };
    case "BLOB":
      return { kind: "blob", size: "unbounded" };
    case "UUID":
      return { kind: "uuid" };
    case "JSON":
      return { kind: "json", binary: false };
    case "JSONB":
      return { kind: "json", binary: true };
    case "DATE":
      return { kind: "date" };
    case "DATETIME":
    case "TIMESTAMP":
      return { kind: "timestamp", zone: "local", precision: null };
    case "TIMESTAMPTZ":
      return { kind: "timestamp", zone: "instant", precision: null };
    case "TIME":
      return { kind: "time", withTimeZone: false, precision: null };
    default:
      return byAffinity(native);
  }
}

/** SQLite's type-affinity rules (datatype3.html §3.1), in their order. */
function byAffinity(native: string): CanonicalType {
  const upper = native.toUpperCase();
  if (upper.includes("INT")) return { kind: "integer", bytes: 8, unsigned: false };
  if (upper.includes("CHAR") || upper.includes("CLOB") || upper.includes("TEXT")) {
    return { kind: "text", size: "unbounded" };
  }
  if (upper.includes("BLOB")) return { kind: "blob", size: "unbounded" };
  if (upper.includes("REAL") || upper.includes("FLOA") || upper.includes("DOUB")) {
    return { kind: "float", bytes: 8 };
  }
  return { kind: "other", native };
}

/**
 * The column affinity (datatype3.html §3.1) of the declared types this parser
 * reads into each canonical type — what SQLite actually does with a value.
 * INTEGER and NUMERIC are one class here: the two behave the same except in a
 * CAST expression.
 */
function affinity(t: CanonicalType): string {
  switch (t.kind) {
    case "integer":
    case "boolean":
    case "decimal":
    case "uuid":
    case "json":
    case "date":
    case "time":
    case "timestamp":
    case "enum":
      // INTEGER / INT, and names without a keyword (BOOLEAN, DATETIME, JSON, …).
      return "NUMERIC";
    case "float":
      return "REAL";
    case "string":
    case "text":
      return "TEXT";
    case "blob":
    case "binary":
      return "BLOB";
    case "array":
      return "OTHER";
    case "other":
      return affinityOfName(t.native);
  }
}

function affinityOfName(native: string): string {
  const upper = native.toUpperCase();
  if (upper.includes("INT")) return "NUMERIC";
  if (upper.includes("CHAR") || upper.includes("CLOB") || upper.includes("TEXT")) return "TEXT";
  if (upper.includes("BLOB") || upper.trim() === "") return "BLOB";
  if (upper.includes("REAL") || upper.includes("FLOA") || upper.includes("DOUB")) return "REAL";
  return "NUMERIC";
}

/**
 * SQLite keeps only a column's affinity, so a different declaration with the
 * same affinity stores and compares every value the same way. A different
 * affinity does not — `'123'` stays text under TEXT but becomes an integer
 * under the NUMERIC affinity of a declared `DATETIME` or `JSON`.
 */
function compareSqliteTypes(
  declared: CanonicalType,
  created: CanonicalType,
): TypeFidelity {
  if (sameType(declared, created)) return "exact";
  return affinity(declared) === affinity(created) ? "equivalent" : "different";
}

export const sqliteTypes: DialectTypes = {
  dialect: "sqlite",
  parseType: parseSqliteType,
  compareTypes: compareSqliteTypes,
  foreignKeysCreateIndexes: false,
};

/** A name on its own: a word, or one in brackets or backticks. */
const BARE_NAME = /^(?:((?:[A-Za-z_]|[^\x00-\x7f])(?:[\w$]|[^\x00-\x7f])*)|\[([^\]]*)\]|`((?:[^`]|``)*)`)$/;

/**
 * Parses `PRAGMA table_xinfo(...).dflt_value` — the default's SQL text as declared.
 *
 * `DEFAULT active` is the string `'active'`: SQLite takes a name there for a
 * literal, but refuses `DEFAULT (active)`, where it names a column.
 */
export function parseSqliteDefault(
  raw: string | null | undefined,
): DefaultValue | undefined {
  if (raw === null || raw === undefined || raw.trim() === "") return undefined;
  const value = parseSqlDefault(raw, { doubleQuotedStrings: true });
  const name = value.kind === "expression" ? BARE_NAME.exec(raw.trim()) : null;
  if (!name || /^current_(?:date|time|timestamp)$/i.test(name[0])) return value;
  return { kind: "string", value: name[1] ?? name[2] ?? name[3].replace(/``/g, "`") };
}

function sqliteAction(value: unknown): ReferentialAction {
  const action = (text(value) ?? "").toUpperCase();
  switch (action) {
    case "CASCADE":
    case "SET NULL":
    case "SET DEFAULT":
    case "RESTRICT":
      return action;
    default:
      return "NO ACTION";
  }
}

/** The primary key columns among a table's column rows, in key order. */
function keyOf(columnRows: any[]): string[] {
  return columnRows
    .filter((row) => Number(field(row, "pk")) > 0)
    .sort((a, b) => Number(field(a, "pk")) - Number(field(b, "pk")))
    .map((row) => String(field(row, "name")));
}

/** A virtual table's statement, with the name of its module. */
const VIRTUAL_TABLE = /^\s*CREATE\s+VIRTUAL\s+TABLE\b[\s\S]*?\bUSING\s+["`[]?(\w+)/i;

/** Reads a SQLite database through `sqlite_master` and the table PRAGMAs. */
export class SqliteCatalogReader implements CatalogReader {
  readonly types = sqliteTypes;

  constructor(private readonly query: CatalogQueryFn) {}

  async readServerInfo(): Promise<CatalogServerInfo> {
    return {};
  }

  async listTables(): Promise<string[]> {
    const rows = normalizeRows(
      await this.query(
        "SELECT name AS table_name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY name",
      ),
    );
    // A virtual table such as FTS5 keeps its data in tables of its own, which
    // are not the schema's. SQLite before 3.37 lists none.
    const shadow = new Set(
      normalizeRows(await this.query("PRAGMA table_list"))
        .filter((row) => text(field(row, "schema")) === "main" && text(field(row, "type")) === "shadow")
        .map((row) => text(field(row, "name"))),
    );
    // SQLite goes by the name alone. A table an FTS index names as its content
    // holds the application's rows.
    for (const row of rows) {
      const content = VIRTUAL_TABLE.test(text(field(row, "sql")) ?? "")
        ? /\bcontent\s*=\s*["'`[]?([^"'`\],)\s][^"'`\],)]*)/i.exec(String(field(row, "sql")))
        : null;
      if (content) shadow.delete(await this.tableNamed(content[1].trim()));
    }
    return rows.map((row) => String(field(row, "table_name"))).filter((name) => !shadow.has(name));
  }

  private pragma(name: string, target: string): Promise<any[]> {
    return this.query(
      sql`PRAGMA ${raw(name)}(${raw(escapeSqliteIdentifier(target))})`,
    ).then(normalizeRows);
  }

  private async columnRows(table: string): Promise<any[]> {
    // table_xinfo, not table_info: generated columns are hidden from table_info.
    return (await this.pragma("table_xinfo", table)).filter(
      // hidden = 1 marks a virtual table's hidden columns — not data.
      (row) => Number(field(row, "hidden") ?? 0) !== 1,
    );
  }

  async readTable(name: string): Promise<TableIR> {
    const columnRows = await this.columnRows(name);
    const primaryKey = keyOf(columnRows);
    const statement = await this.createStatement(name);
    const clauses = readSqliteTableSql(statement);

    const columns = columnRows.map((row): ColumnIR => {
      const columnName = String(field(row, "name"));
      const nativeType = text(field(row, "type")) ?? "";
      const hidden = Number(field(row, "hidden") ?? 0);
      const rawDefault = text(field(row, "dflt_value"));
      // Exactly `INTEGER PRIMARY KEY` aliases the rowid, which SQLite fills in
      // itself and which can never be NULL (the pragma still says notnull = 0);
      // `INT PRIMARY KEY` or a WITHOUT ROWID table has no such alias.
      const rowid =
        !clauses.withoutRowid &&
        primaryKey.length === 1 &&
        primaryKey[0] === columnName &&
        nativeType.trim().toUpperCase() === "INTEGER";
      const column: ColumnIR = {
        name: columnName,
        type: parseSqliteType(nativeType),
        nullable: !rowid && !bool(field(row, "notnull")),
        identity: rowid,
        nativeType,
        rawDefault,
      };
      if (hidden === 2 || hidden === 3) {
        column.generatedExpression = "";
      } else {
        const value = parseSqliteDefault(rawDefault);
        if (value) column.default = value;
      }
      const collation = clauses.collations.get(columnName.toLowerCase());
      if (collation && collation.toUpperCase() !== "BINARY") column.collation = collation;
      return column;
    });

    const foreignKeys = await this.readForeignKeys(name);
    // A key that references another table's holds that row's value. SQLite
    // would fill it in only because every such column aliases the rowid.
    if (!clauses.autoincrement) {
      for (const column of columns) {
        if (foreignKeys.some((fk) => fk.columns.length === 1 && fk.columns[0] === column.name)) {
          column.identity = false;
        }
      }
    }
    for (const fk of foreignKeys) {
      const columns = fk.columns.map((column) => column.toLowerCase()).join();
      if (clauses.deferredKeys.some((key) => key.join() === columns)) {
        fk.undeclared = ["DEFERRABLE INITIALLY DEFERRED"];
      }
    }

    const table: TableIR = {
      name,
      columns,
      primaryKey,
      foreignKeys,
      indexes: await this.readIndexes(name),
      constraints: clauses.checks,
    };
    const virtual = VIRTUAL_TABLE.exec(statement);
    if (virtual) table.virtual = virtual[1];
    return table;
  }

  private async createStatement(table: string): Promise<string> {
    const rows = normalizeRows(
      await this.query(
        sql`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ${table} COLLATE NOCASE`,
      ),
    );
    return text(field(rows[0], "sql")) ?? "";
  }

  private async readForeignKeys(table: string): Promise<ForeignKeyIR[]> {
    const rows = await this.pragma("foreign_key_list", table);
    const byId = new Map<number, { fk: ForeignKeyIR; parts: Array<{ seq: number; from: string; to: string | null }> }>();
    for (const row of rows) {
      const id = Number(field(row, "id"));
      let entry = byId.get(id);
      if (!entry) {
        entry = {
          fk: {
            columns: [],
            referencedTable: String(field(row, "table")),
            referencedColumns: [],
            onDelete: sqliteAction(field(row, "on_delete")),
            onUpdate: sqliteAction(field(row, "on_update")),
          },
          parts: [],
        };
        byId.set(id, entry);
      }
      entry.parts.push({
        seq: Number(field(row, "seq")),
        from: String(field(row, "from")),
        to: text(field(row, "to")),
      });
    }

    const result: ForeignKeyIR[] = [];
    for (const { fk, parts } of byId.values()) {
      parts.sort((a, b) => a.seq - b.seq);
      // The catalog has the reference as it was written, and SQLite compares
      // names without case.
      fk.referencedTable = await this.tableNamed(fk.referencedTable);
      const parent = await this.columnRows(fk.referencedTable);
      const names = parent.map((row) => String(field(row, "name")));
      const nameOf = (written: string) =>
        names.find((name) => name === written) ??
        names.find((name) => name.toLowerCase() === written.toLowerCase()) ??
        written;
      // `REFERENCES parent` without a column list points at parent's key.
      const implicit = keyOf(parent);
      parts.forEach((part, i) => {
        fk.columns.push(part.from);
        fk.referencedColumns.push(part.to === null ? (implicit[i] ?? "") : nameOf(part.to));
      });
      result.push(fk);
    }
    return result;
  }

  /** The name a table was created with, however `name` is written. */
  private async tableNamed(name: string): Promise<string> {
    const rows = normalizeRows(
      await this.query(
        sql`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${name} COLLATE NOCASE`,
      ),
    );
    return text(field(rows[0], "name")) ?? name;
  }

  private async readIndexes(table: string): Promise<IndexIR[]> {
    const list = await this.pragma("index_list", table);
    const result: IndexIR[] = [];
    for (const row of list) {
      const name = text(field(row, "name"));
      if (!name || text(field(row, "origin")) === "pk") continue;

      const index: IndexIR = {
        name,
        unique: Number(field(row, "unique")) === 1,
        columns: [],
        unsupported: [],
      };
      if (Number(field(row, "partial") ?? 0) === 1) {
        index.unsupported.push("partial index (WHERE clause)");
      }
      const parts = (await this.pragma("index_xinfo", name))
        .filter((part) => Number(field(part, "key") ?? 1) === 1)
        .sort((a, b) => Number(field(a, "seqno")) - Number(field(b, "seqno")));
      for (const part of parts) {
        const cid = num(field(part, "cid"));
        const column = text(field(part, "name"));
        const collation = (text(field(part, "coll")) ?? "BINARY").toUpperCase();
        if (cid === -2 || column === null) {
          index.unsupported.push("expression key part");
          continue;
        }
        index.columns.push(column);
        if (Number(field(part, "desc") ?? 0) === 1) {
          addKeyOption(index, `DESC on ${column}`);
        }
        if (collation !== "BINARY") {
          index.unsupported.push(`COLLATE ${collation} on ${column}`);
        }
      }
      result.push(index);
    }
    // index_list runs newest first; name order keeps the output stable.
    return result.sort((a, b) => a.name.localeCompare(b.name));
  }
}
