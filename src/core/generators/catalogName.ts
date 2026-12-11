import type { SchemaDialect } from "./SchemaGenerator";

/** PostgreSQL's identifier limit, in bytes (NAMEDATALEN - 1). */
const POSTGRES_MAX_IDENTIFIER_BYTES = 63;

/**
 * An index or constraint name the way the database's catalog reports it, for
 * comparing a declared name with the ones a table has.
 *
 * - PostgreSQL cuts a longer name to 63 bytes (on a character boundary) when
 *   it creates the object, and keeps the case of a quoted name.
 * - MySQL / MariaDB and SQLite compare index and constraint names without
 *   regard to case.
 */
export function catalogName(name: string, dialect: SchemaDialect): string {
  if (dialect !== "postgres") return name.toLowerCase();
  if (Buffer.byteLength(name, "utf8") <= POSTGRES_MAX_IDENTIFIER_BYTES) {
    return name;
  }
  let bytes = 0;
  let cut = "";
  for (const char of name) {
    bytes += Buffer.byteLength(char, "utf8");
    if (bytes > POSTGRES_MAX_IDENTIFIER_BYTES) break;
    cut += char;
  }
  return cut;
}
