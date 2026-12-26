import { OrmError } from "../../errors/OrmError";
import { OrmErrorCode } from "../../errors/OrmErrorCode";

/**
 * Thrown when the PostgreSQL data source is used before it connected, or for a
 * transaction that has ended.
 */
export class PostgresConnectionError extends OrmError {
  constructor(message = "PostgreSQL database connection is not established.", hint?: string) {
    super(OrmErrorCode.NOT_CONNECTED, message, hint);
    this.name = "PostgresConnectionError";
  }
}
