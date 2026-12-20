import type { SqliteHandle } from "./SqliteHandle";

/**
 * Whether `database` names an in-memory database. No other process can open
 * one, so it needs no lock across processes.
 */
export function isInMemoryDatabase(database: string): boolean {
  return (
    database === "" ||
    database === ":memory:" ||
    database.startsWith("file::memory:") ||
    /[?&]mode=memory(&|$)/.test(database)
  );
}

/**
 * The file that holds lock `lockId` of `database`: the database path with
 * the lock ID appended, as SQLite names its `-wal` and `-journal` files.
 * Characters a file name may not hold are replaced with `_`.
 */
export function lockFilePath(database: string, lockId: string): string {
  return `${database}-${lockId.replace(/[^A-Za-z0-9_.-]/g, "_")}`;
}

/** Whether `error` is SQLite reporting that another connection holds the lock. */
function isBusy(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && code.startsWith("SQLITE_BUSY");
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Locks that hold across processes, for SQLite, which has no advisory locks.
 *
 * Each lock is a file of its own, opened as a database and held with an
 * exclusive transaction: SQLite lets one connection hold it at a time, in
 * any process. The operating system drops the lock when the process exits,
 * so a crashed process leaves no lock behind. The file is left in place on
 * release: a process waiting on it holds it open, and a new file made in
 * its place would let a third process take the lock alongside it.
 *
 * Attempts do not use SQLite's busy timeout, which blocks the thread while
 * it waits. They are retried on a timer instead, so the event loop keeps
 * running.
 */
export class SqliteFileLocks {
  private readonly held = new Map<string, SqliteHandle>();

  constructor(private readonly open: (path: string) => Promise<SqliteHandle>) {}

  /**
   * Takes lock `lockId` in file `path`, waiting up to `timeoutMs` for
   * another holder to release it (0 tries once). False when it is still
   * held then; any other failure is thrown as SQLite raised it.
   */
  async acquire(path: string, lockId: string, timeoutMs: number): Promise<boolean> {
    const handle = await this.open(path);
    const deadline = Date.now() + Math.max(0, timeoutMs);
    let delay = 25;
    try {
      handle.exec("PRAGMA busy_timeout = 0");
      for (;;) {
        try {
          handle.exec("BEGIN EXCLUSIVE");
          this.held.set(lockId, handle);
          return true;
        } catch (error) {
          if (!isBusy(error)) throw error;
          const left = deadline - Date.now();
          if (left <= 0) break;
          await sleep(Math.min(delay, left));
          delay = Math.min(delay * 2, 200);
        }
      }
    } catch (error) {
      handle.close();
      throw error;
    }
    handle.close();
    return false;
  }

  /** Releases lock `lockId`; nothing happens when it is not held. */
  release(lockId: string): void {
    const handle = this.held.get(lockId);
    if (!handle) return;
    this.held.delete(lockId);
    try {
      handle.exec("ROLLBACK");
    } finally {
      handle.close();
    }
  }

  /** Releases every lock still held, when the connection closes. */
  releaseAll(): void {
    for (const lockId of [...this.held.keys()]) this.release(lockId);
  }
}
