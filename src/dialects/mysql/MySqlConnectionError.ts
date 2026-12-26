import { OrmError } from "../../errors/OrmError";
import { OrmErrorCode } from "../../errors/OrmErrorCode";

/**
 * Thrown when the MySQL data source is used before it connected, or for a
 * transaction that has ended.
 */
export class MySqlConnectionError extends OrmError {
  constructor(message = "Database connection is not established.", hint?: string) {
    super(OrmErrorCode.NOT_CONNECTED, message, hint);
    this.name = "MySqlConnectionError";
  }
}
