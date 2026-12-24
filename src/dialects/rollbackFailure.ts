import { OrmError } from "../errors/OrmError";
import { OrmErrorCode } from "../errors/OrmErrorCode";
import { isDeadlockError } from "../core/entity-manager/internal-utils";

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
 * Whether `error` is a driver refusing to send a statement because its
 * connection is already gone. The statement never reached the server.
 *
 * - pg: "Client has encountered a connection error and is not queryable",
 *   "Client was closed and is not queryable"
 * - mysql2: "Can't add new command when connection is in closed state"
 */
function isUnsentOnClosedConnection(error: unknown): boolean {
  const message = (error as { message?: unknown } | null)?.message;
  return (
    typeof message === "string" &&
    /is not queryable$|^Can't add new command when connection is in closed state/.test(message)
  );
}

/**
 * The error a COMMIT that failed rejects with.
 *
 * A COMMIT on a connection that was already gone was never sent. The server
 * ends a transaction whose connection closes, so nothing it wrote was
 * committed: that is `ORM_CONNECTION_LOST`, as for a lost connection before
 * COMMIT. A COMMIT whose connection is lost after it was sent may or may not
 * have committed before the server lost the connection, and the client
 * cannot tell: that is `ORM_TRANSACTION_OUTCOME_UNKNOWN`. Running the
 * transaction again could then write its changes twice. Any other error, a
 * deferred constraint or a serialization failure, is returned as it is.
 *
 * @internal Package-internal — not a public API.
 */
export function commitFailure(commitError: unknown): unknown {
  if (!isConnectionLostError(commitError)) return commitError;
  const detail = commitError instanceof Error ? commitError.message : String(commitError);
  if (isUnsentOnClosedConnection(commitError)) {
    return new OrmError(
      OrmErrorCode.CONNECTION_LOST,
      `The transaction's connection was lost before COMMIT, so the transaction ended without committing: ${detail}`,
      "Nothing the transaction wrote was committed. The pool opens a new connection for the next transaction",
      { cause: commitError },
    );
  }
  return new OrmError(
    OrmErrorCode.TRANSACTION_OUTCOME_UNKNOWN,
    `The connection was lost while COMMIT was running, so whether the transaction committed is unknown: ${detail}`,
    "Check whether the transaction's changes are in the database before running it again",
    { cause: commitError },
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

/**
 * The error a step inside a savepoint fails with when its ROLLBACK TO
 * SAVEPOINT fails too.
 *
 * MySQL and MariaDB answer a deadlock by rolling back the whole transaction,
 * its savepoints with it, so the ROLLBACK TO after a deadlock always fails
 * ("SAVEPOINT ... does not exist"). The deadlock is what happened, and what
 * the `retryOnDeadlock` of the enclosing transaction has to see, so it is
 * returned as it is. Any other failure is reported like a failed ROLLBACK.
 *
 * @internal Package-internal — not a public API.
 */
export function savepointRollbackFailure(error: unknown, rollbackError: unknown): unknown {
  return isDeadlockError(error) ? error : rollbackFailure(error, rollbackError);
}

/**
 * Rolls `session` back to the savepoint `name` after `error` failed the step
 * it guards. When that fails too, throws {@link savepointRollbackFailure}.
 *
 * @internal Package-internal — not a public API.
 */
export async function rollbackToSavepoint(
  session: { rollbackTo(name: string): Promise<unknown> },
  name: string,
  error: unknown,
): Promise<void> {
  try {
    await session.rollbackTo(name);
  } catch (rollbackError) {
    throw savepointRollbackFailure(error, rollbackError);
  }
}
