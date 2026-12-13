import { OrmError } from "../../errors/OrmError";
import { OrmErrorCode } from "../../errors/OrmErrorCode";

/**
 * Thrown when the SQLite connector has no open database: it was never connected, or it was closed.
 */
export class ConnectionNotFound extends OrmError {
  constructor() {
    super(OrmErrorCode.NOT_CONNECTED, "SQLite connection does not exist.");
    this.name = "ConnectionNotFound";
  }
}
