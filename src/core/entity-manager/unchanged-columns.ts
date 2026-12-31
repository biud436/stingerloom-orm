/** Whether the row already holds `value` in `column`, named as in the database. */
export type IsUnchanged = (column: string, value: unknown) => boolean;

/**
 * What `save()` leaves out of the UPDATE of an item, by item.
 *
 * `save()` writes every column its item gives a value. The write buffer hands
 * it a whole entity all the same, so that validation, hooks and subscribers
 * see one, but writes only what changed: the other columns may have changed
 * in the database since the entity was read. It goes through the public
 * `save()` (kept that way so test spies and plugin wrappers observe it), which
 * has no argument for that.
 */
const unchangedColumns = new WeakMap<object, IsUnchanged>();

/**
 * Leaves the columns that hold their value already out of the UPDATE when
 * `item` is saved. `isUnchanged` is asked after the `beforeUpdate` hooks, so
 * what they change is written.
 */
export function writeOnlyChanges(item: object, isUnchanged: IsUnchanged): void {
  unchangedColumns.set(item, isUnchanged);
}

/** What {@link writeOnlyChanges} was told about `item`. */
export function unchangedColumnsOf(item: object): IsUnchanged | undefined {
  return unchangedColumns.get(item);
}
