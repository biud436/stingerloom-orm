/**
 * retryOnDeadlock against a real deadlock.
 *
 * The deadlock-retry loop had no behavioral coverage at all: the only unit
 * tests were type-level (`opts.retryOnDeadlock` is assignable) plus
 * `isDeadlockError()` on hand-built error objects. Nothing anywhere proved
 * that a *server-produced* deadlock error matches the codes the classifier
 * looks for — the single fact the retry feature hangs on — nor that the loop
 * re-runs the callback and lands the work.
 *
 * The deadlock is the classic cross-lock: two transactions update row A then
 * row B in opposite orders, synchronized with barriers so the cycle always
 * forms. Which side the server kills is the server's choice (InnoDB picks by
 * rollback weight, PostgreSQL by whose deadlock_timeout fires first), so the
 * assertions hold for either victim.
 *
 * The retry-exhaustion test pins the victim deterministically instead: the
 * designated victim only takes SELECT ... FOR UPDATE locks (no undo weight →
 * InnoDB kills the lighter transaction) and is always the first to block
 * (PostgreSQL's self-detection: the waiter whose deadlock_timeout elapses
 * first aborts itself). A fresh partner transaction re-creates the deadlock
 * for every attempt, so the retry budget genuinely runs dry.
 *
 * The last group puts the victim inside another transaction. On a deadlock
 * MariaDB rolls the whole transaction back and PostgreSQL refuses further
 * statements in it, so only the call that opened it can run it again: an
 * inner call that retried on its own landed its part without the outer writes
 * (MariaDB) or failed on the aborted transaction (PostgreSQL).
 */

import "reflect-metadata";
import { EntityManager } from "../../src/core/EntityManager";
import { Transactional } from "../../src/decorators/Transactional";
import { LockMode } from "../../src/dialects/FindOption";
import {
  createTestConnection,
  truncateTestTable,
  dropTestTable,
  type TestConnectionResult,
} from "./helpers/test-connection";
import {
  createCrudTestEntity,
  type DynamicEntityResult,
} from "./helpers/create-test-entity";
import { getTestDrivers } from "./helpers/driver-config";

const drivers = getTestDrivers();

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** True when the error is the driver's native deadlock report. */
function isServerDeadlock(type: string, e: any): boolean {
  if (type === "postgres") return e?.code === "40P01";
  return e?.errno === 1213 || e?.code === "ER_LOCK_DEADLOCK";
}

