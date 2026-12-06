/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * SQLite In-Memory: saveMany() over rows that already exist.
 *
 * When every item names a stored row, saveMany() writes them with batched
 * `UPDATE ... SET col = CASE key WHEN ? THEN ? ... END` statements instead
 * of one save() per item. The result has to be the one save() gives for
 * each item: write transforms, lifecycle hooks, subscribers with the stored
 * row, `@Version` and `@UpdateTimestamp`, the tenant and subtype predicates,
 * the affected-row check, and the read-back.
 *
 * SnakeNamingStrategy is on, so property and column names differ.
 */
import "reflect-metadata";
import {
  Entity,
  Column,
  PrimaryColumn,
  PrimaryGeneratedColumn,
  Version,
  UpdateTimestamp,
  BeforeUpdate,
  AfterUpdate,
  Inheritance,
  DiscriminatorColumn,
  DiscriminatorValue,
  SnakeNamingStrategy,
  EntityNotFoundError,
  OptimisticLockError,
  ValidationError,
  NotNull,
} from "../../../src";
import { TenantColumn } from "../../../src/decorators/TenantColumn";
import { EntityManager } from "../../../src/core/EntityManager";
import { DatabaseClient } from "../../../src/DatabaseClient";
import { MetadataContext } from "../../../src/metadata/MetadataContext";
import type { EntitySubscriber, UpdateEvent } from "../../../src/core/EntitySubscriber";

const afterUpdateSeen: string[] = [];

@Entity({ name: "smbu_item" })
class SmbuItem {
  @PrimaryGeneratedColumn() id!: number;
  @NotNull() @Column() itemName!: string;
  @Column({ type: "int", nullable: true }) stockCount?: number | null;
  @Column({ type: "json", nullable: true }) tags?: string[] | null;
  @Column({
    type: "varchar",
    nullable: true,
    transformer: {
      to: (value: unknown) => (typeof value === "string" ? value.toUpperCase() : value),
      from: (value: unknown) => value,
    },
  })
  code?: string | null;
  @Column({ nullable: true }) touchedBy?: string | null;

  @BeforeUpdate()
  stamp() {
    this.touchedBy = `hook:${this.itemName}`;
  }

  @AfterUpdate()
  record() {
    afterUpdateSeen.push(this.itemName);
  }
}

@Entity({ name: "smbu_doc" })
class SmbuDoc {
  @PrimaryGeneratedColumn() id!: number;
  @Column() title!: string;
  @Version() version!: number;
  @UpdateTimestamp() updatedAt!: Date;
}

@Entity({ name: "smbu_code" })
class SmbuCode {
  @PrimaryColumn({ type: "varchar" }) code!: string;
  @Column() label!: string;
}

@Entity({ name: "smbu_animal" })
@Inheritance({ strategy: "SINGLE_TABLE" })
@DiscriminatorColumn({ name: "kind" })
class SmbuAnimal {
  @PrimaryGeneratedColumn() id!: number;
  @Column() animalName!: string;
}
@Entity({ name: "smbu_animal" })
@DiscriminatorValue("dog")
class SmbuDog extends SmbuAnimal {}
@Entity({ name: "smbu_animal" })
@DiscriminatorValue("cat")
class SmbuCat extends SmbuAnimal {}

const ENTITIES = [SmbuItem, SmbuDoc, SmbuCode, SmbuAnimal, SmbuDog, SmbuCat];

/** The SQL text of a connector.query() spy call. */
function sqlOf(call: unknown[]): string {
  const a = call[0] as any;
  if (typeof a === "string") return a;
  return a?.sql ?? a?.text ?? String(a);
}

function countStatements(spy: jest.SpyInstance, verb: string, table: string): number {
  const re = new RegExp(`^\\s*${verb}\\b[\\s\\S]*"${table}"`, "i");
  return spy.mock.calls.filter((c) => re.test(sqlOf(c))).length;
}

