import { OrmError } from "../../errors/OrmError";
import { OrmErrorCode } from "../../errors/OrmErrorCode";
import { toConstraintViolation } from "../../dialects/constraintViolation";
import type { TransactionSessionManager } from "../../dialects/TransactionSessionManager";
import { okPacket, resultRows, type DriverExecResult } from "./entity-access";

/**
 * MySQL / MariaDB codes for the duplicate key an `INSERT IGNORE` is sent to
 * skip: ER_DUP_ENTRY, ER_DUP_ENTRY_WITH_KEY_NAME.
 */
const DUPLICATE_KEY_CODES = new Set([1062, 1586]);

/**
 * Refuses an `INSERT IGNORE` that went through only because the server
 * turned an error other than a duplicate key into a warning.
 *
 * MySQL / MariaDB have no `ON CONFLICT DO NOTHING`, so the skip-on-conflict
 * writes send `INSERT IGNORE`. IGNORE downgrades every error in the
 * statement, strict mode or not: a NULL in a NOT NULL column is stored as
 * the column's implicit default, an over-long value is cut, and a row whose
 * foreign key or CHECK constraint fails is dropped. The caller meant only
 * the duplicate key, so any other warning fails the write here — where
 * PostgreSQL and SQLite fail the statement itself.
 *
 * The statement's warning count comes back on its OK packet, so a statement
 * without warnings costs nothing more; one with warnings costs a
 * `SHOW WARNINGS` on the same connection, which reports the last
 * statement's. Notes are skipped: strict mode reports a rounded fraction as
 * a note on a plain INSERT too.
 *
 * The error is thrown inside the caller's transaction, so an ORM-opened one
 * rolls the row back. Inside a transaction the application opened, the row
 * stays until that transaction rolls back.
 *
 * @param site - The call the application made, for the message.
 * @throws ForeignKeyViolationError for a foreign key that points nowhere.
 * @throws OrmError (`INVALID_QUERY`) for any other downgraded error, with
 *   the server's `errno` and `sqlMessage` on its `cause`.
 */
export async function refuseDowngradedInsertErrors(
  session: TransactionSessionManager,
  result: DriverExecResult | undefined,
  site: string,
): Promise<void> {
  if (!okPacket(result)?.warningStatus) return;

  const shown = (await session.query("SHOW WARNINGS")) as DriverExecResult | undefined;
  const downgraded = resultRows(shown).find(
    (w) => w.Level !== "Note" && !DUPLICATE_KEY_CODES.has(Number(w.Code)),
  );
  if (!downgraded) return;

  const errno = Number(downgraded.Code);
  const sqlMessage = String(downgraded.Message);
  const serverError = { message: sqlMessage, errno, sqlMessage };
  const violation = toConstraintViolation(serverError);
  if (violation !== serverError) throw violation;

  throw new OrmError(
    OrmErrorCode.INVALID_QUERY,
    `${site} was refused: the server reported "${sqlMessage}" (${errno}). ` +
      `INSERT IGNORE turns that error into a warning; only a duplicate key is skipped.`,
    "Correct the value so the row can be stored as given.",
    { cause: serverError },
  );
}