describe.each(drivers)(
  "[Integration] $label: retryOnDeadlock",
  ({ type, options }) => {
    let conn: TestConnectionResult;
    let em: EntityManager;
    let entity: DynamicEntityResult;
    let rowA: number;
    let rowB: number;

    beforeAll(async () => {
      conn = await createTestConnection(
        { ...options, synchronize: true, logging: false, pool: { max: 6 } },
        () => {
          entity = createCrudTestEntity("deadlock");
          return { entities: [entity.EntityClass] };
        },
      );
      em = conn.em;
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

    beforeEach(async () => {
      await truncateTestTable(entity.tableName);
      const a: any = await em.save(entity.EntityClass, { name: "a", age: 0 });
      const b: any = await em.save(entity.EntityClass, { name: "b", age: 0 });
      rowA = a.id;
      rowB = b.id;
    }, 20000);

    /**
     * Builds the two cross-locking writers. Each updates its first row,
     * meets the other at the barrier, then updates the row the other holds —
     * the guaranteed cycle. `label` is written into both rows so the test can
     * tell whose commit survived.
     */
    function crossWriters(txOptions: {
      retryOnDeadlock?: boolean;
      maxRetries?: number;
    }) {
      let firstLocked!: () => void;
      const firstReady = new Promise<void>((r) => (firstLocked = r));
      let secondLocked!: () => void;
      const secondReady = new Promise<void>((r) => (secondLocked = r));

      const attempts = { first: 0, second: 0 };

      const first = em.transaction(async (tem) => {
        attempts.first++;
        await tem.save(entity.EntityClass, { id: rowA, name: "first", age: attempts.first });
        firstLocked();
        await secondReady;
        await tem.save(entity.EntityClass, { id: rowB, name: "first", age: attempts.first });
      }, txOptions);

      const second = em.transaction(async (tem) => {
        attempts.second++;
        await tem.save(entity.EntityClass, { id: rowB, name: "second", age: attempts.second });
        secondLocked();
        await firstReady;
        await tem.save(entity.EntityClass, { id: rowA, name: "second", age: attempts.second });
      }, txOptions);

      return { first, second, attempts };
    }

    it(
      "without retryOnDeadlock the server's deadlock error propagates and the victim's writes roll back",
      async () => {
        const { first, second } = crossWriters({});

        const [r1, r2] = await Promise.allSettled([first, second]);
        const outcomes = [r1, r2];

        // The server kills exactly one of the two.
        const rejected = outcomes.filter((o) => o.status === "rejected");
        expect(rejected).toHaveLength(1);

        // The propagated error is the driver's native deadlock report — the
        // exact shape isDeadlockError() classifies, which is what makes
        // retryOnDeadlock able to fire at all.
        const error = (rejected[0] as PromiseRejectedResult).reason;
        expect(isServerDeadlock(type, error)).toBe(true);

        // Atomicity: the survivor's commit covers both rows; nothing of the
        // victim's first update remains.
        const survivor =
          outcomes[0].status === "fulfilled" ? "first" : "second";
        const rows: any[] = await em.find(entity.EntityClass, {
          orderBy: { id: "ASC" } as any,
        });
        expect(rows.map((r) => r.name)).toEqual([survivor, survivor]);
      },
      30000,
    );

    it(
      "with retryOnDeadlock the victim re-runs and both transactions land",
      async () => {
        const warnSpy = jest.spyOn((em as any).logger, "warn");
        try {
          const { first, second, attempts } = crossWriters({
            retryOnDeadlock: true,
            maxRetries: 3,
          });

          // Both must succeed — the victim through a retry.
          await Promise.all([first, second]);

          // One side ran twice, the other once.
          expect(attempts.first + attempts.second).toBe(3);

          // The retry was announced.
          const retryWarns = warnSpy.mock.calls.filter((c) =>
            /Deadlock detected/.test(String(c[0])),
          );
          expect(retryWarns.length).toBeGreaterThanOrEqual(1);

          // The retried transaction ran last, so its name is on both rows —
          // and both its statements committed.
          const retried = attempts.first === 2 ? "first" : "second";
          const rows: any[] = await em.find(entity.EntityClass, {
            orderBy: { id: "ASC" } as any,
          });
          expect(rows.map((r) => r.name)).toEqual([retried, retried]);
        } finally {
          warnSpy.mockRestore();
        }
      },
      30000,
    );

    it(
      "when every retry deadlocks again, the budget runs out and the last error propagates",
      async () => {
        // maxRetries: 1 → two attempts. A fresh partner re-creates the
        // deadlock for each one. The victim is pinned to the retrying side:
        // it holds only SELECT ... FOR UPDATE locks (lightest for InnoDB's
        // victim choice) and is always the first to block (PostgreSQL's
        // self-detecting waiter).
        const ATTEMPTS = 2;
        const partnerHolds: Array<() => void> = [];
        const partnerHoldsReady = Array.from(
          { length: ATTEMPTS },
          (_, i) => new Promise<void>((r) => (partnerHolds[i] = r)),
        );
        const victimBlocking: Array<() => void> = [];
        const victimBlockingReady = Array.from(
          { length: ATTEMPTS },
          (_, i) => new Promise<void>((r) => (victimBlocking[i] = r)),
        );

        let victimAttempts = 0;

        async function runPartner(round: number): Promise<void> {
          await em.transaction(async (tem) => {
            // UPDATE gives this side undo weight → not InnoDB's victim.
            await tem.save(entity.EntityClass, {
              id: rowB,
              name: `partner${round}`,
              age: round,
            });
            partnerHolds[round]();
            await victimBlockingReady[round];
            // Let the victim be the longer-waiting side before closing the
            // cycle (PostgreSQL's victim is the first to hit deadlock_timeout).
            await sleep(300);
            await tem.find(entity.EntityClass, {
              where: { id: rowA } as any,
              lock: LockMode.PESSIMISTIC_WRITE,
            });
          });
        }

        const partners = (async () => {
          for (let round = 0; round < ATTEMPTS; round++) {
            await runPartner(round);
          }
        })();

        const victim = em.transaction(
          async (tem) => {
            const round = victimAttempts++;
            await tem.find(entity.EntityClass, {
              where: { id: rowA } as any,
              lock: LockMode.PESSIMISTIC_WRITE,
            });
            await partnerHoldsReady[round];
            victimBlocking[round]();
            await tem.find(entity.EntityClass, {
              where: { id: rowB } as any,
              lock: LockMode.PESSIMISTIC_WRITE,
            });
          },
          { retryOnDeadlock: true, maxRetries: ATTEMPTS - 1, retryDelayMs: 100 },
        );

        const error = await victim.then(
          () => null,
          (e) => e,
        );

        expect(victimAttempts).toBe(ATTEMPTS);
        expect(error).not.toBeNull();
        expect(isServerDeadlock(type, error)).toBe(true);

        await partners;
      },
      60000,
    );

    describe("a deadlock in a call inside another transaction", () => {
      let attempts: number;
      let partner: Promise<unknown>;

      beforeEach(() => {
        attempts = 0;
      });

      /**
       * Updates both rows; the first attempt is the deadlock's victim. The
       * partner has inserted rows, so it outweighs the victim for InnoDB,
       * and it closes the cycle after the victim has begun to wait, so the
       * victim's deadlock_timeout runs out first on PostgreSQL.
       */
      async function updateBoth(): Promise<void> {
        const attempt = ++attempts;
        await em.save(entity.EntityClass, { id: rowA, name: "victim", age: attempt });
        if (attempt === 1) {
          let holds!: () => void;
          const holding = new Promise<void>((r) => (holds = r));
          partner = em.transaction(
            async (tem) => {
              await tem.insertMany(
                entity.EntityClass,
                Array.from({ length: 50 }, () => ({ name: "weight", age: 0 })),
              );
              await tem.save(entity.EntityClass, { id: rowB, name: "partner", age: 0 });
              holds();
              await sleep(300);
              await tem.save(entity.EntityClass, { id: rowA, name: "partner", age: 0 });
            },
            { propagation: "REQUIRES_NEW" },
          );
          await holding;
        }
        await em.save(entity.EntityClass, { id: rowB, name: "victim", age: attempt });
      }

      const names = async () => {
        const rows: any[] = await em.find(entity.EntityClass, { orderBy: { id: "ASC" } as any });
        return rows.filter((r) => r.name !== "weight").map((r) => r.name);
      };

      class Service {
        @Transactional({ propagation: "NESTED" })
        async step() {
          await updateBoth();
        }
      }

      it.each<[string, () => Promise<unknown>]>([
        ["a joined call that asks for a retry itself", () => em.transaction(updateBoth, { retryOnDeadlock: true })],
        ["a NESTED call", () => em.transaction(updateBoth, { propagation: "NESTED" })],
        ["a NESTED @Transactional method", () => new Service().step()],
      ])(
        "%s: the outer retry runs all of the transaction again",
        async (_name, inner) => {
          await em.transaction(
            async (tem) => {
              await tem.save(entity.EntityClass, { name: "outer", age: 0 });
              await inner();
            },
            { retryOnDeadlock: true },
          );
          await partner;

          expect(attempts).toBe(2);
          expect(await names()).toEqual(["victim", "victim", "outer"]);
        },
        30000,
      );

      it(
        "a joined call that asks for a retry fails the transaction as a whole when the outer call does not",
        async () => {
          const error = await em
            .transaction(async (tem) => {
              await tem.save(entity.EntityClass, { name: "outer", age: 0 });
              await tem.transaction(updateBoth, { retryOnDeadlock: true });
            })
            .then(() => null, (e) => e);
          await partner;

          expect(isServerDeadlock(type, error)).toBe(true);
          expect(attempts).toBe(1);
          expect(await names()).toEqual(["partner", "partner"]);
        },
        30000,
      );

      describe("that the callback catches", () => {
        const caught = async (tem: EntityManager) => {
          await tem.save(entity.EntityClass, { name: "outer", age: 0 });
          const error = await updateBoth().then(() => null, (e) => e);
          if (attempts === 1) expect(isServerDeadlock(type, error)).toBe(true);
        };
        class CatchingService {
          @Transactional()
          async run() {
            await caught(em);
          }
        }

        it.each<[string, () => Promise<unknown>]>([
          ["em.transaction()", () => em.transaction(caught)],
          ["a @Transactional method", () => new CatchingService().run()],
          [
            "a NESTED call whose error is another one",
            () =>
              em.transaction(async (tem) => {
                const inner = tem.transaction(
                  async () => {
                    await caught(tem);
                    throw new Error("business rule");
                  },
                  { propagation: "NESTED" },
                );
                await expect(inner).rejects.toThrow("business rule");
                // PostgreSQL undid the deadlock with the savepoint.
                if (type === "postgres") await caughtDuplicate(tem);
              }),
          ],
        ])(
          "%s fails, and nothing it wrote is stored",
          async (_name, run) => {
            const error = await run().then(() => null, (e) => e);
            await partner;

            expect(error).toMatchObject({ code: "ORM_TRANSACTION_ROLLED_BACK" });
            expect(error.cause).toBeInstanceOf(Error);
            expect(await names()).toEqual(["partner", "partner"]);
          },
          30000,
        );

        it(
          "retryOnDeadlock runs the transaction again",
          async () => {
            await em.transaction(caught, { retryOnDeadlock: true });
            await partner;

            expect(attempts).toBe(2);
            expect(await names()).toEqual(["victim", "victim", "outer"]);
          },
          30000,
        );

        it(
          "a statement after it does not run",
          async () => {
            let later: any;
            const run = em.transaction(async (tem) => {
              await caught(tem);
              later = await tem.save(entity.EntityClass, { name: "later", age: 0 }).then(() => null, (e) => e);
            });
            await expect(run).rejects.toMatchObject({ code: "ORM_TRANSACTION_ROLLED_BACK" });
            await partner;

            const refused = type === "postgres" ? "25P02" : "ORM_TRANSACTION_ROLLED_BACK";
            expect(later).toMatchObject({ code: refused });
            expect(await names()).toEqual(["partner", "partner"]);
          },
          30000,
        );
      });

      // MySQL and MariaDB ran these after the rollback, each in a
      // transaction of its own, and ROLLBACK did not undo them.
      it(
        "statements issued together with the one that deadlocks are not stored",
        async () => {
          const run = em.transaction(async (tem) => {
            const later = () => tem.insertMany(entity.EntityClass, [{ name: "later", age: 0 }]);
            await tem.save(entity.EntityClass, { id: rowA, name: "victim", age: 1 });
            let holds!: () => void;
            const holding = new Promise<void>((r) => (holds = r));
            partner = em.transaction(
              async (other) => {
                await other.insertMany(
                  entity.EntityClass,
                  Array.from({ length: 50 }, () => ({ name: "weight", age: 0 })),
                );
                await other.save(entity.EntityClass, { id: rowB, name: "partner", age: 0 });
                holds();
                await sleep(300);
                await other.save(entity.EntityClass, { id: rowA, name: "partner", age: 0 });
              },
              { propagation: "REQUIRES_NEW" },
            );
            await holding;
            const blocked = tem.find(entity.EntityClass, {
              where: { id: rowB } as any,
              lock: LockMode.PESSIMISTIC_WRITE,
            });
            await Promise.all([blocked, later(), later()]);
          });
          const error = await run.then(() => null, (e) => e);
          await partner;

          expect(isServerDeadlock(type, error)).toBe(true);
          expect(await names()).toEqual(["partner", "partner"]);
        },
        30000,
      );
    });

    /** Writes a row, then catches the error of one whose key is taken. */
    async function caughtDuplicate(tem: EntityManager): Promise<void> {
      await tem.insertMany(entity.EntityClass, [{ name: "kept", age: 0 }]);
      const duplicate = tem.insertMany(entity.EntityClass, [{ id: rowA, name: "duplicate", age: 0 }]);
      await expect(duplicate).rejects.toMatchObject({ code: "ORM_UNIQUE_VIOLATION" });
    }

    describe("a constraint violation the callback catches", () => {
      const names = async () =>
        (await em.find(entity.EntityClass, { orderBy: { id: "ASC" } as any })).map((row: any) => row.name);

      it("fails the transaction on PostgreSQL, which undoes all of it; the others undo the statement", async () => {
        const run = em.transaction(caughtDuplicate).then(() => null, (e) => e);
        if (type === "postgres") {
          expect(await run).toMatchObject({
            code: "ORM_TRANSACTION_ROLLED_BACK",
            cause: { code: "ORM_UNIQUE_VIOLATION" },
          });
          expect(await names()).toEqual(["a", "b"]);
        } else {
          expect(await run).toBeNull();
          expect(await names()).toEqual(["a", "b", "kept"]);
        }
      });

      it("a NESTED call undoes the statement alone, and the transaction commits", async () => {
        await em.transaction(async (tem) => {
          await tem.insertMany(entity.EntityClass, [{ name: "outer", age: 0 }]);
          const nested = tem.transaction(
            () => tem.insertMany(entity.EntityClass, [{ id: rowA, name: "duplicate", age: 0 }]),
            { propagation: "NESTED" },
          );
          await expect(nested).rejects.toMatchObject({ code: "ORM_UNIQUE_VIOLATION" });
        });
        expect(await names()).toEqual(["a", "b", "outer"]);
      });
    });

    // A row written while ROLLBACK was on its way was committed on its own.
    it("a callback that fails while another part of it still writes stores nothing", async () => {
      for (const delay of [0, 5, 10, 20]) {
        const run = em.transaction(async (tem) => {
          const writes = async () => {
            for (let i = 0; i < 200; i++) await tem.insertMany(entity.EntityClass, [{ name: "late", age: i }]);
          };
          const stop = async () => {
            await sleep(delay);
            throw new Error("stop");
          };
          await Promise.all([writes(), stop()]);
        });
        await expect(run).rejects.toThrow("stop");
      }
      await sleep(200);
      const rows: any[] = await em.find(entity.EntityClass, { orderBy: { id: "ASC" } as any });
      expect(rows.map((row) => row.name)).toEqual(["a", "b"]);
    }, 20000);

    it("a write that MariaDB refuses because the row changed since the snapshot ends the transaction", async () => {
      const [setting]: any[] =
        type === "postgres" ? [] : await em.query("SHOW VARIABLES LIKE 'innodb_snapshot_isolation'");
      if (setting?.Value !== "ON") return;
      const run = em.transaction(
        async (tem) => {
          await tem.insertMany(entity.EntityClass, [{ name: "mine", age: 0 }]);
          await tem.find(entity.EntityClass);
          await em.transaction((other) => other.save(entity.EntityClass, { id: rowA, name: "changed", age: 1 }), {
            propagation: "REQUIRES_NEW",
          });
          await tem.save(entity.EntityClass, { id: rowA, name: "mine", age: 2 }).catch(() => {});
        },
        { isolationLevel: "REPEATABLE READ" },
      );
      await expect(run).rejects.toMatchObject({ code: "ORM_TRANSACTION_ROLLED_BACK", cause: { errno: 1020 } });
      const rows: any[] = await em.find(entity.EntityClass, { orderBy: { id: "ASC" } as any });
      expect(rows.map((row) => row.name)).toEqual(["changed", "b"]);
    });
  },
);