describe("[Integration] SQLite: saveMany() over existing rows", () => {
  let em: EntityManager;
  let connectionName: string;

  const spyQueries = () =>
    jest.spyOn(DatabaseClient.getInstance().getConnection(connectionName), "query");

  beforeEach(async () => {
    MetadataContext.reset();
    afterUpdateSeen.length = 0;
    em = new EntityManager();
    connectionName = `smbu_${Math.random().toString(36).slice(2, 10)}`;
    await em.register(
      {
        type: "sqlite",
        database: ":memory:",
        entities: ENTITIES,
        synchronize: true,
        logging: false,
        namingStrategy: new SnakeNamingStrategy(),
      } as any,
      connectionName,
    );
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await em.propagateShutdown();
  });

  async function seedItems(count: number): Promise<SmbuItem[]> {
    const rows: SmbuItem[] = [];
    for (let i = 1; i <= count; i++) {
      rows.push(await em.save(SmbuItem, { itemName: `item${i}`, stockCount: i }));
    }
    return rows;
  }

  it("writes the rows with one UPDATE and returns them in input order", async () => {
    const [a, b, c] = await seedItems(3);
    const spy = spyQueries();

    const saved = await em.saveMany(SmbuItem, [
      { id: c.id, itemName: "c2", stockCount: 30 },
      { id: a.id, itemName: "a2", stockCount: 10 },
      { id: b.id, itemName: "b2", stockCount: 20 },
    ]);

    expect(countStatements(spy, "UPDATE", "smbu_item")).toBe(1);
    expect(saved.map((row) => [row.id, row.itemName, row.stockCount])).toEqual([
      [c.id, "c2", 30],
      [a.id, "a2", 10],
      [b.id, "b2", 20],
    ]);
    const stored = await em.find(SmbuItem, { orderBy: { id: "ASC" } });
    expect(stored.map((row) => row.itemName)).toEqual(["a2", "b2", "c2"]);
  });

  it("keeps a column an item leaves out while another item sets it", async () => {
    const [a, b] = await seedItems(2);

    await em.saveMany(SmbuItem, [
      { id: a.id, itemName: "a2" },
      { id: b.id, itemName: "b2", stockCount: 99 },
    ]);

    const stored = await em.find(SmbuItem, { orderBy: { id: "ASC" } });
    expect(stored.map((row) => row.stockCount)).toEqual([1, 99]);
  });

  it("applies write transforms, JSON serialization and beforeUpdate hooks per row", async () => {
    const [a, b] = await seedItems(2);

    // Lifecycle hooks are methods, so they run on entity instances.
    await em.saveMany(SmbuItem, [
      Object.assign(new SmbuItem(), { id: a.id, itemName: "a2", code: "abc", tags: ["x"] }),
      Object.assign(new SmbuItem(), { id: b.id, itemName: "b2", code: "def", tags: ["y", "z"] }),
    ]);

    const rows = await em.query<any>(
      `SELECT "code", "tags", "touched_by" FROM "smbu_item" ORDER BY "id"`,
    );
    expect(rows.map((row: any) => row.code)).toEqual(["ABC", "DEF"]);
    expect(rows.map((row: any) => JSON.parse(row.tags))).toEqual([["x"], ["y", "z"]]);
    expect(rows.map((row: any) => row.touched_by)).toEqual(["hook:a2", "hook:b2"]);
    expect(afterUpdateSeen).toEqual(["a2", "b2"]);
  });

  it("gives update subscribers the stored row, read once for the batch", async () => {
    const [a, b] = await seedItems(2);
    const before: Array<[string, string | undefined]> = [];
    const subscriber: EntitySubscriber<SmbuItem> = {
      listenTo: () => SmbuItem,
      beforeUpdate: (e: UpdateEvent<SmbuItem>) => {
        before.push([e.entity.itemName!, e.databaseEntity?.itemName]);
      },
    };
    em.addSubscriber(subscriber);
    const spy = spyQueries();

    await em.saveMany(SmbuItem, [
      { id: a.id, itemName: "a2" },
      { id: b.id, itemName: "b2" },
    ]);

    expect(before).toEqual([
      ["a2", "item1"],
      ["b2", "item2"],
    ]);
    expect(countStatements(spy, "SELECT", "smbu_item")).toBe(2); // pre-read + read-back
    expect(countStatements(spy, "UPDATE", "smbu_item")).toBe(1);
  });

  it("validates every item before writing any", async () => {
    const [a, b] = await seedItems(2);

    await expect(
      em.saveMany(SmbuItem, [
        { id: a.id, itemName: "a2" },
        { id: b.id, itemName: null as any },
      ]),
    ).rejects.toBeInstanceOf(ValidationError);

    const stored = await em.find(SmbuItem, { orderBy: { id: "ASC" } });
    expect(stored.map((row) => row.itemName)).toEqual(["item1", "item2"]);
  });

  it("fails like save() when a generated key names no row, and writes nothing", async () => {
    const [a] = await seedItems(1);

    await expect(
      em.saveMany(SmbuItem, [
        { id: a.id, itemName: "a2" },
        { id: 999, itemName: "ghost" },
      ]),
    ).rejects.toBeInstanceOf(EntityNotFoundError);

    const stored = await em.findOne(SmbuItem, { where: { id: a.id } });
    expect(stored?.itemName).toBe("item1");
  });

  describe("@Version and @UpdateTimestamp", () => {
    it("bumps each row's version and stamps updatedAt", async () => {
      const d1 = await em.save(SmbuDoc, { title: "one" });
      const d2 = await em.save(SmbuDoc, { title: "two" });
      const before = Date.now();

      const saved = await em.saveMany(SmbuDoc, [
        { id: d1.id, title: "one2", version: d1.version },
        { id: d2.id, title: "two2", version: d2.version },
      ]);

      expect(saved.map((row) => row.version)).toEqual([2, 2]);
      for (const row of saved) {
        expect(new Date(row.updatedAt).getTime()).toBeGreaterThanOrEqual(before - 1000);
      }
    });

    it("rejects a stale version with OptimisticLockError and writes nothing", async () => {
      const d1 = await em.save(SmbuDoc, { title: "one" });
      const d2 = await em.save(SmbuDoc, { title: "two" });
      await em.save(SmbuDoc, { id: d2.id, title: "two-elsewhere", version: d2.version });

      const attempt = em.saveMany(SmbuDoc, [
        { id: d1.id, title: "one2", version: d1.version },
        { id: d2.id, title: "two2", version: d2.version },
      ]);
      await expect(attempt).rejects.toBeInstanceOf(OptimisticLockError);
      await expect(attempt).rejects.toThrow("expected version 1");

      const stored = await em.find(SmbuDoc, { orderBy: { id: "ASC" } });
      expect(stored.map((row) => [row.title, row.version])).toEqual([
        ["one", 1],
        ["two-elsewhere", 2],
      ]);
    });
  });

  describe("caller-chosen keys", () => {
    it("batches when every key is stored", async () => {
      await em.save(SmbuCode, { code: "a", label: "A" });
      await em.save(SmbuCode, { code: "b", label: "B" });
      const spy = spyQueries();

      await em.saveMany(SmbuCode, [
        { code: "a", label: "A2" },
        { code: "b", label: "B2" },
      ]);

      expect(countStatements(spy, "UPDATE", "smbu_code")).toBe(1);
      expect(countStatements(spy, "INSERT", "smbu_code")).toBe(0);
      const stored = await em.find(SmbuCode, { orderBy: { code: "ASC" } });
      expect(stored.map((row) => row.label)).toEqual(["A2", "B2"]);
    });

    it("inserts the new keys and updates the stored ones when they are mixed", async () => {
      await em.save(SmbuCode, { code: "a", label: "A" });

      const saved = await em.saveMany(SmbuCode, [
        { code: "a", label: "A2" },
        { code: "c", label: "C" },
      ]);

      expect(saved.map((row) => row.label)).toEqual(["A2", "C"]);
      const stored = await em.find(SmbuCode, { orderBy: { code: "ASC" } });
      expect(stored.map((row) => [row.code, row.label])).toEqual([
        ["a", "A2"],
        ["c", "C"],
      ]);
    });

    it("writes a key given twice in order, so the last item wins", async () => {
      await em.save(SmbuCode, { code: "a", label: "A" });

      await em.saveMany(SmbuCode, [
        { code: "a", label: "first" },
        { code: "a", label: "second" },
      ]);

      const stored = await em.findOne(SmbuCode, { where: { code: "a" } });
      expect(stored?.label).toBe("second");
    });
  });

  it("does not rewrite a sibling subtype's row in a SINGLE_TABLE hierarchy", async () => {
    const dog = await em.save(SmbuDog, { animalName: "rex" });
    const cat = await em.save(SmbuCat, { animalName: "tom" });

    await expect(
      em.saveMany(SmbuDog, [
        { id: dog.id, animalName: "rex2" },
        { id: cat.id, animalName: "hijacked" },
      ]),
    ).rejects.toBeInstanceOf(EntityNotFoundError);

    const rows = await em.query<any>(
      `SELECT "animal_name", "kind" FROM "smbu_animal" ORDER BY "id"`,
    );
    expect(rows).toEqual([
      { animal_name: "rex", kind: "dog" },
      { animal_name: "tom", kind: "cat" },
    ]);
  });

  it("splits a large batch into statements under the parameter budget", async () => {
    const rows = await em.insertMany(
      SmbuItem,
      Array.from({ length: 1200 }, (_, i) => ({ itemName: `n${i}`, stockCount: i })),
    );
    expect(rows.affected).toBe(1200);
    const stored = await em.find(SmbuItem, { orderBy: { id: "ASC" } });
    const spy = spyQueries();

    const saved = await em.saveMany(
      SmbuItem,
      stored.map((row) => ({ id: row.id, itemName: `${row.itemName}!` })),
    );

    expect(saved).toHaveLength(1200);
    expect(saved[1199].itemName).toBe("n1199!");
    expect(countStatements(spy, "UPDATE", "smbu_item")).toBe(3);
    const check = await em.find(SmbuItem, { where: { itemName: "n600!" } });
    expect(check).toHaveLength(1);
  });
});

