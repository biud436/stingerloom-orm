import type { SqliteHandle } from "./SqliteHandle";
import { IConnection } from "../IConnection";

/**
 * SQLite IConnection implementation wrapping the open database handle
 * (better-sqlite3 or `node:sqlite`).
 *
 * SQLite uses a single connection (no pool), so release() is a no-op.
 * The connection remains alive as long as the database file is open.
 */
export class SqliteConnection implements IConnection<SqliteHandle> {
  public readonly acquiredAt: number;
  private released = false;

  constructor(private readonly raw: SqliteHandle) {
    this.acquiredAt = Date.now();
  }

  getUnderlying(): SqliteHandle {
    return this.raw;
  }

  async release(): Promise<void> {
    // SQLite has a single connection — release is a no-op
    this.released = true;
  }

  isAlive(): boolean {
    if (this.released) return false;
    return this.raw.open;
  }
}
