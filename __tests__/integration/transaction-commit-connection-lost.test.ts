/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * A transaction whose connection is lost at COMMIT (MySQL/MariaDB +
 * PostgreSQL).
 *
 * - Lost while COMMIT runs: the server may or may not have committed, and
 *   the client cannot tell. It fails with `ORM_TRANSACTION_OUTCOME_UNKNOWN`.
 *   PostgreSQL holds COMMIT open here with a deferred trigger that sleeps,
 *   and another connection terminates the backend meanwhile.
 * - Lost before COMMIT was sent: the driver refuses to send it, and the
 *   server has ended the transaction without committing. It fails with
 *   `ORM_CONNECTION_LOST`.
 *
 * Both used to reject with the driver's own error.
 */
import "reflect-metadata";
import { getTestDrivers, type TestDriverConfig } from "./helpers/driver-config";
import { generateTableName } from "./helpers/create-test-entity";
import { EntityManager } from "../../src/core/EntityManager";
import { DatabaseClient } from "../../src/DatabaseClient";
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

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe.each(getTestDrivers())(
  "[Integration] $label: a transaction whose connection is lost at COMMIT",
  ({ type, options }: TestDriverConfig) => {
    const connectionName = `tccl_${type}`;
    const table = generateTableName("commit_lost");
    let em: EntityManager;

    const pool = () => DatabaseClient.getInstance().getConnection(connectionName);
    const q = (name: string) => (type === "postgres" ? `"${name}"` : `\`${name}\``);

    beforeAll(async () => {
      em = new EntityManager();
      await em.register(
        {
          ...options,
          entities: [],
          synchronize: false,
          logging: false,
          onConnectionError: () => undefined,
        } as any,
        connectionName,
      );
      await pool().query(`CREATE TABLE ${q(table)} (id INT PRIMARY KEY)`);
    });

    afterAll(async () => {
      if (type === "postgres") {
        await pool().query(`DROP FUNCTION IF EXISTS ${q(`${table}_slow`)}() CASCADE`).catch(() => undefined);
      }
      await pool().query(`DROP TABLE IF EXISTS ${q(table)}`).catch(() => undefined);
      await em.propagateShutdown({ closeConnections: true }).catch(() => undefined);
    });

    const backendIdOf = async (tx: EntityManager): Promise<number> => {
      const sqlText = type === "postgres" ? "SELECT pg_backend_pid() AS pid" : "SELECT CONNECTION_ID() AS pid";
      const [{ pid }] = rowsOf(await tx.query(sqlText));
      return Number(pid);
    };

    const terminate = async (pid: number): Promise<void> => {
      await pool().query(type === "postgres" ? `SELECT pg_terminate_backend(${pid})` : `KILL ${pid}`);
    };

    const countRows = async (id: number): Promise<number> => {
      const rows = rowsOf(await pool().query(`SELECT COUNT(*) AS n FROM ${q(table)} WHERE id = ${id}`));
      return Number(rows[0].n);
    };

    (type === "postgres" ? it : it.skip)(
      "fails with ORM_TRANSACTION_OUTCOME_UNKNOWN when the connection is lost while COMMIT runs",
      async () => {
        const fn = q(`${table}_slow`);
        await pool().query(
          `CREATE FUNCTION ${fn}() RETURNS trigger AS $$ BEGIN PERFORM pg_sleep(3); RETURN NULL; END $$ LANGUAGE plpgsql`,
        );
        await pool().query(
          `CREATE CONSTRAINT TRIGGER ${q(`${table}_slow_trg`)} AFTER INSERT ON ${q(table)} ` +
            `DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ${fn}()`,
        );

        let killer: Promise<void> | undefined;
        const error = await rejectionOf(() =>
          em.transaction(async (tx) => {
            const pid = await backendIdOf(tx);
            await tx.query(`INSERT INTO ${q(table)} (id) VALUES (1)`);
            // COMMIT runs the deferred trigger, which sleeps; end the session
            // while it does.
            killer = sleep(800).then(() => terminate(pid));
          }),
        );
        await killer;

        expect(error).toBeInstanceOf(OrmError);
        expect(error.code).toBe(OrmErrorCode.TRANSACTION_OUTCOME_UNKNOWN);
        expect(error.cause).toBeInstanceOf(Error);
        expect(error.rollbackError).toBeUndefined();
        // Here the server ended the session before COMMIT finished; the
        // client could not have known.
        expect(await countRows(1)).toBe(0);

        await pool().query(`DROP FUNCTION ${fn}() CASCADE`);
      },
    );

    it("fails with ORM_CONNECTION_LOST when the connection is lost before COMMIT is sent", async () => {
      const error = await rejectionOf(() =>
        em.transaction(async (tx) => {
          await tx.query(`INSERT INTO ${q(table)} (id) VALUES (2)`);
          await terminate(await backendIdOf(tx));
          // Let the driver see the socket close.
          await sleep(300);
        }),
      );

      expect(error).toBeInstanceOf(OrmError);
      expect(error.code).toBe(OrmErrorCode.CONNECTION_LOST);
      expect(error.message).toContain("before COMMIT");
      expect(error.cause).toBeInstanceOf(Error);
      expect(await countRows(2)).toBe(0);
    });

    it("runs the next transaction on a new connection", async () => {
      await em.transaction(async (tx) => {
        await tx.query(`INSERT INTO ${q(table)} (id) VALUES (3)`);
      });
      expect(await countRows(3)).toBe(1);
    });
  },
);
