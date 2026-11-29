import { OrmError } from "../errors/OrmError";
import { OrmErrorCode } from "../errors/OrmErrorCode";

/** Driver and socket codes for a connection that is gone. */
const LOST_CONNECTION_CODES = new Set([
  "PROTOCOL_CONNECTION_LOST",
  "ECONNRESET",
  "ECONNABORTED",
  "EPIPE",
  "ETIMEDOUT",
  // PostgreSQL: the server ended the session (pg_terminate_backend, a
  // shutdown, a crashed backend).
  "57P01",
  "57P02",
]);

/**
 * MySQL / MariaDB server errors sent just before the server closes the
 * connection: ER_SERVER_SHUTDOWN, ER_CONNECTION_KILLED (MariaDB),
 * ER_CLIENT_INTERACTION_TIMEOUT (MySQL 8).
 */
const LOST_CONNECTION_ERRNOS = new Set([1053, 1927, 4031]);

/**
 * Whether `error` says the connection it ran on is gone.
 *
 * mysql2 marks such errors `fatal`. pg raises plain errors with no code
 * once the socket has closed ("Connection terminated unexpectedly", "Client
 * has encountered a connection error and is not queryable"), so for those
 * only the message tells.
 *
 * @internal Package-internal — not a public API.
 */
export function isConnectionLostError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const { code, errno, fatal, message } = error as {
    code?: unknown;
    errno?: unknown;
    fatal?: unknown;
    message?: unknown;
  };
  if (fatal === true) return true;
  if (typeof code === "string") {
    if (LOST_CONNECTION_CODES.has(code)) return true;
    // SQLSTATE class 08: connection exception.
    if (/^08[0-9A-Z]{3}$/.test(code)) return true;
  }
  if (typeof errno === "number" && LOST_CONNECTION_ERRNOS.has(errno)) return true;
  return (
    typeof message === "string" &&
    /^Connection terminated|is not queryable$/.test(message)
  );
}

/**
 * The error a transaction fails with when its ROLLBACK fails too. The error
 * that failed the transaction is the `cause`, and the ROLLBACK's error is
 * `rollbackError`.
 *
 * A ROLLBACK that fails because the connection is gone reports
 * `ORM_CONNECTION_LOST`. The server ends a transaction whose connection
 * closes, so nothing it wrote was committed. A ROLLBACK only runs before
 * COMMIT is sent, which is what makes that true. Any other ROLLBACK failure
 * reports `ORM_TRANSACTION_ROLLBACK_FAILED`.
 *
 * @internal Package-internal — not a public API.
 */
export function rollbackFailure(error: unknown, rollbackError: unknown): OrmError {
  const original = error instanceof Error ? error : new Error(String(error));
  const failure =
    isConnectionLostError(rollbackError) || isConnectionLostError(original)
      ? new OrmError(
          OrmErrorCode.CONNECTION_LOST,
          `The transaction's connection was lost, so the transaction ended without committing: ${original.message}`,
          "Nothing the transaction wrote was committed. The pool opens a new connection for the next transaction",
          { cause: original },
        )
      : new OrmError(
          OrmErrorCode.TRANSACTION_ROLLBACK_FAILED,
          `Transaction failed and rollback also failed: ${original.message}`,
          undefined,
          { cause: original },
        );
  (failure as OrmError & { rollbackError?: unknown }).rollbackError = rollbackError;
  return failure;
}
