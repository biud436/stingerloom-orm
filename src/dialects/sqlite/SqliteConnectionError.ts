import { OrmError } from "../../errors/OrmError";
import { OrmErrorCode } from "../../errors/OrmErrorCode";

/**
 * Thrown when the SQLite data source is used before it connected.
 */
export class SqliteConnectionError extends OrmError {
  constructor() {
    super(OrmErrorCode.NOT_CONNECTED, "SQLite database connection is not established.");
    this.name = "SqliteConnectionError";
  }
}
