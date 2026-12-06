/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * The `timezone` connection option.
 *
 * It accepts "Z" / "UTC", an offset from -14:00 to +14:00 and, on
 * PostgreSQL, an IANA zone name. PostgreSQL runs `SET TIME ZONE` on every
 * new client, sending an offset as an INTERVAL so its sign is read the ISO
 * 8601 way. MySQL / MariaDB pass the offset to mysql2 and run `SET
 * time_zone` on every new connection; a checkout waits for that statement
 * and fails with its error. SQLite ignores the option with one warning.
 */
import "reflect-metadata";
import {
  parseConnectionTimezone,
  postgresTimezoneStatement,
  mySqlTimezoneSettings,
  requireConnectionTimezone,
} from "../../src/dialects/connectionTimezone";
import { validateDatabaseClientOptions } from "../../src/core/DatabaseClientOptions";
import { OrmError } from "../../src/errors/OrmError";
import { OrmErrorCode } from "../../src/errors/OrmErrorCode";
import { Logger } from "../../src/utils/Logger";

const mockPgConfigs: any[] = [];
jest.mock("pg", () => ({
  Pool: jest.fn().mockImplementation((config: any) => {
    mockPgConfigs.push(config);
    return {
      on: jest.fn(),
      query: jest.fn(),
      end: jest.fn(),
      connect: jest.fn().mockResolvedValue({ release: jest.fn() }),
    };
  }),
}));

/** What the fake mysql2 pool does with each new connection's queries. */
let mockMySqlQueryError: Error | null = null;
const mockMySqlPoolConfigs: any[] = [];
const mockMySqlConnections: any[] = [];
jest.mock("mysql2", () => {
  const { EventEmitter: Emitter } = require("events");
  return {
    createPool: jest.fn().mockImplementation((config: any) => {
      mockMySqlPoolConfigs.push(config);
      const pool = new Emitter();
      pool.getConnection = jest.fn((cb: any) => {
        const connection = new Emitter();
        connection.query = jest.fn((_sql: string, done: any) => done(mockMySqlQueryError));
        connection.release = jest.fn();
        connection.destroy = jest.fn();
        mockMySqlConnections.push(connection);
        pool.emit("connection", connection);
        cb(null, connection);
      });
      pool.end = jest.fn((cb: any) => cb?.());
      return pool;
    }),
  };
});

const server = {
  host: "localhost",
  username: "u",
  password: "p",
  database: "app",
  entities: [],
};

function thrown(fn: () => unknown): any {
  try {
    fn();
  } catch (err) {
    return err;
  }
  throw new Error("expected a throw");
}

