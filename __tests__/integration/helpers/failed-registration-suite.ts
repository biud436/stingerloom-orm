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

    describe("EntityManager", () => {
      it("closes the connection when a relation is refused", async () => {
        await expect(
          new EntityManager().register(options({ entities: [Note, Broken] }), NAME),
        ).rejects.toThrow("Invalid relation mapping");

        expect(added()).toEqual([]);
        expect(opened).toHaveLength(1);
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
        let plugins = [failing("tenant is not ready")];
        await mtem.register(
          tenantManager({ tenantDatabaseResolver: () => options({ plugins, synchronize: true }) }),
          NAME,
        );
        const request = () => MetadataContext.run("acme", () => mtem.count(Note));

        for (let i = 0; i < 3; i++) await expect(request()).rejects.toThrow("tenant is not ready");

        expect(added()).toEqual([`${NAME}__admin`]);
        expect(opened).toHaveLength(4);
        await expectClosed(opened.slice(1));

        plugins = [];
        await expect(request()).resolves.toEqual(expect.any(Number));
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

        expect(added()).toEqual([]);
        expect(opened).toHaveLength(4);
        await expectClosed(opened);

        await register([]);
        expect(added()).toHaveLength(4);
      });

      it("closes the connection of a tenant that is still opening at shutdown", async () => {
        const mtem = new MultiTenantEntityManager();
        await mtem.register(
          tenantManager({
            tenantDatabaseResolver: async () => {
              await new Promise((resolve) => setTimeout(resolve, 100));
              return options();
            },
          }),
          NAME,
        );
        const request = Promise.allSettled([MetadataContext.run("acme", () => mtem.count(Note))]);

        await mtem.propagateShutdown({ closeConnections: true });
        await request;

        expect(added()).toEqual([]);
        await expectClosed(opened);
      });
    });
  });
}
