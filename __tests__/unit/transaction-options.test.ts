/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Coverage for the decorator-free transaction options on `em.transaction()`.
 *
 * These bring the programmatic API to parity with `@Transactional` so the
 * decorator is never the *only* way to set isolation level, propagation, or
 * the target connection.
 */

jest.mock("../../src/dialects/TransactionSessionManager");

import "reflect-metadata";
import { EntityManager } from "../../src/core/EntityManager";
import { TransactionSessionManager } from "../../src/dialects/TransactionSessionManager";
import { TransactionPropagation } from "../../src/decorators/Transactional";

const MockedTSM = TransactionSessionManager as jest.MockedClass<
  typeof TransactionSessionManager
>;

type Mocks = {
  connect: jest.Mock;
  startTransaction: jest.Mock;
  commit: jest.Mock;
  rollback: jest.Mock;
  close: jest.Mock;
  savepoint: jest.Mock;
  rollbackTo: jest.Mock;
};

function installSessionMock(): Mocks {
  const mocks: Mocks = {
    connect: jest.fn().mockResolvedValue(undefined),
    startTransaction: jest.fn().mockResolvedValue(undefined),
    commit: jest.fn().mockResolvedValue(undefined),
    rollback: jest.fn().mockResolvedValue(undefined),
    close: jest.fn().mockResolvedValue(undefined),
    savepoint: jest.fn().mockResolvedValue(undefined),
    rollbackTo: jest.fn().mockResolvedValue(undefined),
  };
  MockedTSM.mockImplementation(
    () =>
      ({
        connect: mocks.connect,
        startTransaction: mocks.startTransaction,
        commit: mocks.commit,
        rollback: mocks.rollback,
        close: mocks.close,
        savepoint: mocks.savepoint,
        rollbackTo: mocks.rollbackTo,
        query: jest.fn(),
        connectToNode: jest.fn().mockResolvedValue(undefined),
      }) as any,
  );
  return mocks;
}

