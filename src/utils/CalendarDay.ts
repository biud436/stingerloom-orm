/**
 * The value of a `date` column: a `Date` of which only the local day counts.
 *
 * PostgreSQL and MySQL have a DATE type that takes the day of any `Date`.
 * SQLite has none, and a bind value does not say which column it is for, so
 * this class tells its driver to write `YYYY-MM-DD` instead of an instant.
 */
export class CalendarDay extends Date {
  /** The local day as `YYYY-MM-DD`. */
  toDayString(): string {
    // An invalid date fails here as it does when it is bound as an instant.
    if (Number.isNaN(this.getTime())) return this.toISOString();
    const pad = (value: number, length: number) => String(value).padStart(length, "0");
    return `${pad(this.getFullYear(), 4)}-${pad(this.getMonth() + 1, 2)}-${pad(this.getDate(), 2)}`;
  }
}

/** `value` as a column of `type` binds it: a `Date` for a `date` column becomes a {@link CalendarDay}. */
export function dateColumnValue(type: string | undefined, value: unknown): unknown {
  return type === "date" && value instanceof Date ? new CalendarDay(value.getTime()) : value;
}
