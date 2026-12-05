/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * A connection with `type: "mysql"` whose server reports a MariaDB version
 * logs one warning: the ORM keeps MySQL's feature set for it (uuid as
 * CHAR(36), no INSERT ... RETURNING) and does not switch on its own,
 * because synchronize would then change existing uuid columns. The warning
 * is logged once per server version, not per connection.
 */
import "reflect-metadata";

jest.mock("mysql2", () => {
  const { EventEmitter: Emitter } = require("events");
  return {
    createPool: jest.fn().mockImplementation(() => {
      const pool = new Emitter();
      pool.getConnection = jest.fn((cb: any) => cb(null, { release: jest.fn() }));
      pool.end = jest.fn((cb: any) => cb?.());
      return pool;
    }),
  };
});

const base = {
  host: "localhost",
  port: 3306,
  username: "u",
  password: "p",
  database: "app",
  entities: [],
};

describe("a MariaDB server declared as type: \"mysql\"", () => {
  const logged: string[] = [];
  let MySqlConnector: typeof import("../../src/dialects/mysql/MySqlConnector").MySqlConnector;
  let Logger: typeof import("../../src/utils/Logger").Logger;

  beforeEach(() => {
    logged.length = 0;
    // Fresh modules per test: the warning is remembered per process. The
    // Logger comes from the same registry as the connector's.
    jest.isolateModules(() => {
      ({ MySqlConnector } = require("../../src/dialects/mysql/MySqlConnector"));
      ({ Logger } = require("../../src/utils/Logger"));
    });
    Logger.setOutput((line) => logged.push(line));
  });

  afterEach(() => {
    Logger.reset();
  });

  const warnings = () => logged.filter((line) => line.includes("declares type: \"mysql\""));

  it("warns that MySQL's feature set is in use and how to switch", async () => {
    await new MySqlConnector().connect({ ...base, type: "mysql", versionOverride: "11.8.2-MariaDB" } as any);

    expect(warnings()).toHaveLength(1);
    expect(warnings()[0]).toContain("WARN");
    expect(warnings()[0]).toContain("The server is MariaDB (11.8.2-MariaDB)");
    expect(warnings()[0]).toContain("uuid columns are CHAR(36) and insertManyAndReturn() is unsupported");
    expect(warnings()[0]).toContain('Set type: "mariadb"');
  });

  it("warns once for every connection to the same server version", async () => {
    await new MySqlConnector().connect({ ...base, type: "mysql", versionOverride: "11.8.2-MariaDB" } as any);
    await new MySqlConnector().connect({ ...base, type: "mysql", versionOverride: "11.8.2-MariaDB" } as any);
    await new MySqlConnector().connect({ ...base, type: "mysql", versionOverride: "10.11.6-MariaDB" } as any);

    expect(warnings()).toHaveLength(2);
  });

  it.each([
    ["type: \"mariadb\"", "mariadb", "11.8.2-MariaDB"],
    ["a MySQL server", "mysql", "8.4.3"],
  ])("does not warn for %s", async (_label, type, versionOverride) => {
    await new MySqlConnector().connect({ ...base, type, versionOverride } as any);

    expect(warnings()).toHaveLength(0);
  });
});