describe("the timezone connection option", () => {
  describe("accepted forms", () => {
    it.each([
      ["Z", { kind: "utc" }],
      ["UTC", { kind: "utc" }],
      ["utc", { kind: "utc" }],
      ["+00:00", { kind: "utc" }],
      ["-00:00", { kind: "utc" }],
      ["+09:00", { kind: "offset", offset: "+09:00" }],
      ["-05:30", { kind: "offset", offset: "-05:30" }],
      ["+14:00", { kind: "offset", offset: "+14:00" }],
      ["Asia/Seoul", { kind: "named", name: "Asia/Seoul" }],
      ["America/New_York", { kind: "named", name: "America/New_York" }],
      ["Etc/GMT+9", { kind: "named", name: "Etc/GMT+9" }],
    ])("reads %s", (value, expected) => {
      expect(parseConnectionTimezone(value)).toEqual(expected);
    });

    it.each(["local", "+9", "+0900", "+15:00", "+14:30", "+09:60", "Mars/Olympus", "", "SYSTEM", "'; DROP"])(
      "rejects %j",
      (value) => {
        expect(parseConnectionTimezone(value)).toBeNull();
        const err = thrown(() => requireConnectionTimezone(value));
        expect(err).toBeInstanceOf(OrmError);
        expect(err.code).toBe(OrmErrorCode.INVALID_CONFIG);
      },
    );
  });

  describe("statements", () => {
    it("sends PostgreSQL an offset as an INTERVAL and a zone name as a string", () => {
      expect(postgresTimezoneStatement({ kind: "utc" })).toBe("SET TIME ZONE 'UTC'");
      expect(postgresTimezoneStatement({ kind: "offset", offset: "+09:00" })).toBe(
        "SET TIME ZONE INTERVAL '+09:00' HOUR TO MINUTE",
      );
      expect(postgresTimezoneStatement({ kind: "named", name: "Asia/Seoul" })).toBe(
        "SET TIME ZONE 'Asia/Seoul'",
      );
    });

    it("gives MySQL the same offset for mysql2 and for the session", () => {
      expect(mySqlTimezoneSettings({ kind: "utc" })).toEqual({
        driverTimezone: "Z",
        statement: "SET time_zone = '+00:00'",
      });
      expect(mySqlTimezoneSettings({ kind: "offset", offset: "-05:30" })).toEqual({
        driverTimezone: "-05:30",
        statement: "SET time_zone = '-05:30'",
      });
      const err = thrown(() => mySqlTimezoneSettings({ kind: "named", name: "Asia/Seoul" }));
      expect(err.code).toBe(OrmErrorCode.INVALID_CONFIG);
    });
  });

  describe("option validation", () => {
    const logged: string[] = [];
    beforeEach(() => {
      logged.length = 0;
      Logger.setOutput((line) => logged.push(line));
    });
    afterEach(() => Logger.reset());

    it("accepts the option without an unknown-option warning", () => {
      validateDatabaseClientOptions({ ...server, type: "postgres", port: 5432, timezone: "Asia/Seoul" } as any);
      validateDatabaseClientOptions({ ...server, type: "mysql", port: 3306, timezone: "+09:00" } as any);
      expect(logged.filter((line) => line.includes("Unknown option"))).toEqual([]);
    });

    it("rejects a value it cannot read", () => {
      const err = thrown(() =>
        validateDatabaseClientOptions({ ...server, type: "postgres", port: 5432, timezone: "local" } as any),
      );
      expect(err.code).toBe(OrmErrorCode.INVALID_CONFIG);
      expect(err.message).toContain(
        `'timezone' must be "Z", "UTC", an offset such as "+09:00" or a zone name such as "Asia/Seoul", got "local".`,
      );
    });

    it.each(["mysql", "mariadb"])("rejects a zone name for %s", (type) => {
      const err = thrown(() =>
        validateDatabaseClientOptions({ ...server, type, port: 3306, timezone: "Asia/Seoul" } as any),
      );
      expect(err.code).toBe(OrmErrorCode.INVALID_CONFIG);
      expect(err.message).toContain(
        `'timezone' must be "Z", "UTC" or an offset such as "+09:00" for ${type}, got the zone name "Asia/Seoul"`,
      );
    });

    it("warns when datesStrings is combined with timezone on MySQL", () => {
      validateDatabaseClientOptions({
        ...server,
        type: "mysql",
        port: 3306,
        timezone: "Z",
        datesStrings: true,
      } as any);
      expect(logged.some((line) => line.includes("'datesStrings' with 'timezone'"))).toBe(true);
    });
  });

  describe("PostgreSQL connector", () => {
    beforeEach(() => {
      mockPgConfigs.length = 0;
    });

    async function prepareClient(timezone?: string): Promise<jest.Mock> {
      const { PostgresConnector } = require("../../src/dialects/postgres/PostgresConnector");
      await new PostgresConnector().connect({
        ...server,
        type: "postgres",
        port: 5432,
        versionOverride: "16.0",
        ...(timezone ? { timezone } : {}),
      });
      const query = jest.fn().mockResolvedValue({ rows: [] });
      await mockPgConfigs[mockPgConfigs.length - 1].onConnect({ query });
      return query;
    }

    it("sets the time zone with search_path in one statement", async () => {
      const query = await prepareClient("+09:00");
      expect(query).toHaveBeenCalledTimes(1);
      expect(query).toHaveBeenCalledWith(
        `SET search_path TO "public"; SET TIME ZONE INTERVAL '+09:00' HOUR TO MINUTE`,
      );
    });

    it("leaves the session zone alone without the option", async () => {
      const query = await prepareClient();
      expect(query).toHaveBeenCalledWith('SET search_path TO "public"');
    });
  });

  describe("MySQL connector", () => {
    beforeEach(() => {
      mockMySqlQueryError = null;
      mockMySqlPoolConfigs.length = 0;
      mockMySqlConnections.length = 0;
    });

    async function connect(timezone?: string): Promise<void> {
      const { MySqlConnector } = require("../../src/dialects/mysql/MySqlConnector");
      await new MySqlConnector().connect({
        ...server,
        type: "mysql",
        port: 3306,
        versionOverride: "8.4.3",
        ...(timezone ? { timezone } : {}),
      });
    }

    it("passes the offset to mysql2 and sets the session time_zone on a new connection", async () => {
      await connect("UTC");
      expect(mockMySqlPoolConfigs[0].timezone).toBe("Z");
      expect(mockMySqlConnections[0].query).toHaveBeenCalledWith(
        "SET time_zone = '+00:00'",
        expect.any(Function),
      );
    });

    it("leaves mysql2 and the session alone without the option", async () => {
      await connect();
      expect(mockMySqlPoolConfigs[0]).not.toHaveProperty("timezone");
      expect(mockMySqlConnections[0].query).not.toHaveBeenCalled();
    });

    it("fails connect() with the statement's error and destroys the connection", async () => {
      mockMySqlQueryError = new Error("Unknown or incorrect time zone: '+14:00'");
      const logged: string[] = [];
      Logger.setOutput((line) => logged.push(line));
      try {
        const err = await connect("+14:00").then(
          () => null,
          (e) => e,
        );
        expect(err).toBeInstanceOf(OrmError);
        expect(err.code).toBe(OrmErrorCode.CONNECTION_FAILED);
        expect(err.message).toContain("Unknown or incorrect time zone");
        expect(mockMySqlConnections[0].destroy).toHaveBeenCalled();
        expect(mockMySqlConnections[0].release).not.toHaveBeenCalled();
      } finally {
        Logger.reset();
      }
    });
  });

  describe("SQLite connector", () => {
    it("warns once per process that the option has no effect", async () => {
      const logged: string[] = [];
      let SqliteConnector: any;
      let IsolatedLogger: typeof Logger;
      jest.isolateModules(() => {
        ({ SqliteConnector } = require("../../src/dialects/sqlite/SqliteConnector"));
        ({ Logger: IsolatedLogger } = require("../../src/utils/Logger"));
      });
      IsolatedLogger!.setOutput((line) => logged.push(line));
      try {
        for (let i = 0; i < 2; i++) {
          const connector = new SqliteConnector();
          await connector.connect({ type: "sqlite", database: ":memory:", entities: [], timezone: "Z" });
          await connector.close();
        }
        const warnings = logged.filter((line) => line.includes("'timezone' has no effect on SQLite"));
        expect(warnings).toHaveLength(1);
      } finally {
        IsolatedLogger!.reset();
      }
    });
  });
});
