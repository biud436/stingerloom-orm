import { OrmError } from "../../errors/OrmError";
import { OrmErrorCode } from "../../errors/OrmErrorCode";

/**
 * Thrown when the MySQL connector has no pool: it was never connected, or it was closed.
 */
export class PoolNotFound extends OrmError {
  constructor() {
    super(OrmErrorCode.NOT_CONNECTED, "Pool does not exist.");
    this.name = "PoolNotFound";
  }
}
