import { Logger } from "../utils/Logger";

const logger = new Logger("JsonColumn");

/** Column types whose values should round-trip through JSON.stringify / JSON.parse. */
const JSON_COLUMN_TYPES = new Set(["json", "jsonb"]);

export function isJsonColumnType(type: string | undefined | null): boolean {
  return !!type && JSON_COLUMN_TYPES.has(type);
}

/**
 * Default write-side transform for `@Column({ type: "json" | "jsonb" })`.
 *
 * - null / undefined → pass through (preserves SQL NULL semantics)
 * - a string that is JSON text → pass through, so code that still calls
 *   `JSON.stringify(...)` itself does not store it encoded twice
 * - everything else, other strings included → JSON.stringify
 */
export function defaultJsonColumnWrite(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "string" && isJsonText(value)) return value;
  return JSON.stringify(value);
}

function isJsonText(value: string): boolean {
  try {
    JSON.parse(value);
    return true;
  } catch {
    return false;
  }
}

/**
 * Default read-side transform for `@Column({ type: "json" | "jsonb" })`.
 *
 * - null / undefined → pass through
 * - string → JSON.parse, or the string itself when it does not parse: pg and
 *   MySQL give a JSON string without its quotes, and a malformed row must not
 *   crash a `find()`. Text that opens like an object, an array or a quoted
 *   string is taken for malformed JSON and warned about once.
 * - object / array / other → pass through (pg already returns parsed values)
 */
export function makeDefaultJsonColumnRead(
  entityName: string,
  columnKey: string,
  isMalformed: (text: string) => boolean = (text) => /^\s*[[{"]/.test(text),
): (value: unknown) => unknown {
  let warnedOnce = false;
  return (value: unknown) => {
    if (value === null || value === undefined) return value;
    if (typeof value !== "string") return value;
    try {
      return JSON.parse(value);
    } catch (err) {
      if (!warnedOnce && isMalformed(value)) {
        warnedOnce = true;
        logger.warn(
          `Failed to JSON.parse value for ${entityName}.${columnKey}: ${
            err instanceof Error ? err.message : String(err)
          }. Returning raw string. (Subsequent parse failures on this column are suppressed.)`,
        );
      }
      return value;
    }
  };
}

/**
 * Default read-side transform for `@Column({ type: "array" })`.
 *
 * MySQL and SQLite store the column as JSON text (the write side serializes
 * it there), so strings are parsed like a `json` column. pg returns a JS
 * array for the built-in element types, which passes through; a string that
 * opens with `{` is a PostgreSQL array literal pg did not parse (a custom
 * element type) and is returned unchanged, without a parse warning.
 */
export function makeDefaultArrayColumnRead(
  entityName: string,
  columnKey: string,
): (value: unknown) => unknown {
  const readJson = makeDefaultJsonColumnRead(entityName, columnKey, () => true);
  return (value: unknown) => {
    if (typeof value === "string" && value.startsWith("{")) return value;
    return readJson(value);
  };
}
