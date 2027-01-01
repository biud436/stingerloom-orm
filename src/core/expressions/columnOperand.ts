import { dateColumnValue } from "../../utils/CalendarDay";
import type { ColumnResolver } from "./ConditionLike";

/** @internal A {@link ColumnResolver} that also knows the columns that compare a `Date` by its day. */
export type DayAwareResolver = ColumnResolver & {
  readonly comparesByDay: (ref: string) => boolean;
};

/** @internal `resolve`, carrying the `comparesByDay` lookup with it. */
export function withDayColumns<R extends ColumnResolver>(
  resolve: R,
  comparesByDay: (ref: string) => boolean,
): R & DayAwareResolver {
  return Object.assign(resolve, { comparesByDay });
}

/**
 * @internal A value, or a list of them, that a condition compares the column
 * `ref` with, as the statement binds it: a `Date` for a `date` column
 * compares by its day. The write transformer of a column takes no part.
 */
export function columnOperand<V>(resolve: ColumnResolver, ref: string, value: V): V {
  const isDate = value instanceof Date || (Array.isArray(value) && value.some((item) => item instanceof Date));
  if (!isDate || !(resolve as Partial<DayAwareResolver>).comparesByDay?.(ref)) return value;
  const day = (item: unknown) => dateColumnValue("date", item);
  return (Array.isArray(value) ? value.map(day) : day(value)) as V;
}
