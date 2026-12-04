/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * An index declaration and a conflict target may name a `@ManyToOne` or
 * owning `@OneToOne` by its relation property, which stands for the join
 * column that relation writes on this table.
 *
 * `@UniqueIndex(["device", "date"])` used to reach the DDL as a column named
 * `device`, so synchronize logged a warning and created no index, while
 * `upsert(..., ["device", "date"])` rejected the same name with
 * `ORM_INVALID_QUERY`. Both now resolve it to `device_id`, as they resolve
 * the FK shadow property `deviceId`.
 */
import "reflect-metadata";
import {
  Column,
  Entity,
  Index,
  ManyToOne,
  OneToOne,
  PrimaryGeneratedColumn,
  RelationColumn,
  UniqueIndex,
} from "../../../src";
import { EntityManager } from "../../../src/core/EntityManager";
import { SchemaGenerator } from "../../../src/core/generators/SchemaGenerator";
import { InvalidQueryError } from "../../../src/errors/InvalidQueryError";
import { Logger } from "../../../src/utils/Logger";

@Entity({ name: "irn_device" })
class IrnDevice {
  @PrimaryGeneratedColumn() id!: number;
  @Column() name!: string;
}

@Entity({ name: "irn_daily_stats" })
@UniqueIndex(["device", "date"])
@Index(["device", "total"])
class IrnDailyStats {
  @PrimaryGeneratedColumn() id!: number;
  @Column() date!: string;
  @Column({ type: "int", default: 0 }) total!: number;

  @ManyToOne(() => IrnDevice, () => undefined)
  @RelationColumn({ name: "device_id" })
  device!: IrnDevice;
}

@Entity({ name: "irn_profile" })
@UniqueIndex(["device", "slot"])
class IrnProfile {
  @PrimaryGeneratedColumn() id!: number;
  @Column({ type: "int" }) slot!: number;

  @Index()
  @OneToOne(() => IrnDevice, { joinColumn: "device_ref", unique: false })
  device!: IrnDevice;
}

async function makeEm(entities: any[]): Promise<EntityManager> {
  const em = new EntityManager();
  await em.register(
    { type: "sqlite", database: ":memory:", entities, synchronize: true, logging: false },
    `irn_${Math.random().toString(36).slice(2, 10)}`,
  );
  return em;
}

async function rawRows(em: EntityManager, sqlText: string): Promise<any[]> {
  const result: any = await em.getDriver()!.executeRaw(sqlText);
  return Array.isArray(result) ? result : (result.results ?? result.rows ?? []);
}

/** The columns of each index on `table`, keyed by index name. */
async function indexColumns(em: EntityManager, table: string): Promise<Record<string, string[]>> {
  const out: Record<string, string[]> = {};
  for (const index of await rawRows(em, `PRAGMA index_list("${table}")`)) {
    if (String(index.name).startsWith("sqlite_autoindex")) continue;
    const info = await rawRows(em, `PRAGMA index_info("${index.name}")`);
    out[index.name] = info.map((col: any) => col.name);
  }
  return out;
}

describe("[Integration] SQLite: relation names in index declarations and conflict targets", () => {
  let em: EntityManager;
  let warnings: string[];

  beforeEach(async () => {
    warnings = [];
    Logger.setOutput((message) => {
      if (message.includes("WARN")) warnings.push(message);
    });
    em = await makeEm([IrnDevice, IrnDailyStats, IrnProfile]);
  });

  afterEach(async () => {
    Logger.reset();
    await em.propagateShutdown();
  });

  it("synchronize creates a @UniqueIndex and an @Index on a @ManyToOne's join column", async () => {
    const indexes = Object.values(await indexColumns(em, "irn_daily_stats"));

    expect(indexes).toEqual(
      expect.arrayContaining([
        ["device_id", "date"],
        ["device_id", "total"],
      ]),
    );
    expect(warnings.filter((w) => w.includes("irn_daily_stats"))).toEqual([]);
  });

  it("synchronize creates a @UniqueIndex and a property-level @Index() on an owning @OneToOne's join column", async () => {
    const indexes = Object.values(await indexColumns(em, "irn_profile"));

    expect(indexes).toEqual(expect.arrayContaining([["device_ref", "slot"], ["device_ref"]]));
    expect(warnings.filter((w) => w.includes("irn_profile"))).toEqual([]);
  });

  it("the generated DDL names the join column", () => {
    const generator = new SchemaGenerator({ dialect: "sqlite" });

    expect(generator.generateUniqueIndexDDL(IrnDailyStats).join("\n")).toContain(
      `("device_id", "date")`,
    );
    expect(
      generator
        .generateCompositeIndexDefs(IrnDailyStats)
        .map((def) => def.ddl)
        .join("\n"),
    ).toContain(`("device_id", "total")`);
  });

  it("upsert() takes the relation name as a conflict column", async () => {
    const device = await em.save(IrnDevice, { name: "d1" });

    await em.upsert(IrnDailyStats, { device, date: "2026-12-04", total: 1 }, ["device", "date"]);
    await em.upsert(IrnDailyStats, { device, date: "2026-12-04", total: 7 }, ["device", "date"]);

    expect(await rawRows(em, `SELECT device_id, date, total FROM irn_daily_stats`)).toEqual([
      { device_id: device.id, date: "2026-12-04", total: 7 },
    ]);
  });

  it("insertIgnore(), batchUpsert() and onConflict() take the relation name too", async () => {
    const device = await em.save(IrnDevice, { name: "d1" });
    await em.batchUpsert(
      IrnDailyStats,
      [
        { device, date: "mon", total: 1 },
        { device, date: "tue", total: 1 },
      ],
      ["device", "date"],
    );

    const ignored = await em.insertIgnore(
      IrnDailyStats,
      { device, date: "mon", total: 9 },
      ["device", "date"],
    );
    await em
      .createInsertBuilder(IrnDailyStats)
      .values({ device, date: "tue", total: 5 } as any)
      .onConflict(["device", "date"] as any)
      .doUpdate(["total"] as any)
      .execute();

    expect(ignored.affected).toBe(0);
    expect(
      await rawRows(em, `SELECT date, total FROM irn_daily_stats ORDER BY date`),
    ).toEqual([
      { date: "mon", total: 1 },
      { date: "tue", total: 5 },
    ]);
  });

  it("a name that is neither a column nor an owning relation is still rejected", async () => {
    await expect(
      em.upsert(IrnDailyStats, { date: "mon", total: 1 } as any, ["devise", "date"]),
    ).rejects.toBeInstanceOf(InvalidQueryError);
  });
});
