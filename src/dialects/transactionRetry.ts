import type { TransactionSessionManager } from "./TransactionSessionManager";

/**
 * What puts in-memory state back before a transaction runs again, for each
 * session whose callback `retryOnDeadlock` may repeat.
 */
const undoings = new WeakMap<TransactionSessionManager, Array<() => void>>();

/** Notes that the callback `session` runs may be run again after a deadlock. */
export function allowRetry(session: TransactionSessionManager): void {
  undoings.set(session, []);
}

/** Whether the callback `session` runs may be run again. */
export function mayRetry(session: TransactionSessionManager): boolean {
  return undoings.has(session);
}

/**
 * Registers what undoes the changes the callback of `session` makes to state
 * that outlives it. It runs when the callback is about to run again, after
 * the rollback. The last attempt does not run it.
 */
export function beforeRetry(session: TransactionSessionManager, undo: () => void): void {
  undoings.get(session)?.push(undo);
}

/** Undoes what the callback of `session` changed, newest first. */
export function prepareRetry(session: TransactionSessionManager): void {
  const undos = undoings.get(session) ?? [];
  undoings.delete(session);
  for (const undo of undos.reverse()) undo();
}
