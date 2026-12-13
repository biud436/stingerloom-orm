import { OrmError } from "../../errors/OrmError";
import { OrmErrorCode } from "../../errors/OrmErrorCode";

/**
 * Thrown when the PostgreSQL connector has no pool: it was never connected, or it was closed.
 */
export class PoolNotFound extends OrmError {
  constructor() {
    super(OrmErrorCode.NOT_CONNECTED, "PostgreSQL pool does not exist.");
    this.name = "PoolNotFound";
  }
}
