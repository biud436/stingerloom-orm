/**
 * queryTimeout on a real server.
 *
 * `queryTimeout` / `FindOption.timeout` had zero integration coverage: the
 * unit suite only asserted the SQL string each driver returns from
 * `setQueryTimeout()`, never that a server accepts it, that it cancels
 * anything, or what the caller ends up catching. Everything below needs a real
 * server, and each case failed before the accompanying fix:
 *
 *  1. **MariaDB rejected the statement outright.** `SET SESSION
 *     max_execution_time` is MySQL-only; MariaDB answers
 *     ER_UNKNOWN_SYSTEM_VARIABLE (1193), so every timed read failed with an
 *     unrelated error instead of timing out.
 *  2. **The caller never saw `QueryTimeoutError`.** It was exported and
 *     documented ("Stingerloom throws a QueryTimeoutError") but thrown from
 *     nowhere — the raw driver error surfaced instead.
 *  3. **PostgreSQL ignored the connection-level timeout on findAndCount.**
 *     Only the per-query value decided whether the read got a transaction,
 *     and `SET LOCAL` outside one is accepted-and-discarded by the server, so
 *     the statement ran unbounded.
 *  4. **MySQL/MariaDB leaked a per-query override into the pool.** `SET
 *     SESSION` outlives the query, so the override stayed on the pooled
 *     connection and silently applied to whatever ran next.
 *
 * The slow query under test is a read blocked by another transaction's row
 * lock — deterministic, and the case that matters in production (a runaway
 * lock wait pinning a pool connection). Measured 2026-08-22, every supported
 * server cancels that wait: PostgreSQL 16.13 `statement_timeout` (SQLSTATE
 * 57014), MariaDB 11.8.6 `max_statement_time` (errno 1969), and MySQL 8
 * `max_execution_time` (errno 3024) — the last one *despite* its manual
 * scoping it to read-only SELECTs; in CI the lock-blocked
 * `SELECT ... FOR UPDATE` is interrupted all the same. So the contract is
 * uniform: the blocked read dies with `QueryTimeoutError` well before the
 * lock is released.
 */

import "reflect-metadata";
import { EntityManager } from "../../src/core/EntityManager";
import { LockMode } from "../../src/dialects/FindOption";
import { QueryTimeoutError } from "../../src/errors/QueryTimeoutError";
import { TransactionPropagation } from "../../src";
import { Logger } from "../../src/utils/Logger";
import {
  createTestConnection,
  dropTestTable,
  type TestConnectionResult,
} from "./helpers/test-connection";
import {
  createCrudTestEntity,
  type DynamicEntityResult,
} from "./helpers/create-test-entity";
import { getTestDrivers } from "./helpers/driver-config";

const drivers = getTestDrivers();

/** Milliseconds the lock holder keeps the row before releasing on its own. */
const HOLD_MS = 4000;
/** Timeout handed to the reads that are expected to be cancelled. */
const TIMEOUT_MS = 300;

interface LockHolder {
  release: () => void;
  done: Promise<void>;
}

