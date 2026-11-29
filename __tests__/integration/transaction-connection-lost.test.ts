/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * A transaction whose connection the server closes fails with
 * `ORM_CONNECTION_LOST` (MySQL/MariaDB + PostgreSQL).
 *
 * The ROLLBACK that follows the failure cannot run on a closed connection,
 * and that second failure used to name the error:
 * `ORM_TRANSACTION_ROLLBACK_FAILED`, "Transaction failed and rollback also
 * failed", for a transaction the server had already ended.
 */
import "reflect-metadata";
import { getTestDrivers, type TestDriverConfig } from "./helpers/driver-config";
import { EntityManager } from "../../src/core/EntityManager";
import { DatabaseClient } from "../../src/DatabaseClient";
import { Transactional } from "../../src/decorators/Transactional";
import { OrmError } from "../../src/errors/OrmError";
import { OrmErrorCode } from "../../src/errors/OrmErrorCode";

const rejectionOf = async (work: () => Promise<unknown>): Promise<any> => {
  try {
    await work();
  } catch (error) {
    return error;
  }
  throw new Error("expected the call to throw");
};

const rowsOf = (result: any): any[] => (Array.isArray(result) ? result : (result?.rows ?? []));

describe.each(getTestDrivers())(
  "[Integration] $label: a transaction whose connection is lost",
  ({ type, options }: TestDriverConfig) => {
    const connectionName = `tcl_${type}`;
    let em: EntityManager;

    beforeAll(async () => {
      em = new EntityManager();
      await em.register(
        {
          ...options,
          entities: [],
          synchronize: false,
          logging: false,
          // The lost connection is reported here, not as a warning.
          onConnectionError: () => undefined,
        } as any,
        connectionName,
      );
    });

    afterAll(async () => {
      await em.propagateShutdown({ closeConnections: true }).catch(() => undefined);
    });

    /**
     * Has another connection of the pool close the one `tx` runs on. The
     * pool's own query() runs outside any transaction.
     */
    const closeConnectionOf = async (tx: EntityManager): Promise<void> => {
      const pool = DatabaseClient.getInstance().getConnection(connectionName);
      if (type === "postgres") {
        const [{ pid }] = rowsOf(await tx.query("SELECT pg_backend_pid() AS pid"));
        await pool.query(`SELECT pg_terminate_backend(${Number(pid)})`);
      } else {
        const [{ pid }] = rowsOf(await tx.query("SELECT CONNECTION_ID() AS pid"));
        await pool.query(`KILL ${Number(pid)}`);
      }
      // Let the driver see the socket close.
      await new Promise((resolve) => setTimeout(resolve, 300));
    };

    it("reports the statement that found the connection closed as a lost connection", async () => {
      const error = await rejectionOf(() =>
        em.transaction(async (tx) => {
          await closeConnectionOf(tx);
          await tx.query("SELECT 1");
        }),
      );

      expect(error).toBeInstanceOf(OrmError);
      expect(error.code).toBe(OrmErrorCode.CONNECTION_LOST);
      expect(error.cause).toBeInstanceOf(Error);
      expect(error.rollbackError).toBeInstanceOf(Error);
    });

    it("reports a lost connection under the error that failed the transaction", async () => {
      const failure = new Error("the work failed");
      const error = await rejectionOf(() =>
        em.transaction(async (tx) => {
          await closeConnectionOf(tx);
          throw failure;
        }),
      );

      expect(error.code).toBe(OrmErrorCode.CONNECTION_LOST);
      expect(error.cause).toBe(failure);
      expect(error.message).toContain("the work failed");
    });

    it("reports it the same way from a @Transactional method", async () => {
      class Work {
        @Transactional({ connectionName })
        async run(): Promise<void> {
          await closeConnectionOf(em);
          await em.query("SELECT 1");
        }
      }

      const error = await rejectionOf(() => new Work().run());

      expect(error.code).toBe(OrmErrorCode.CONNECTION_LOST);
      expect(error.cause).toBeInstanceOf(Error);
      expect(error.rollbackError).toBeInstanceOf(Error);
    });

    it("runs the next transaction on a new connection", async () => {
      const result = await em.transaction(async (tx) => rowsOf(await tx.query("SELECT 1 AS one")));
      expect(Number(result[0].one)).toBe(1);
    });
  },
);
