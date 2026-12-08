/**
 * Runs the SQLite suites on another SQLite module.
 *
 * With STINGERLOOM_TEST_SQLITE_MODULE=node:sqlite, every SQLite connection a
 * test opens without its own `sqliteModule` uses that module instead of
 * better-sqlite3. Patching the connector covers every way a test connects
 * (helpers, `register()`, NestJS, DatabaseClient).
 */
const sqliteModule = process.env.STINGERLOOM_TEST_SQLITE_MODULE;

if (sqliteModule) {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { SqliteConnector } = require("../../src/dialects/sqlite/SqliteConnector");
  const connect = SqliteConnector.prototype.connect;
  SqliteConnector.prototype.connect = function (options: any) {
    const withModule =
      options?.type === "sqlite" && options.sqliteModule === undefined
        ? { ...options, sqliteModule }
        : options;
    return connect.call(this, withModule);
  };
}

export {};
