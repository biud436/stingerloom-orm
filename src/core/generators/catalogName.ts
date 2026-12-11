import { createHash } from "crypto";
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

/** MySQL / MariaDB's identifier limit, in characters. */
const MYSQL_MAX_IDENTIFIER_CHARS = 64;

/**
 * An index name the ORM generated, fitted to the dialect's identifier limit.
 *
 * MySQL / MariaDB reject a name longer than 64 characters ("Identifier name
 * ... is too long"), so a generated one is cut to 55 characters and ended
 * with `_` and 8 hex characters of the full name's SHA-1, which keeps two
 * long names that share their first 55 characters apart. Such an index could
 * never be created before, so no existing name changes.
 *
 * PostgreSQL keeps a longer name cut to 63 bytes by itself, and existing
 * indexes carry that name, so it is left alone there, as on SQLite.
 *
 * Only for names the ORM generates: a name the entity gives is used as written.
 */
export function fitGeneratedIndexName(name: string, dialect: SchemaDialect): string {
  if (dialect !== "mysql") return name;
  const chars = Array.from(name);
  if (chars.length <= MYSQL_MAX_IDENTIFIER_CHARS) return name;
  const hash = createHash("sha1").update(name).digest("hex").slice(0, 8);
  return `${chars.slice(0, MYSQL_MAX_IDENTIFIER_CHARS - 9).join("")}_${hash}`;
}
