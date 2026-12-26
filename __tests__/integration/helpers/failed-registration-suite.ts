/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * What a registration leaves open when it fails after connecting.
 *
 * `register()` opened a connection, then validated the relations, synchronized
 * the schema and installed the plugins. When one of those failed, the
 * connection stayed open and registered, with no manager to close it: a MySQL
 * pool kept the process alive, and under `tenantStrategy: "database"` every
 * request of a tenant whose database could not be set up opened one more.
 *
 * Shared by the server suite and the SQLite suite.
 */
import "reflect-metadata";
import { Column } from "../../../src/decorators/Column";
import { Entity } from "../../../src/decorators/Entity";
import { SnakeNamingStrategy } from "../../../src/core/generators/SnakeNamingStrategy";
import { ManyToOne } from "../../../src/decorators/ManyToOne";
import { PrimaryGeneratedColumn } from "../../../src/decorators/PrimaryGeneratedColumn";
import { DatabaseClient } from "../../../src/DatabaseClient";
import type { DatabaseClientOptions } from "../../../src/core/DatabaseClientOptions";
import { EntityManager } from "../../../src/core/EntityManager";
import type { IConnector } from "../../../src/core/IConnector";
import { MultiTenantEntityManager } from "../../../src/core/MultiTenantEntityManager";
import { MetadataContext } from "../../../src/metadata/MetadataContext";

const NAME = "failed_registration";