describe.each(drivers)(
  "[Integration] $label: queryTimeout",
  ({ options }) => {
    describe.each([
      {
        scope: "per-query timeout",
        connOptions: {},
        // What the cancelled read should carry / the plain read should use.
        findTimeout: TIMEOUT_MS,
      },
      {
        scope: "connection-level queryTimeout",
        connOptions: { queryTimeout: TIMEOUT_MS },
        findTimeout: undefined,
      },
    ])("$scope", ({ scope, connOptions, findTimeout }) => {
      let conn: TestConnectionResult;
      let em: EntityManager;
      let entity: DynamicEntityResult;
      let rowId: number;

      beforeAll(async () => {
        conn = await createTestConnection(
          {
            ...options,
            ...connOptions,
            synchronize: true,
            logging: false,
            pool: { max: 4 },
          },
          () => {
            entity = createCrudTestEntity(
              scope.startsWith("per") ? "qtimeout" : "qtimeout_conn",
            );
            return { entities: [entity.EntityClass] };
          },
        );
        em = conn.em;

        const saved: any = await em.save(entity.EntityClass, {
          name: "locked",
          age: 1,
        });
        rowId = saved.id;
      }, 30000);

      afterAll(async () => {
        if (!conn) return;
        try {
          await dropTestTable(entity.tableName);
        } catch {
          // ignore
        }
        await conn.cleanup();
      }, 15000);

      /**
       * Locks the seeded row in its own transaction and resolves once the
       * lock is held. `release` unblocks it; the holder also releases by
       * itself after HOLD_MS so a failed expectation can never wedge the
       * suite. The holder's own reads are instant (nobody contends at acquire
       * time), so a connection-level timeout never cancels the holder.
       */
      async function holdRowLock(): Promise<LockHolder> {
        let acquired!: () => void;
        const held = new Promise<void>((r) => (acquired = r));
        let release!: () => void;
        const releaseSignal = new Promise<void>((r) => (release = r));

        const done = em.transaction(async (tem) => {
          await tem.find(entity.EntityClass, {
            where: { id: rowId } as any,
            lock: LockMode.PESSIMISTIC_WRITE,
          });
          acquired();
          await Promise.race([
            releaseSignal,
            new Promise<void>((r) => setTimeout(r, HOLD_MS)),
          ]);
        });

        await held;
        return { release, done };
      }

      /**
       * Runs `read` against a row lock held by another transaction and
       * asserts the uniform timeout contract: the read dies with
       * `QueryTimeoutError` well before the holder lets go, carrying the
       * driver's cancellation as `cause`. On MariaDB the fail-before was an
       * unrelated ER_UNKNOWN_SYSTEM_VARIABLE here instead.
       */
      async function expectLockedReadContract(
        read: () => Promise<unknown[]>,
        _holder: LockHolder,
      ): Promise<void> {
        const started = Date.now();

        const error = await read().then(
          () => null,
          (e) => e,
        );
        expect(error).toBeInstanceOf(QueryTimeoutError);
        expect((error as QueryTimeoutError).cause).toBeInstanceOf(Error);
        expect(Date.now() - started).toBeLessThan(HOLD_MS - 500);
      }

      it(
        "a blocked find() follows the server's timeout contract",
        async () => {
          const holder = await holdRowLock();
          try {
            await expectLockedReadContract(
              () =>
                em.find(entity.EntityClass, {
                  where: { id: rowId } as any,
                  lock: LockMode.PESSIMISTIC_WRITE,
                  ...(findTimeout !== undefined
                    ? { timeout: findTimeout }
                    : {}),
                }),
              holder,
            );
          } finally {
            holder.release();
            await holder.done;
          }
        },
        HOLD_MS + 20000,
      );

      it(
        "a blocked findAndCount() follows it too (PostgreSQL ran unbounded before)",
        async () => {
          const holder = await holdRowLock();
          try {
            await expectLockedReadContract(
              async () => {
                const [rows] = await em.findAndCount(entity.EntityClass, {
                  where: { id: rowId } as any,
                  lock: LockMode.PESSIMISTIC_WRITE,
                  ...(findTimeout !== undefined
                    ? { timeout: findTimeout }
                    : {}),
                });
                return rows;
              },
              holder,
            );
          } finally {
            holder.release();
            await holder.done;
          }
        },
        HOLD_MS + 20000,
      );

      it(
        "the next read on the pool is not poisoned by the previous timeout",
        async () => {
          // First read: runs under a 300ms budget (per-query override in the
          // per-query variant; the connection default otherwise).
          const first = await holdRowLock();
          try {
            await expectLockedReadContract(
              () =>
                em.find(entity.EntityClass, {
                  where: { id: rowId } as any,
                  lock: LockMode.PESSIMISTIC_WRITE,
                  ...(findTimeout !== undefined
                    ? { timeout: findTimeout }
                    : {}),
                }),
              first,
            );
          } finally {
            first.release();
            await first.done;
          }

          // Second read: an explicit budget WIDER than the wait it faces. It
          // must survive a lock held past the 300ms the session was set to —
          // before the restore fix, MariaDB's SET SESSION from the first read
          // stayed on the pooled connection and cancelled this one.
          const second = await holdRowLock();
          const releaseTimer = setTimeout(() => second.release(), 800);
          try {
            const rows = await em.find(entity.EntityClass, {
              where: { id: rowId } as any,
              lock: LockMode.PESSIMISTIC_WRITE,
              timeout: HOLD_MS + 5000,
            });
            expect(rows).toHaveLength(1);
          } finally {
            clearTimeout(releaseTimer);
            second.release();
            await second.done;
          }
        },
        HOLD_MS * 2 + 30000,
      );

      it("an uncontended read under the timeout just returns rows", async () => {
        const rows = await em.find(entity.EntityClass, {
          where: { id: rowId } as any,
          ...(findTimeout !== undefined ? { timeout: findTimeout } : {}),
        });
        expect(rows).toHaveLength(1);
      });

      it("count() runs under the timeout and succeeds", async () => {
        // The aggregate path never issued the timeout statement before; this
        // pins that it now does — and that an instant COUNT still succeeds.
        await expect(em.count(entity.EntityClass)).resolves.toBeGreaterThan(0);
      });
    });
  },
);

