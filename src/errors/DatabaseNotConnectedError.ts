import { OrmError } from "./OrmError";
import { OrmErrorCode } from "./OrmErrorCode";

/**
 * Thrown when an operation is attempted without an active database connection.
 */
export class DatabaseNotConnectedError extends OrmError {
  constructor(connectionName = "default") {
    const named = connectionName !== "default";
    super(
      OrmErrorCode.NOT_CONNECTED,
      named ? `Connection '${connectionName}' was not found.` : `Database is not connected.`,
      `Call entityManager.register(options${named ? `, "${connectionName}"` : ""}) or entityManager.connect(options${named ? `, "${connectionName}"` : ""}) before executing queries.`,
    );
    this.name = "DatabaseNotConnectedError";
  }
}
