import { OrmError } from "../../errors/OrmError";
import { OrmErrorCode } from "../../errors/OrmErrorCode";

/**
 * Thrown when the MySQL data source is used before it connected.
 */
export class MySqlConnectionError extends OrmError {
  constructor() {
    super(OrmErrorCode.NOT_CONNECTED, "Database connection is not established.");
    this.name = "MySqlConnectionError";
  }
}