/**
 * What a cancelled read leaves behind on PostgreSQL. A failed statement aborts
 * the transaction it runs in, so the `SET LOCAL` restore that used to follow
 * every timed read was refused with "current transaction is aborted" and
 * logged as "Failed to restore the query timeout" on every timeout. Both
 * cases below logged that warning before the fix; MySQL/MariaDB restore their
 * `SET SESSION` normally and pin that nothing changed there.
 */
describe.each(drivers)(
  "[Integration] $label: queryTimeout restore after a cancelled read",
  ({ options, type }) => {
    let conn: TestConnectionResult;
    let em: EntityManager;
    let entity: DynamicEntityResult;
    let rowId: number;
    let lines: string[];

    const sleepSql =
      type === "postgres" ? "SELECT pg_sleep(0.6)" : "SELECT SLEEP(0.6)";

    beforeAll(async () => {
      conn = await createTestConnection(
        { ...options, synchronize: true, logging: false, pool: { max: 4 } },
        () => {
          entity = createCrudTestEntity("qtimeout_restore");
          return { entities: [entity.EntityClass] };
        },
      );
      em = conn.em;
      const saved: any = await em.save(entity.EntityClass, { name: "locked", age: 1 });
      rowId = saved.id;
    }, 30000);

    afterAll(async () => {
      if (!conn) return;
      try {
        await dropTestTable(entity.tableName);
      } catch {
        // ignore
      }
      await conn.cleanup();
    }, 15000);

    beforeEach(() => {
      lines = [];
      Logger.setOutput((line) => lines.push(line));
    });

    afterEach(() => Logger.reset());

    /** Holds the seeded row's lock in another transaction until released. */
    async function holdRowLock(): Promise<LockHolder> {
      let acquired!: () => void;
      const held = new Promise<void>((r) => (acquired = r));
      let release!: () => void;
      const releaseSignal = new Promise<void>((r) => (release = r));
      const done = em.transaction(
        async (tem) => {
          await tem.find(entity.EntityClass, {
            where: { id: rowId } as any,
            lock: LockMode.PESSIMISTIC_WRITE,
          });
          acquired();
          await Promise.race([
            releaseSignal,
            new Promise<void>((r) => setTimeout(r, HOLD_MS)),
          ]);
        },
        { propagation: TransactionPropagation.REQUIRES_NEW },
      );
      await held;
      return { release, done };
    }

    const restoreWarnings = () =>
      lines.filter((line) => line.includes("restore the query timeout"));

    it(
      "a read cancelled in its own transaction logs no restore warning",
      async () => {
        const holder = await holdRowLock();
        try {
          await expect(
            em.find(entity.EntityClass, {
              where: { id: rowId } as any,
              lock: LockMode.PESSIMISTIC_WRITE,
              timeout: TIMEOUT_MS,
            }),
          ).rejects.toBeInstanceOf(QueryTimeoutError);
        } finally {
          holder.release();
          await holder.done;
        }
        expect(restoreWarnings()).toEqual([]);
      },
      HOLD_MS + 20000,
    );

    it(
      "a read cancelled in a NESTED savepoint leaves the outer transaction without its timeout",
      async () => {
        const holder = await holdRowLock();
        let slept: number;
        try {
          slept = await em.transaction(async (tem) => {
            await expect(
              tem.transaction(
                (inner) =>
                  inner.find(entity.EntityClass, {
                    where: { id: rowId } as any,
                    lock: LockMode.PESSIMISTIC_WRITE,
                    timeout: TIMEOUT_MS,
                  }),
                { propagation: TransactionPropagation.NESTED },
              ),
            ).rejects.toBeInstanceOf(QueryTimeoutError);
            holder.release();

            // Longer than TIMEOUT_MS: the outer transaction must not still run
            // under the read's timeout. On PostgreSQL the ROLLBACK TO
            // SAVEPOINT undoes the SET LOCAL that the refused restore could not.
            const started = Date.now();
            await tem.query(sleepSql);
            return Date.now() - started;
          });
        } finally {
          holder.release();
          await holder.done;
        }
        expect(slept).toBeGreaterThanOrEqual(500);
        expect(restoreWarnings()).toEqual([]);
      },
      HOLD_MS + 20000,
    );
  },
);

