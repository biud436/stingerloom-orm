/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * One entity class, several EntityManagers, different naming strategies.
 *
 * Table and column names are written onto the entity class's metadata, which
 * every manager reads. A second register() with another strategy renamed the
 * columns the first manager was querying ("table ... has no column named
 * displayName"), and the timestamp / soft-delete tokens kept the first
 * strategy's names, so the second manager's own find() failed too ("no such
 * column: deleted_at"). register() and attach() now refuse a strategy that
 * would rename names a live manager uses; once that manager shuts down, the
 * names, tokens included, follow the new strategy.
 */
import "reflect-metadata";
import {
  Column,
  DeletedAt,
  Entity,
  OrmErrorCode,
  PrimaryGeneratedColumn,
  SnakeNamingStrategy,
  UpdateTimestamp,
} from "../../../src";
import { DatabaseClient } from "../../../src/DatabaseClient";
import { EntityManager } from "../../../src/core/EntityManager";

@Entity()
class NssItem {
  @PrimaryGeneratedColumn() id!: number;
  @Column() displayName!: string;
  @UpdateTimestamp() updatedAt?: Date;
  @DeletedAt() deletedAt?: Date | null;
}

@Entity({ name: "nss_fixed" })
class NssFixed {
  @PrimaryGeneratedColumn() id!: number;
  @Column({ name: "label_text" }) labelText!: string;
}

let seq = 0;
const open: EntityManager[] = [];

async function register(
  entities: Function[],
  namingStrategy?: SnakeNamingStrategy,
): Promise<EntityManager> {
  const em = new EntityManager();
  open.push(em);
  await em.register(
    {
      type: "sqlite",
      database: ":memory:",
      entities: entities as any,
      synchronize: true,
      logging: false,
      namingStrategy,
    } as any,
    `nss_${++seq}`,
  );
  return em;
}

async function errorOf(fn: () => Promise<unknown>): Promise<any> {
  try {
    await fn();
    return null;
  } catch (e) {
    return e;
  }
}

async function roundTrip(em: EntityManager): Promise<string[]> {
  await em.save(NssItem, { displayName: "kept" } as any);
  const gone = await em.save(NssItem, { displayName: "gone" } as any);
  await em.softDelete(NssItem, { id: gone.id });
  const rows = await em.find(NssItem, { orderBy: { id: "ASC" } });
  return rows.map((row) => row.displayName);
}

afterEach(async () => {
  for (const em of open.splice(0)) {
    await em.propagateShutdown({ closeConnections: true }).catch(() => undefined);
  }
});

describe("[Integration] SQLite: one entity class under several naming strategies", () => {
  it("refuses a second live register() whose strategy renames the entity", async () => {
    const snake = await register([NssItem], new SnakeNamingStrategy());
    const connectionsBefore = (DatabaseClient.getInstance() as any).connectors.size;

    const err = await errorOf(() => register([NssItem]));

    expect(err).toMatchObject({ code: OrmErrorCode.INVALID_CONFIG });
    expect(err.message).toContain("Entity 'NssItem' is in use by another EntityManager under different names");
    expect(err.message).toContain("displayName is 'display_name' there and 'displayName' here");
    expect(err.message).not.toContain("id is");
    // Rejected before connecting: no pool was opened for it.
    expect((DatabaseClient.getInstance() as any).connectors.size).toBe(connectionsBefore);
    // The first manager still queries with its own names.
    await expect(roundTrip(snake)).resolves.toEqual(["kept"]);
  });

  it("lets live managers share the entity when the strategies resolve the same names", async () => {
    const first = await register([NssItem], new SnakeNamingStrategy());
    const second = await register([NssItem], new SnakeNamingStrategy());

    await expect(roundTrip(first)).resolves.toEqual(["kept"]);
    await expect(roundTrip(second)).resolves.toEqual(["kept"]);
  });

  it("does not conflict on an entity whose names are all explicit", async () => {
    const snake = await register([NssFixed], new SnakeNamingStrategy());
    const plain = await register([NssFixed]);

    await plain.save(NssFixed, { labelText: "a" } as any);
    await snake.save(NssFixed, { labelText: "b" } as any);
    expect((await plain.find(NssFixed)).map((r) => r.labelText)).toEqual(["a"]);
    expect((await snake.find(NssFixed)).map((r) => r.labelText)).toEqual(["b"]);
  });

  it("does not count a column only one connection has as a rename", async () => {
    // tenant_column injects a tenant_id column into the entity's metadata;
    // the other connection resolves no name for it.
    const tenant = new EntityManager();
    open.push(tenant);
    await tenant.register(
      { type: "sqlite", database: ":memory:", entities: [NssItem], synchronize: true, logging: false,
        namingStrategy: new SnakeNamingStrategy(), tenantStrategy: "tenant_column" } as any,
      `nss_${++seq}`,
    );

    await expect(register([NssItem], new SnakeNamingStrategy())).resolves.toBeInstanceOf(EntityManager);
  });

  it("applies another strategy, tokens included, once the first manager shuts down", async () => {
    const snake = await register([NssItem], new SnakeNamingStrategy());
    await expect(roundTrip(snake)).resolves.toEqual(["kept"]);
    await snake.propagateShutdown({ closeConnections: true });

    const plain = await register([NssItem]);

    // Fails with "no such column: deleted_at" when the soft-delete token
    // keeps the snake_case name.
    await expect(roundTrip(plain)).resolves.toEqual(["kept"]);
    const columns: any = await plain.getDriver()!.executeRaw(`PRAGMA table_info(nss_item)`);
    const list: any[] = Array.isArray(columns) ? columns : (columns.results ?? columns.rows ?? []);
    expect(list.map((c) => c.name)).toEqual(["id", "displayName", "updatedAt", "deletedAt"]);
  });

  it("lets the same manager register again with another strategy", async () => {
    const em = new EntityManager();
    open.push(em);
    const name = `nss_${++seq}`;
    await em.register(
      { type: "sqlite", database: ":memory:", entities: [NssItem], synchronize: true, logging: false,
        namingStrategy: new SnakeNamingStrategy() } as any,
      name,
    );
    await em.register(
      { type: "sqlite", database: ":memory:", entities: [NssItem], synchronize: true, logging: false } as any,
      name,
    );

    await expect(roundTrip(em)).resolves.toEqual(["kept"]);
  });

  it("refuses attach() with a strategy that renames the entity", async () => {
    const snake = await register([NssItem], new SnakeNamingStrategy());
    const attached = new EntityManager();
    open.push(attached);

    const err = await errorOf(() =>
      attached.attach(snake.getConnectionName(), { entities: [NssItem] } as any),
    );
    // attach() inherits the connection's strategy unless overridden; only an
    // explicit different one conflicts.
    expect(err).toBeNull();

    const other = new EntityManager();
    open.push(other);
    const otherStrategy = { tableName: (n: string) => n.toUpperCase(), columnName: (n: string) => n.toUpperCase(), joinColumnName: (n: string) => n };
    const conflict = await errorOf(() =>
      other.attach(snake.getConnectionName(), { namingStrategy: otherStrategy, entities: [NssItem] } as any),
    );
    expect(conflict).toMatchObject({ code: OrmErrorCode.INVALID_CONFIG });
    await expect(roundTrip(snake)).resolves.toEqual(["kept"]);
  });

  it("refuses the static applyNamingStrategyToEntities() while a manager uses other names", async () => {
    const snake = await register([NssItem], new SnakeNamingStrategy());

    expect(() => EntityManager.applyNamingStrategyToEntities([NssItem])).toThrow(
      expect.objectContaining({ code: OrmErrorCode.INVALID_CONFIG }),
    );
    expect(() =>
      EntityManager.applyNamingStrategyToEntities([NssItem], new SnakeNamingStrategy()),
    ).not.toThrow();

    await snake.propagateShutdown({ closeConnections: true });
    expect(() => EntityManager.applyNamingStrategyToEntities([NssItem])).not.toThrow();
  });
});
