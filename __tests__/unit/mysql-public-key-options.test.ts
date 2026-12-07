/**
 * allowPublicKeyRetrieval / serverPublicKey reach mysql2's pool options.
 *
 * mysql2 3.26 refuses to fetch the server's RSA public key over a
 * connection without TLS unless allowPublicKeyRetrieval is set, so a MySQL 8
 * caching_sha2_password login that needs the full password exchange fails.
 * Releases before 3.26 warn about both keys, so the connector passes them
 * only when the caller set them.
 */
import "reflect-metadata";
import { validateDatabaseClientOptions } from "../../src/core/DatabaseClientOptions";
import { connectReplicationNode } from "../../src/dialects/connectReplicationNode";
import { OrmErrorCode } from "../../src/errors/OrmErrorCode";
import { Logger } from "../../src/utils/Logger";

const mockMySqlPoolConfigs: any[] = [];
jest.mock("mysql2", () => {
  const { EventEmitter: Emitter } = require("events");
  return {
    createPool: jest.fn().mockImplementation((config: any) => {
      mockMySqlPoolConfigs.push(config);
      const pool = new Emitter();
      pool.getConnection = jest.fn((cb: any) => {
        const connection = new Emitter();
        connection.query = jest.fn((_sql: string, done: any) => done(null));
        connection.release = jest.fn();
        connection.destroy = jest.fn();
        pool.emit("connection", connection);
        cb(null, connection);
      });
      pool.end = jest.fn((cb: any) => cb?.());
      return pool;
    }),
  };
});

const PEM = "-----BEGIN PUBLIC KEY-----\nMIIBIjANBgkq\n-----END PUBLIC KEY-----\n";

const server = {
  type: "mysql" as const,
  host: "localhost",
  port: 3306,
  username: "u",
  password: "p",
  database: "app",
  entities: [],
  versionOverride: "8.4.3",
};

function thrown(fn: () => unknown): any {
  try {
    fn();
  } catch (err) {
    return err;
  }
  throw new Error("expected a throw");
}

describe("MySQL RSA public key options", () => {
  describe("option validation", () => {
    const logged: string[] = [];
    beforeEach(() => {
      logged.length = 0;
      Logger.setOutput((line) => logged.push(line));
    });
    afterEach(() => Logger.reset());

    it.each(["mysql", "mariadb"])("accepts both options on %s without an unknown-option warning", (type) => {
      validateDatabaseClientOptions({ ...server, type, allowPublicKeyRetrieval: true, serverPublicKey: PEM } as any);
      validateDatabaseClientOptions({
        ...server,
        type,
        allowPublicKeyRetrieval: false,
        serverPublicKey: Buffer.from(PEM),
      } as any);
      expect(logged.filter((line) => line.includes("Unknown option"))).toEqual([]);
    });

    it("rejects a value that is not a boolean or a PEM key", () => {
      const err = thrown(() =>
        validateDatabaseClientOptions({ ...server, allowPublicKeyRetrieval: "yes", serverPublicKey: "" } as any),
      );
      expect(err.code).toBe(OrmErrorCode.INVALID_CONFIG);
      expect(err.message).toContain(`'allowPublicKeyRetrieval' must be a boolean`);
      expect(err.message).toContain(`'serverPublicKey' must be a PEM string or a Buffer, got "".`);
    });

    it("checks serverPublicKey on a replication node", () => {
      const node = { host: "replica", port: 3306, username: "u", password: "p", database: "app" };
      validateDatabaseClientOptions({
        ...server,
        replication: { master: node, slaves: [{ ...node, serverPublicKey: PEM }] },
      } as any);

      const err = thrown(() =>
        validateDatabaseClientOptions({
          ...server,
          replication: { master: node, slaves: [{ ...node, serverPublicKey: 42 }] },
        } as any),
      );
      expect(err.code).toBe(OrmErrorCode.INVALID_CONFIG);
      expect(err.message).toContain(`'replication.slaves[0].serverPublicKey' must be a PEM string or a Buffer, got 42.`);
    });

    it("leaves both options unchecked on SQLite, like the other server-only keys", () => {
      validateDatabaseClientOptions({
        type: "sqlite",
        database: ":memory:",
        entities: [],
        allowPublicKeyRetrieval: "yes",
        serverPublicKey: 42,
      } as any);
      expect(logged.filter((line) => line.includes("Unknown option"))).toEqual([]);
    });
  });

  describe("MySQL connector", () => {
    beforeEach(() => {
      mockMySqlPoolConfigs.length = 0;
    });

    async function connect(extra: Record<string, unknown>): Promise<any> {
      const { MySqlConnector } = require("../../src/dialects/mysql/MySqlConnector");
      const connector = new MySqlConnector();
      await connector.connect({ ...server, ...extra });
      await connector.close();
      return mockMySqlPoolConfigs[mockMySqlPoolConfigs.length - 1];
    }

    it("passes both options to mysql2", async () => {
      const config = await connect({ allowPublicKeyRetrieval: true, serverPublicKey: PEM });
      expect(config.allowPublicKeyRetrieval).toBe(true);
      expect(config.serverPublicKey).toBe(PEM);
    });

    it("passes allowPublicKeyRetrieval: false as given", async () => {
      const config = await connect({ allowPublicKeyRetrieval: false });
      expect(config.allowPublicKeyRetrieval).toBe(false);
      expect(config).not.toHaveProperty("serverPublicKey");
    });

    it("leaves both keys out when unset, so mysql2 before 3.26 has nothing to warn about", async () => {
      const config = await connect({});
      expect(config).not.toHaveProperty("allowPublicKeyRetrieval");
      expect(config).not.toHaveProperty("serverPublicKey");
    });
  });

  describe("replication nodes", () => {
    beforeEach(() => {
      mockMySqlPoolConfigs.length = 0;
    });

    const node = { host: "replica-1", port: 3306, username: "ru", password: "rp", database: "app" };

    it("inherit both options from the connection", async () => {
      const connector = await connectReplicationNode(
        "mysql",
        { ...server, allowPublicKeyRetrieval: true, serverPublicKey: PEM },
        node,
      );
      await connector.close();
      expect(mockMySqlPoolConfigs[0]).toMatchObject({
        host: "replica-1",
        allowPublicKeyRetrieval: true,
        serverPublicKey: PEM,
      });
    });

    it("use the node's own serverPublicKey over the connection's", async () => {
      const replicaKey = "-----BEGIN PUBLIC KEY-----\nREPLICA\n-----END PUBLIC KEY-----\n";
      const connector = await connectReplicationNode(
        "mysql",
        { ...server, serverPublicKey: PEM },
        { ...node, serverPublicKey: replicaKey },
      );
      await connector.close();
      expect(mockMySqlPoolConfigs[0].serverPublicKey).toBe(replicaKey);
    });
  });
});
