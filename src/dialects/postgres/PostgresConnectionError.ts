import { OrmError } from "../../errors/OrmError";
import { OrmErrorCode } from "../../errors/OrmErrorCode";

/**
 * Thrown when the PostgreSQL data source is used before it connected.
 */
export class PostgresConnectionError extends OrmError {
  constructor() {
    super(OrmErrorCode.NOT_CONNECTED, "PostgreSQL database connection is not established.");
    this.name = "PostgresConnectionError";
  }
}
