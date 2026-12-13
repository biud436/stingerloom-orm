import { OrmError } from "../../errors/OrmError";
import { OrmErrorCode } from "../../errors/OrmErrorCode";

/**
 * Thrown when a MySQL transaction call (isolation level, start, commit, rollback) receives no connection.
 */
export class ConnectionNotFound extends OrmError {
  constructor() {
    super(OrmErrorCode.NOT_CONNECTED, "Connection does not exist.");
    this.name = "ConnectionNotFound";
  }
}