export function defineFailedRegistrationSuite(
  label: string,
  baseOptions: () => Partial<DatabaseClientOptions>,
  unreachable: () => Partial<DatabaseClientOptions>,
): void {
  describe(`[Integration] a failed registration on ${label}`, () => {
    @Entity({ name: "frg_note" })
    class Note {
      @PrimaryGeneratedColumn() id!: number;
      @Column() text!: string;
    }

    @Entity({ name: "frg_named" })
    class Named {
      @PrimaryGeneratedColumn() id!: number;
      @Column() firstName!: string;
    }

    class NotAnEntity {
      id!: number;
    }

    @Entity({ name: "frg_broken" })
    class Broken {
      @PrimaryGeneratedColumn() id!: number;
      @ManyToOne(() => NotAnEntity as any, undefined as any, { joinColumn: "target_id" } as any)
      target!: any;
    }

    const client = DatabaseClient.getInstance();
    let opened: IConnector[];
    let before: string[];
    let closing: { propagateShutdown(options: { closeConnections: boolean }): Promise<boolean> }[];

    const options = (extra: Partial<DatabaseClientOptions> = {}) =>
      ({ ...baseOptions(), entities: [Note], synchronize: false, logging: false, ...extra }) as DatabaseClientOptions;

    /** A plugin that fails when it is installed, which is after connecting. */
    const failing = (message = "no install") =>
      ({
        name: "failing",
        install: () => {
          throw new Error(message);
        },
      }) as any;

    /** Records what a plugin installed before a failing one does. */
    const recording = (events: string[]) =>
      ({
        name: "recording",
        install: () => {
          events.push("install");
        },
        shutdown: () => {
          events.push("shutdown");
        },
      }) as any;

    const added = () => client.getRegisteredNames().filter((name) => !before.includes(name));

    const expectClosed = async (connectors: IConnector[]) => {
      for (const connector of connectors) {
        await expect(connector.query("SELECT 1")).rejects.toMatchObject({ code: "ORM_NOT_CONNECTED" });
      }
    };

    beforeEach(() => {
      before = client.getRegisteredNames();
      opened = [];
      closing = [];
      const connect = client.connect.bind(client);
      jest.spyOn(client, "connect").mockImplementation(async (...args) => {
        const connector = await connect(...args);
        opened.push(connector);
        return connector;
      });
    });

    afterEach(async () => {
      jest.restoreAllMocks();
      for (const manager of closing) await manager.propagateShutdown({ closeConnections: true });
      for (const name of added()) await client.close(name);
    });

    afterAll(async () => {
      const em = new EntityManager();
      await em.register(options(), NAME);
      await em.query("DROP TABLE IF EXISTS frg_note");
      await em.propagateShutdown({ closeConnections: true });
    });

    describe("EntityManager", () => {
      it("closes the connection when a relation is refused", async () => {
        await expect(
          new EntityManager().register(options({ entities: [Note, Broken] }), NAME),
        ).rejects.toThrow("Invalid relation mapping");

        expect(added()).toEqual([]);
        expect(opened).toHaveLength(1);
        await expectClosed(opened);
      });

      it("closes the connection when the schema synchronization stops", async () => {
        @Entity({ name: "frg_bad_default" })
        class BadDefault {
          @PrimaryGeneratedColumn() id!: number;
          @Column({ type: "int", default: "(SELECT 1 FROM frg_no_such_table)" }) n!: number;
        }

        await expect(
          new EntityManager().register(
            options({ entities: [BadDefault], synchronize: { mode: true, continueOnError: false } }),
            NAME,
          ),
        ).rejects.toMatchObject({ code: "ORM_SCHEMA_SYNC_FAILED" });

        expect(added()).toEqual([]);
        await expectClosed(opened);
      });

      it("closes the connection when a plugin fails, and reports the plugin's error", async () => {
        await expect(
          new EntityManager().register(options({ plugins: [failing("plugin says no")] }), NAME),
        ).rejects.toThrow("plugin says no");

        expect(added()).toEqual([]);
        await expectClosed(opened);
      });

      it("lets the same manager register again, with its listeners", async () => {
        const em = new EntityManager();
        closing.push(em);
        const loaded: unknown[] = [];
        em.on("afterInsert", (event) => {
          loaded.push(event);
        });
        await expect(em.register(options({ plugins: [failing()] }), NAME)).rejects.toThrow("no install");

        await em.register(options({ synchronize: true }), NAME);
        const saved = await em.save(Note, { text: "second try" });
        await em.delete(Note, { id: saved.id });

        expect(loaded).toHaveLength(1);
        expect(added()).toEqual([NAME]);
      });

      it("leaves the connection of another manager open", async () => {
        const other = new EntityManager();
        closing.push(other);
        await other.register(options(), `${NAME}_other`);

        await expect(
          new EntityManager().register(options({ plugins: [failing()] }), NAME),
        ).rejects.toThrow("no install");

        expect(added()).toEqual([`${NAME}_other`]);
        await other.query("SELECT 1");
      });

      it("leaves a connection that replaced its own open", async () => {
        const later = new EntityManager();
        closing.push(later);
        const em = new EntityManager();
        jest.spyOn((em as any).schemaRegistrar, "registerEntities").mockImplementation(async () => {
          await later.register(options(), NAME);
          throw new Error("failed late");
        });

        await expect(em.register(options(), NAME)).rejects.toThrow("failed late");

        expect(added()).toEqual([NAME]);
        await later.query("SELECT 1");
      });

      it("closes its own connection when two managers register under one name at once", async () => {
        const good = new EntityManager();
        closing.push(good);

        const [failed, registered] = await Promise.allSettled([
          new EntityManager().register(options({ plugins: [failing()] }), NAME),
          good.register(options(), NAME),
        ]);

        expect([failed.status, registered.status]).toEqual(["rejected", "fulfilled"]);
        expect(added()).toEqual([NAME]);
        await good.query("SELECT 1");
        expect(opened).toHaveLength(2);
        await expectClosed(opened.filter((connector) => connector !== client.getConnection(NAME)));
      });

      it("lets another manager name the entities differently afterwards", async () => {
        const snake = { namingStrategy: new SnakeNamingStrategy() };
        await expect(
          new EntityManager().register(options({ ...snake, entities: [Named], plugins: [failing()] }), NAME),
        ).rejects.toThrow("no install");

        const em = new EntityManager();
        closing.push(em);
        await em.register(options({ entities: [Named] }), NAME);
      });

      it("takes the tenant column back out of the entities", async () => {
        @Entity({ name: "frg_scoped" })
        class Scoped {
          @PrimaryGeneratedColumn() id!: number;
          @Column() text!: string;
        }
        await expect(
          new EntityManager().register(
            options({ entities: [Scoped], tenantStrategy: "tenant_column", plugins: [failing()] }),
            NAME,
          ),
        ).rejects.toThrow("no install");

        const em = new EntityManager();
        closing.push(em);
        await em.register(options({ entities: [Scoped], synchronize: true }), NAME);
        await em.save(Scoped, { text: "no tenant" });
        const [row] = (await em.query("SELECT * FROM frg_scoped")) as Record<string, unknown>[];
        await em.query("DROP TABLE frg_scoped");

        expect(Object.keys(row).sort()).toEqual(["id", "text"]);
      });

      it("keeps the connection under a name when the next one has no driver", async () => {
        const em = new EntityManager();
        closing.push(em);
        await em.register(options(), NAME);

        await expect(client.connect({ type: "oracle" } as any, NAME)).rejects.toMatchObject({
          code: "ORM_UNSUPPORTED_DATABASE",
        });

        expect(client.getType(NAME)).toBe(baseOptions().type);
        await em.query("SELECT 1");
      });

      it("forgets a connection that could not be opened", async () => {
        const em = new EntityManager();

        await expect(em.register(options(unreachable()), NAME)).rejects.toMatchObject({
          code: "ORM_CONNECTION_FAILED",
        });

        expect(added()).toEqual([]);
        await expect(em.find(Note)).rejects.toMatchObject({ code: "ORM_NOT_CONNECTED" });
      });
    });

    describe("a database per tenant", () => {
      const tenantManager = (extra: Partial<DatabaseClientOptions>) =>
        options({ tenantStrategy: "database", ...extra } as any);

      it("does not keep a connection for each failed request of a tenant", async () => {
        const mtem = new MultiTenantEntityManager();
        closing.push(mtem);
        const events: string[] = [];
        let plugins = [recording(events), failing("tenant is not ready")];
        await mtem.register(
          tenantManager({ tenantDatabaseResolver: () => options({ plugins, synchronize: true }) }),
          NAME,
        );
        const request = () => MetadataContext.run("acme", () => mtem.count(Note));

        for (let i = 0; i < 3; i++) await expect(request()).rejects.toThrow("tenant is not ready");

        expect(added()).toEqual([`${NAME}__admin`]);
        expect(opened).toHaveLength(4);
        await expectClosed(opened.slice(1));
        expect(events).toEqual(["install", "shutdown", "install", "shutdown", "install", "shutdown"]);

        plugins = [];
        await expect(request()).resolves.toEqual(expect.any(Number));
      });

      it("keeps the default connection when a tenant's options are refused", async () => {
        const mtem = new MultiTenantEntityManager();
        closing.push(mtem);
        const plain = new EntityManager();
        closing.push(plain);
        await plain.register(options());
        await mtem.register(
          tenantManager({ tenantDatabaseResolver: () => options({ connectionLimit: -1 }) }),
          NAME,
        );

        await expect(
          Promise.resolve(MetadataContext.run("acme", () => mtem.count(Note))),
        ).rejects.toMatchObject({ code: "ORM_INVALID_CONFIG" });

        await plain.query("SELECT 1");
        await mtem.getDefaultEntityManager().query("SELECT 1");
      });

      it("closes every connection when a tenant in eagerProvisionTenants fails", async () => {
        const mtem = new MultiTenantEntityManager();
        closing.push(mtem);
        const register = (plugins: any[]) =>
          mtem.register(
            tenantManager({
              eagerProvisionTenants: ["ready", "broken", "slow"],
              tenantDatabaseResolver: async (tenant: string) => {
                if (tenant === "slow") await new Promise((resolve) => setTimeout(resolve, 100));
                return options(tenant === "broken" ? { plugins } : {});
              },
            }),
            NAME,
          );

        await expect(register([failing("broken tenant")])).rejects.toThrow("broken tenant");
        // The slow tenant gets its options after that, and does not connect.
        await new Promise((resolve) => setTimeout(resolve, 200));

        expect(added()).toEqual([]);
        expect(opened).toHaveLength(3);
        await expectClosed(opened);

        await register([]);
        expect(added()).toHaveLength(4);
      });

      it("reports a failed tenant while another one never answers", async () => {
        const mtem = new MultiTenantEntityManager();

        await expect(
          mtem.register(
            tenantManager({
              eagerProvisionTenants: ["silent", "broken"],
              tenantDatabaseResolver: (tenant: string) =>
                tenant === "silent"
                  ? new Promise<never>(() => undefined)
                  : options({ plugins: [failing("broken tenant")] }),
            }),
            NAME,
          ),
        ).rejects.toThrow("broken tenant");

        expect(added()).toEqual([]);
      });

      it("shuts down a tenant's manager but not a connection the caller registered", async () => {
        const own = `${NAME}_own`;
        const snake = { namingStrategy: new SnakeNamingStrategy(), entities: [Named] };
        await client.connect(options(snake), own);
        const mtem = new MultiTenantEntityManager();

        await expect(
          mtem.register(
            tenantManager({
              ...snake,
              tenantDatabaseMap: { ready: own },
              eagerProvisionTenants: ["ready", "broken"],
              tenantDatabaseResolver: async () => {
                await new Promise((resolve) => setTimeout(resolve, 50));
                return options({ ...snake, plugins: [failing("broken tenant")] });
              },
            }),
            NAME,
          ),
        ).rejects.toThrow("broken tenant");

        expect(added()).toEqual([own]);
        await client.getConnection(own).query("SELECT 1");
        // A manager that is not shut down keeps its names for the entities.
        const em = new EntityManager();
        closing.push(em);
        await em.register(options({ entities: [Named] }), NAME);
      });

      it("keeps the listeners of an idle tenant on a connection the caller registered", async () => {
        const own = `${NAME}_own`;
        const owner = new EntityManager();
        closing.push(owner);
        await owner.register(options({ synchronize: true }), own);
        const mtem = new MultiTenantEntityManager();
        closing.push(mtem);
        const inserted: unknown[] = [];
        mtem.on("afterInsert", (event) => {
          inserted.push(event);
        });
        await mtem.register(
          tenantManager({ tenantDatabaseMap: { ready: own }, tenantConnectionTtlMs: 20 }),
          NAME,
        );
        const em = await MetadataContext.run("ready", () => mtem.pickEm());

        await new Promise((resolve) => setTimeout(resolve, 120));
        expect(mtem.getRouter().getResolvedTenants()).toEqual([]);
        const saved = await em.save(Note, { text: "long import" });
        await em.delete(Note, { id: saved.id });

        expect(inserted).toHaveLength(1);
      });

      it("closes the connection of a tenant that is still opening at shutdown", async () => {
        const mtem = new MultiTenantEntityManager();
        await mtem.register(
          tenantManager({
            tenantDatabaseResolver: async () => {
              await new Promise((resolve) => setTimeout(resolve, 100));
              return options({ plugins: [{ name: "slow", install: () => opening() } as any] });
            },
          }),
          NAME,
        );
        let opening: () => void = () => undefined;
        const connected = new Promise<void>((resolve) => (opening = resolve));
        // Shut down between connecting and the tenant's first statement.
        const shutdown = connected.then(() => mtem.propagateShutdown({ closeConnections: true }));
        const request = Promise.allSettled([MetadataContext.run("acme", () => mtem.count(Note))]);

        const [outcome] = await request;
        await shutdown;

        expect(outcome).toMatchObject({ status: "rejected", reason: { code: "ORM_NOT_CONNECTED" } });
        expect(opened).toHaveLength(2);
        expect(added()).toEqual([]);
        await expectClosed(opened);
      });

      it("opens no connection for a tenant after the connections were closed", async () => {
        const mtem = new MultiTenantEntityManager();
        await mtem.register(tenantManager({ tenantDatabaseResolver: () => options() }), NAME);
        await mtem.propagateShutdown({ closeConnections: true });

        await expect(
          Promise.resolve(MetadataContext.run("acme", () => mtem.count(Note))),
        ).rejects.toMatchObject({ code: "ORM_NOT_CONNECTED" });

        expect(opened).toHaveLength(1);
        expect(added()).toEqual([]);
      });
    });
  });
}
