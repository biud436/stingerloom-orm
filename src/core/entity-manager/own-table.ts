import { AsyncLocalStorage } from "async_hooks";
import { ClazzType } from "../../utils";

/**
 * Names the entity whose next `delete()` removes a row of that class itself.
 *
 * `delete(Root, { id: 1 })` on a TABLE_PER_CLASS root deletes from the table
 * of every class, each of which has keys of its own. The write buffer deletes
 * a row it holds as an instance, so it means the row in one of them. It goes
 * through the public `delete()` (kept that way so test spies and plugin
 * wrappers observe it), which has no argument for that.
 */
const ownTableStorage = new AsyncLocalStorage<{ entity: ClazzType<any> | null }>();

/** Runs `run`, whose first `delete()` of `entity` writes the table of that class alone. */
export function onOwnTable<R>(entity: ClazzType<any>, run: () => R): R {
  return ownTableStorage.run({ entity }, run);
}

/**
 * Whether this `delete()` of `entity` is the one an enclosing
 * {@link onOwnTable} names. True once: the hooks and cascades of that delete
 * run in the same context, and what they delete is theirs to name.
 */
export function takesOwnTable(entity: ClazzType<any>): boolean {
  const named = ownTableStorage.getStore();
  if (named?.entity !== entity) return false;
  named.entity = null;
  return true;
}