describe("EntityManager.transaction() — decorator-free options", () => {
  let mocks: Mocks;

  beforeEach(() => {
    jest.clearAllMocks();
    mocks = installSessionMock();
  });

  describe("isolationLevel", () => {
    it("forwards the isolation level to startTransaction()", async () => {
      const em = new EntityManager();
      await em.transaction(async () => "ok", { isolationLevel: "SERIALIZABLE" });
      expect(mocks.startTransaction).toHaveBeenCalledWith("SERIALIZABLE");
    });

    it("starts with the driver default when no isolation level is given", async () => {
      const em = new EntityManager();
      await em.transaction(async () => "ok");
      expect(mocks.startTransaction).toHaveBeenCalledWith(undefined);
    });
  });

  describe("connectionName", () => {
    it("connects on the named connection", async () => {
      const em = new EntityManager();
      await em.transaction(async () => "ok", { connectionName: "replica" });
      expect(mocks.connect).toHaveBeenCalledWith("replica");
    });
  });

  describe("propagation: REQUIRED (default)", () => {
    it("reuses the ambient transaction for a nested call", async () => {
      const em = new EntityManager();
      await em.transaction(async (outer) => {
        await outer.transaction(async () => "inner");
        return "outer";
      });

      // Only the outer transaction opens a session.
      expect(MockedTSM).toHaveBeenCalledTimes(1);
      expect(mocks.startTransaction).toHaveBeenCalledTimes(1);
      expect(mocks.commit).toHaveBeenCalledTimes(1);
    });
  });

  describe("propagation: REQUIRES_NEW", () => {
    it("opens a fresh session even inside an ambient transaction", async () => {
      const em = new EntityManager();
      await em.transaction(async (outer) => {
        await outer.transaction(async () => "inner", {
          propagation: TransactionPropagation.REQUIRES_NEW,
        });
        return "outer";
      });

      // Outer + inner each open their own session.
      expect(MockedTSM).toHaveBeenCalledTimes(2);
      expect(mocks.startTransaction).toHaveBeenCalledTimes(2);
      expect(mocks.commit).toHaveBeenCalledTimes(2);
    });

    it("opens a session even when there is no ambient transaction", async () => {
      const em = new EntityManager();
      await em.transaction(async () => "fresh", {
        propagation: TransactionPropagation.REQUIRES_NEW,
      });
      expect(MockedTSM).toHaveBeenCalledTimes(1);
      expect(mocks.commit).toHaveBeenCalledTimes(1);
    });
  });

  describe("propagation: NESTED", () => {
    it("creates a savepoint within the ambient transaction", async () => {
      const em = new EntityManager();
      await em.transaction(async (outer) => {
        await outer.transaction(async () => "nested", {
          propagation: TransactionPropagation.NESTED,
        });
        return "outer";
      });

      // No second session — the nested block runs on a savepoint.
      expect(MockedTSM).toHaveBeenCalledTimes(1);
      expect(mocks.savepoint).toHaveBeenCalledTimes(1);
      expect(mocks.savepoint).toHaveBeenCalledWith(
        expect.stringMatching(/^sp_em_\d+$/),
      );
      expect(mocks.commit).toHaveBeenCalledTimes(1);
    });

    it("rolls back to the savepoint on inner error, leaving the outer tx intact", async () => {
      const em = new EntityManager();
      const result = await em.transaction(async (outer) => {
        try {
          await outer.transaction(
            async () => {
              throw new Error("inner failed");
            },
            { propagation: TransactionPropagation.NESTED },
          );
        } catch {
          // swallow so the outer can commit
        }
        return "outer-ok";
      });

      expect(result).toBe("outer-ok");
      expect(mocks.savepoint).toHaveBeenCalledTimes(1);
      expect(mocks.rollbackTo).toHaveBeenCalledTimes(1);
      // Correlate the two: rolling back to a DIFFERENT savepoint than the one
      // just created would discard the outer transaction's earlier work, and
      // counting calls alone can't tell the difference.
      expect(mocks.rollbackTo).toHaveBeenCalledWith(
        mocks.savepoint.mock.calls[0][0],
      );
      expect(mocks.commit).toHaveBeenCalledTimes(1);
      expect(mocks.rollback).not.toHaveBeenCalled();
    });

    it("names concurrent nested savepoints distinctly across EntityManager instances", async () => {
      // Each EntityManager owns its own TransactionRunner, but they share the
      // ambient session through AsyncLocalStorage. Per-instance counters would
      // emit `sp_em_1` twice on the same session: the inner SAVEPOINT shadows
      // the outer one, so the outer ROLLBACK TO lands on the inner (later)
      // marker and silently keeps work it meant to undo.
      const emA = new EntityManager();
      const emB = new EntityManager();

      await emA.transaction(async (outer) => {
        await outer.transaction(
          async () => {
            await emB.transaction(async () => "inner-b", {
              propagation: TransactionPropagation.NESTED,
            });
            return "inner-a";
          },
          { propagation: TransactionPropagation.NESTED },
        );
        return "ok";
      });

      const names = mocks.savepoint.mock.calls.map((c) => c[0]);
      expect(names).toHaveLength(2);
      expect(new Set(names).size).toBe(2);
    });

    it("falls back to opening a transaction when there is no ambient session", async () => {
      const em = new EntityManager();
      await em.transaction(async () => "no-parent", {
        propagation: TransactionPropagation.NESTED,
      });

      expect(MockedTSM).toHaveBeenCalledTimes(1);
      expect(mocks.startTransaction).toHaveBeenCalledTimes(1);
      expect(mocks.savepoint).not.toHaveBeenCalled();
    });
  });

  describe("retryOnDeadlock", () => {
    const deadlock = () =>
      Object.assign(new Error("Deadlock found when trying to get lock"), {
        code: "ER_LOCK_DEADLOCK",
        errno: 1213,
      });
    const retry = { retryOnDeadlock: true, maxRetries: 2, retryDelayMs: 0 };

    /** Runs `inner` in a transaction and counts how often each callback ran. */
    async function run(outerOptions: object, inner: object, failures: number) {
      const em = new EntityManager();
      jest.spyOn((em as any).logger, "warn").mockImplementation(() => undefined);
      const runs = { outer: 0, inner: 0 };
      const error = await em
        .transaction(async (outer) => {
          runs.outer++;
          await outer.transaction(async () => {
            if (++runs.inner <= failures) throw deadlock();
          }, inner);
        }, outerOptions)
        .then(() => null, (e: any) => e);
      return { runs, error };
    }

    it("is left to the call that opened the transaction when the call joined one", async () => {
      const { runs, error } = await run(retry, retry, 1);
      expect(error).toBeNull();
      expect(runs).toEqual({ outer: 2, inner: 2 });
      expect(mocks.rollback).toHaveBeenCalledTimes(1);
      expect(mocks.commit).toHaveBeenCalledTimes(1);
    });

    it("a joined call fails with the deadlock when the outer call does not retry", async () => {
      const { runs, error } = await run({}, retry, 1);
      expect(error.errno).toBe(1213);
      expect(runs).toEqual({ outer: 1, inner: 1 });
      expect(mocks.commit).not.toHaveBeenCalled();
    });

    it("a REQUIRES_NEW call retries its own transaction", async () => {
      const { runs, error } = await run({}, { ...retry, propagation: "REQUIRES_NEW" }, 1);
      expect(error).toBeNull();
      expect(runs).toEqual({ outer: 1, inner: 2 });
    });

    it("the outer call retries a deadlock in a NESTED step whose savepoint is gone", async () => {
      mocks.rollbackTo.mockRejectedValue(
        Object.assign(new Error("SAVEPOINT sp does not exist"), { errno: 1305 }),
      );
      const { runs, error } = await run(retry, { propagation: "NESTED" }, 1);
      expect(error).toBeNull();
      expect(runs).toEqual({ outer: 2, inner: 2 });
    });
  });

  it("a NESTED step reports its own error as the cause when ROLLBACK TO fails too", async () => {
    const gone = Object.assign(new Error("SAVEPOINT sp does not exist"), { errno: 1305 });
    mocks.rollbackTo.mockRejectedValue(gone);
    const em = new EntityManager();
    const failed = new Error("step failed");
    const error: any = await em
      .transaction((outer) =>
        outer.transaction(async () => Promise.reject(failed), { propagation: "NESTED" }),
      )
      .then(() => null, (e) => e);
    expect(error.code).toBe("ORM_TRANSACTION_ROLLBACK_FAILED");
    expect(error.cause).toBe(failed);
    expect(error.rollbackError).toBe(gone);
  });
});
