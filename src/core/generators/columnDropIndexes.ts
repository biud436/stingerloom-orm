import type { SchemaDialect } from "./SchemaGenerator";

/**
 * An index that uses a column and keeps the server from dropping it: any index
 * on SQLite, a unique one over several columns on MySQL / MariaDB. PostgreSQL
 * drops the indexes of a column with it.
 */
export interface BlockingIndex {
  indexName: string;
  /**
   * MySQL / MariaDB: indexes to add in its place, for the foreign keys that
   * have no other index on their columns.
   */
  replacements: Array<{ name: string; columns: string[] }>;
}

interface TableIndex {
  name: string;
  unique: boolean;
  constraint: boolean;
  columns: string[] | null;
  definition: string | null;
}

interface TableForeignKey {
  name: string;
  columns: string[];
}

/**
 * The indexes to drop with each of the columns, which are dropped in order:
 * one that goes with a column is not there any more for the next.
 */
export function indexesBlockingDrops(
  columns: string[],
  indexes: TableIndex[],
  foreignKeys: TableForeignKey[],
  dialect: SchemaDialect,
): BlockingIndex[][] {
  if (dialect === "postgres") return columns.map(() => []);
  let current = indexes;
  return columns.map((column) => {
    const name = column.toLowerCase();
    const blocking = current.filter((index) => blocksDrop(index, name, dialect));
    current = current.filter((index) => !blocking.includes(index));
    if (dialect !== "mysql") {
      return blocking.map((index) => ({ indexName: index.name, replacements: [] }));
    }
    // The server takes the column out of the other indexes by itself.
    current = current.map((index) => ({
      ...index,
      columns: index.columns?.filter((key) => key.toLowerCase() !== name) ?? null,
    }));
    return blocking.map((index) => {
      const without = {
        ...index,
        columns: index.columns!.filter((key) => key.toLowerCase() !== name),
      };
      const replacements = foreignKeys.filter((fk) => {
        if (!leads(without, fk.columns)) return false;
        if (current.some((other) => leads(other, fk.columns))) return false;
        current = [...current, { ...without, name: fk.name, unique: false, columns: fk.columns }];
        return true;
      });
      return { indexName: index.name, replacements };
    });
  });
}

function blocksDrop(index: TableIndex, column: string, dialect: SchemaDialect): boolean {
  const holds = index.columns?.some((key) => key.toLowerCase() === column) ?? false;
  if (dialect === "sqlite") {
    return !index.constraint && (holds || mentions(index.definition ?? "", column));
  }
  // In a unique index the remaining columns need not be unique: MariaDB
  // refuses the drop, and MySQL fails on the first duplicate or goes on to
  // enforce the shorter key.
  return holds && index.unique && index.name !== "PRIMARY" && index.columns!.length > 1;
}

/** Whether the index can serve a foreign key: its columns come first. */
function leads(index: TableIndex, columns: string[]): boolean {
  return columns.every(
    (key, i) => key.toLowerCase() === index.columns?.[i]?.toLowerCase(),
  );
}

/** Whether the key or the WHERE clause of a CREATE INDEX statement names a column. */
function mentions(definition: string, column: string): boolean {
  const tokens =
    /'(?:[^']|'')*'|"((?:[^"]|"")*)"|`((?:[^`]|``)*)`|\[([^\]]*)\]|([\p{L}_$][\p{L}\p{N}_$]*)|[()]/gu;
  // The names of the index and the table come before the key.
  let inKey = false;
  let inCastType = false;
  let afterCollate = false;
  for (const token of definition.matchAll(tokens)) {
    if (token[0] === "(") inKey = true;
    if (token[0] === ")") inCastType = false;
    const bare = token[4]?.toLowerCase();
    const name =
      token[1]?.replace(/""/g, '"') ?? token[2]?.replace(/``/g, "`") ?? token[3] ?? bare;
    const isCollation = afterCollate;
    afterCollate = bare === "collate";
    if (!inKey || inCastType || isCollation || name === undefined) continue;
    if (bare === "as") inCastType = true;
    if (name.toLowerCase() !== column) continue;
    if (bare === undefined) return true;
    // Not a sort order, and not the name of a function.
    const isFunction = /^\s*\(/.test(definition.slice(token.index! + bare.length));
    if (bare !== "asc" && bare !== "desc" && !isFunction) return true;
  }
  return false;
}

/** The statements that drop a column and the indexes that keep it from going. */
export function dropColumnSql(
  table: string,
  column: string,
  indexes: BlockingIndex[],
  dialect: SchemaDialect,
  wrap: (name: string) => string,
): string[] {
  const drop = `DROP COLUMN ${wrap(column)}`;
  if (dialect !== "mysql") {
    return [
      ...indexes.map((index) => `DROP INDEX ${wrap(index.indexName)}`),
      `ALTER TABLE ${table} ${drop}`,
    ];
  }
  // One statement: a foreign key is never without an index in between.
  const actions = [
    ...indexes.map((index) => `DROP INDEX ${wrap(index.indexName)}`),
    ...indexes.flatMap((index) =>
      index.replacements.map(
        (added) => `ADD INDEX ${wrap(added.name)} (${added.columns.map(wrap).join(", ")})`,
      ),
    ),
    drop,
  ];
  return [`ALTER TABLE ${table} ${actions.join(", ")}`];
}
