import { addColumnDefaultClause } from "../../dialects/columnDefault";
import { sqlStringLiteral } from "../../utils/escapeSqlLiteral";
import type { ColumnChange } from "./SchemaDiff";

/**
 * The parts of a MySQL / MariaDB column definition that no entity declares.
 * MODIFY COLUMN replaces the whole definition, so a part it leaves out is
 * removed from the column.
 */
export interface MySqlColumnExtras {
  /** The column's collation, when it is not the one its table gives. */
  collation?: string;
  /** The column has `ON UPDATE CURRENT_TIMESTAMP`. */
  onUpdate?: boolean;
  comment?: string;
  autoIncrement?: boolean;
  /** `SELECT *` leaves the column out. */
  invisible?: boolean;
  /** MariaDB: the expression of a CHECK that belongs to the column. */
  check?: string;
}

/** What `information_schema.COLUMNS` says of a column, in the diff's terms. */
export function readMySqlColumnExtras(
  column: {
    collation_name?: string | null;
    column_comment?: string | null;
    extra?: string | null;
  },
  tableCollation: string | undefined,
): MySqlColumnExtras {
  const extra = column.extra ?? "";
  return {
    ...(column.collation_name && tableCollation && column.collation_name !== tableCollation
      ? { collation: column.collation_name }
      : {}),
    ...(/\bon update\b/i.test(extra) ? { onUpdate: true } : {}),
    ...(column.column_comment ? { comment: column.column_comment } : {}),
    ...(/\bauto_increment\b/i.test(extra) ? { autoIncrement: true } : {}),
    ...(/\binvisible\b/i.test(extra) ? { invisible: true } : {}),
  };
}

/**
 * A default that is the current time, as `ALTER COLUMN ... SET DEFAULT` takes
 * it. A column definition states it without the parentheses.
 */
const CURRENT_TIME_DEFAULT =
  /^\(?(?:current_timestamp|now|localtime|localtimestamp)(?:\(\d*\))?\)?$/i;

const TEXT_TYPE = /^(VAR)?CHAR\b|^(TINY|MEDIUM|LONG)?TEXT\b|^ENUM\b|^SET\b/i;
const INTEGER_TYPE = /^(TINY|SMALL|MEDIUM|BIG)?INT\b/i;
const TIME_TYPE = /^(DATETIME|TIMESTAMP)\b\s*(\(\d+\))?/i;

/**
 * The definition a MODIFY COLUMN gives a column, after its name.
 *
 * `up` writes what the entity declares and keeps what it does not declare: a
 * nullability change keeps the column's type as the database has it, which
 * can be wider than the declared one (`decimal(20,6)` for a `decimal`,
 * `longtext` for a `text`), and every change keeps the default, collation,
 * comment, CHECK, `ON UPDATE`, AUTO_INCREMENT and INVISIBLE, as far as the
 * new type takes them. `down` writes what the database had.
 */
export function mySqlModifyDefinition(
  col: ColumnChange,
  declaredType: string,
  direction: "up" | "down",
): string {
  const extras = col.currentExtras ?? {};
  const typeKept = col.typeChanged === false;
  const type =
    direction === "up"
      ? typeKept
        ? (col.currentColumnType ?? declaredType)
        : declaredType
      : (col.currentColumnType ??
        (typeKept ? declaredType : (col.currentType ?? "VARCHAR(255)")));

  const nullable = direction === "up" ? col.nullable !== false : col.currentNullable;
  const nullability = nullable === undefined ? "" : nullable ? " NULL" : " NOT NULL";

  // The fractional digits of the current time have to be those of the type.
  const time = TIME_TYPE.exec(type);
  const currentTime = `CURRENT_TIMESTAMP${time?.[2] ?? ""}`;

  // A null currentDefault says that the column has no default.
  const current =
    direction === "up" || col.currentDefault !== undefined
      ? col.currentDefault
      : col.previousDefault;
  const keepsDefault =
    direction === "up"
      ? col.defaultValue === undefined && Boolean(current)
      : current !== undefined;
  const defaultClause = !keepsDefault
    ? addColumnDefaultClause(col.defaultValue, "mysql")
    : !current
      ? ""
      : time && CURRENT_TIME_DEFAULT.test(current)
        ? ` DEFAULT ${currentTime}`
        : ` DEFAULT ${current}`;

  const collate =
    extras.collation && TEXT_TYPE.test(type) ? ` COLLATE ${extras.collation}` : "";
  const onUpdate = extras.onUpdate && time ? ` ON UPDATE ${currentTime}` : "";
  const autoIncrement =
    (extras.autoIncrement || (direction === "up" && !typeKept && col.autoIncrement)) &&
    INTEGER_TYPE.test(type)
      ? " AUTO_INCREMENT"
      : "";
  const comment = extras.comment
    ? ` COMMENT ${sqlStringLiteral(extras.comment, "mysql")}`
    : "";
  const invisible = extras.invisible ? " INVISIBLE" : "";
  const check = extras.check ? ` CHECK (${extras.check})` : "";
  return `${type}${collate}${nullability}${defaultClause}${onUpdate}${autoIncrement}${invisible}${comment}${check}`;
}