@Entity({ name: "smbu_tenant_note" })
class SmbuTenantNote {
  @PrimaryGeneratedColumn() id!: number;
  @TenantColumn() tenantId!: string;
  @Column() body!: string;
}

describe("[Integration] SQLite: saveMany() over existing rows under tenant_column", () => {
  let em: EntityManager;

  beforeEach(async () => {
    MetadataContext.reset();
    em = new EntityManager();
    await em.register(
      {
        type: "sqlite",
        database: ":memory:",
        entities: [SmbuTenantNote],
        synchronize: true,
        logging: false,
        tenantStrategy: "tenant_column",
      } as any,
      `smbut_${Math.random().toString(36).slice(2, 10)}`,
    );
  });

  afterEach(async () => {
    await em.propagateShutdown();
  });

  it("does not rewrite another tenant's row", async () => {
    const [mine, theirs] = await Promise.all([
      MetadataContext.run("acme", () => em.save(SmbuTenantNote, { body: "acme" })),
      MetadataContext.run("globex", () => em.save(SmbuTenantNote, { body: "globex" })),
    ]);

    await expect(
      MetadataContext.run("acme", () =>
        em.saveMany(SmbuTenantNote, [
          { id: mine.id, body: "acme2" },
          { id: theirs.id, body: "hijacked" },
        ]),
      ),
    ).rejects.toBeInstanceOf(EntityNotFoundError);

    const globex = await MetadataContext.run("globex", () =>
      em.find(SmbuTenantNote, {}),
    );
    expect(globex.map((row) => row.body)).toEqual(["globex"]);
    const acme = await MetadataContext.run("acme", () => em.find(SmbuTenantNote, {}));
    expect(acme.map((row) => row.body)).toEqual(["acme"]);
  });

  it("updates the tenant's own rows in one statement", async () => {
    const saved = await MetadataContext.run("acme", async () => [
      await em.save(SmbuTenantNote, { body: "one" }),
      await em.save(SmbuTenantNote, { body: "two" }),
    ]);

    const result = await MetadataContext.run("acme", () =>
      em.saveMany(
        SmbuTenantNote,
        saved.map((row) => ({ id: row.id, body: `${row.body}!` })),
      ),
    );

    expect(result.map((row) => [row.body, row.tenantId])).toEqual([
      ["one!", "acme"],
      ["two!", "acme"],
    ]);
  });
});
