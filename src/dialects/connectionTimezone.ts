import { OrmError } from "../errors/OrmError";
import { OrmErrorCode } from "../errors/OrmErrorCode";

/**
 * The `timezone` connection option: the forms it accepts and the statements
 * each dialect runs for it.
 *
 * A UTC offset is never written into a PostgreSQL time zone string, because
 * PostgreSQL reads `'+09:00'` as a POSIX zone, whose sign is the opposite of
 * ISO 8601's. An offset is sent as an `INTERVAL` instead.
 */
export type ConnectionTimezone =
  | { kind: "utc" }
  /** `offset` is the option's own `+HH:MM` / `-HH:MM` text. */
  | { kind: "offset"; offset: string }
  /** An IANA zone name such as `Asia/Seoul`. PostgreSQL only. */
  | { kind: "named"; name: string };

const OFFSET = /^[+-](\d{2}):(\d{2})$/;

/** IANA names start with a letter; this keeps offsets and POSIX specs out. */
const ZONE_NAME = /^[A-Za-z][A-Za-z0-9_+\-/]*$/;

/**
 * Reads a `timezone` option value, or returns null when it is none of the
 * accepted forms: `"Z"` or `"UTC"`, an offset from `-14:00` to `+14:00`, or
 * a zone name the JavaScript runtime knows.
 */
export function parseConnectionTimezone(value: string): ConnectionTimezone | null {
  if (value === "Z" || value.toUpperCase() === "UTC") return { kind: "utc" };
  const offset = OFFSET.exec(value);
  if (offset) {
    const hours = Number(offset[1]);
    const minutes = Number(offset[2]);
    if (minutes > 59 || hours > 14 || (hours === 14 && minutes > 0)) return null;
    if (hours === 0 && minutes === 0) return { kind: "utc" };
    return { kind: "offset", offset: value };
  }
  if (!ZONE_NAME.test(value)) return null;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });
  } catch {
    return null;
  }
  return { kind: "named", name: value };
}

/**
 * The `timezone` option a connector was given, read. Register-time option
 * validation rejects an unreadable value first; this guards a connector
 * used without it.
 */
export function requireConnectionTimezone(value: string): ConnectionTimezone {
  const timezone = parseConnectionTimezone(value);
  if (timezone) return timezone;
  throw new OrmError(
    OrmErrorCode.INVALID_CONFIG,
    `'timezone' must be "Z", "UTC", an offset such as "+09:00" or a zone name such as "Asia/Seoul", got "${value}".`,
    "Fix the 'timezone' connection option.",
  );
}

/** The statement a new PostgreSQL connection runs to work in `timezone`. */
export function postgresTimezoneStatement(timezone: ConnectionTimezone): string {
  switch (timezone.kind) {
    case "utc":
      return "SET TIME ZONE 'UTC'";
    case "offset":
      return `SET TIME ZONE INTERVAL '${timezone.offset}' HOUR TO MINUTE`;
    case "named":
      return `SET TIME ZONE '${timezone.name.replace(/'/g, "''")}'`;
  }
}

/**
 * What a MySQL / MariaDB connection does for `timezone`: the zone mysql2
 * converts `Date` values in, and the statement that sets the session's
 * `time_zone` to the same offset. A zone name has no fixed offset, so the
 * option check rejects it for these databases before a connector sees it.
 */
export function mySqlTimezoneSettings(timezone: ConnectionTimezone): {
  driverTimezone: string;
  statement: string;
} {
  switch (timezone.kind) {
    case "utc":
      return { driverTimezone: "Z", statement: "SET time_zone = '+00:00'" };
    case "offset":
      return {
        driverTimezone: timezone.offset,
        statement: `SET time_zone = '${timezone.offset}'`,
      };
    case "named":
      throw new OrmError(
        OrmErrorCode.INVALID_CONFIG,
        `'timezone' must be "Z", "UTC" or an offset such as "+09:00" for MySQL and MariaDB, got the zone name "${timezone.name}".`,
        "mysql2 converts dates with a fixed offset. Use the zone's offset, or run the application in that zone and leave 'timezone' unset.",
      );
  }
}