/**
 * A per-query timeout is undone after the read. With no connection-level
 * default it used to be set to 0 ("no limit"), which switched off the
 * timeout the server applies: on PostgreSQL the role's, database's or
 * connection's `statement_timeout` for the rest of a transaction the read
 * joined, on MySQL / MariaDB the global value for the pooled connection.
 * It is now reset to the server's value (`TO DEFAULT` / `= DEFAULT`).
 *
 * PostgreSQL takes a session default from the startup packet, which node-pg
 * fills from PGOPTIONS, so the server-side value here is 7s without touching
 * a role or database another test shares.
 */
describe.each(drivers)(
  "[Integration] $label: queryTimeout restore keeps the server's timeout",
  ({ options, type }) => {
    let conn: TestConnectionResult;
    let em: EntityManager;
    let entity: DynamicEntityResult;
    let lines: string[];
    const previousPgOptions = process.env.PGOPTIONS;

    beforeAll(async () => {
      if (type === "postgres") process.env.PGOPTIONS = "-c statement_timeout=7000";
      conn = await createTestConnection(
        { ...options, synchronize: true, logging: false, pool: { max: 2 } },
        () => {
          entity = createCrudTestEntity("qtimeout_server");
          return { entities: [entity.EntityClass] };
        },
      );
      em = conn.em;
      await em.save(entity.EntityClass, { name: "row", age: 1 });
    }, 30000);

    afterAll(async () => {
      if (previousPgOptions === undefined) delete process.env.PGOPTIONS;
      else process.env.PGOPTIONS = previousPgOptions;
      if (!conn) return;
      try {
        await dropTestTable(entity.tableName);
      } catch {
        // ignore
      }
      await conn.cleanup();
    }, 15000);

    beforeEach(() => {
      lines = [];
      Logger.setOutput((line) => lines.push(line));
    });

    afterEach(() => Logger.reset());

    const firstRow = (result: any): any =>
      Array.isArray(result) ? result[0] : (result?.rows ?? result?.results)?.[0];

    it("a timed read inside a transaction leaves the server's timeout in force afterwards", async () => {
      const after = await em.transaction(async (tem) => {
        await tem.find(entity.EntityClass, { timeout: TIMEOUT_MS });
        if (type === "postgres") {
          return firstRow(await tem.query("SHOW statement_timeout")).statement_timeout;
        }
        const version = String(firstRow(await tem.query("SELECT VERSION() AS v")).v);
        const variable = /mariadb/i.test(version) ? "max_statement_time" : "max_execution_time";
        const row = firstRow(
          await tem.query(`SELECT @@SESSION.${variable} AS s, @@GLOBAL.${variable} AS g`),
        );
        return Number(row.s) === Number(row.g) ? "global" : `session ${row.s} vs global ${row.g}`;
      });

      expect(after).toBe(type === "postgres" ? "7s" : "global");
      expect(lines.filter((line) => line.includes("restore the query timeout"))).toEqual([]);
    });
  },
);
