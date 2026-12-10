/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * `synchronize` does not create a JOINED parent's indexes on a child's table.
 *
 * The index decorators' metadata is read through the prototype chain, so a
 * JOINED child saw every index its parent declared. Its table holds only the
 * child's own columns: each boot logged "Could not create index …: no such
 * column" once per inherited index, and with `continueOnError: false` the
 * boot failed.
 */
import "reflect-metadata";
import {
  Column,
  Entity,
  FullTextIndex,
  Index,
  Inheritance,
  PrimaryGeneratedColumn,
  UniqueIndex,
} from "../../../src";
import { Logger } from "../../../src/utils/Logger";
import { createTestConnection, resetMetadata } from "../helpers/test-connection";

function vehicles(): any[] {
  @Entity({ name: "jcii_vehicle" })
  @Inheritance({ strategy: "JOINED" })
  @UniqueIndex(["vin"])
  @Index(["make", "vin"])
  @FullTextIndex(["notes"])
  class Vehicle {
    @PrimaryGeneratedColumn() id!: number;
    @Index() @Column({ type: "varchar", length: 20 }) make!: string;
    @Column({ type: "varchar", length: 20 }) vin!: string;
    @Column({ type: "text", nullable: true }) notes!: string;
  }

  @Entity({ name: "jcii_car" })
  class Car extends Vehicle {
    @Column({ type: "int" }) doors!: number;
  }

  @Entity({ name: "jcii_truck" })
  @UniqueIndex(["plate"])
  class Truck extends Vehicle {
    @Index() @Column({ type: "int" }) axles!: number;
    @Column({ type: "varchar", length: 20 }) plate!: string;
  }

  return [Vehicle, Car, Truck];
}

describe("[Integration] SQLite: JOINED children and their parent's indexes", () => {
  let lines: string[];

  beforeEach(() => {
    lines = [];
    Logger.setOutput((message) => lines.push(message));
    resetMetadata();
  });

  afterEach(() => {
    Logger.reset();
  });

  async function indexesByTable(): Promise<Record<string, string[]>> {
    const conn = await createTestConnection(
      {
        type: "sqlite",
        database: ":memory:",
        synchronize: { mode: true, continueOnError: false },
        logging: false,
      } as any,
      () => ({ entities: vehicles() }),
    );
    try {
      const rows = (await conn.em.query(
        `SELECT name, tbl_name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_autoindex_%' ORDER BY tbl_name, name`,
      )) as unknown as Array<{ name: string; tbl_name: string }>;
      const byTable: Record<string, string[]> = {};
      for (const row of rows) (byTable[row.tbl_name] ??= []).push(row.name);
      return byTable;
    } finally {
      await conn.cleanup();
    }
  }

  it("boots with continueOnError: false and puts each index on its own table", async () => {
    expect(await indexesByTable()).toEqual({
      jcii_vehicle: [
        "INDEX_jcii_vehicle_make",
        "idx_jcii_vehicle_make_vin",
        "uq_jcii_vehicle_vin",
      ],
      jcii_truck: ["INDEX_jcii_truck_axles", "uq_jcii_truck_plate"],
    });
  });

  it("logs no failed index", async () => {
    await indexesByTable();

    expect(lines.filter((line) => /Could not create/.test(line))).toEqual([]);
  });
});
