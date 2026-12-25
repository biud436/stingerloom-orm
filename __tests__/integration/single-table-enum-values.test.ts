/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Classes of a SINGLE_TABLE hierarchy that declare one enum column with
 * different values.
 *
 * The rows of all of them are in one table, but its column took the values of
 * the first class alone: MySQL refused rows of the others, and on PostgreSQL
 * a value added to a later class did not reach the type.
 */
import "reflect-metadata";
import type { Sql } from "sql-template-tag";
import { Column, DiscriminatorValue, Entity, Inheritance, PrimaryColumn } from "../../src";
import { DatabaseClient } from "../../src/DatabaseClient";
import { SchemaDiff } from "../../src/core/generators/SchemaDiff";
import { createTestConnection, type TestConnectionResult } from "./helpers/test-connection";
import { getTestDrivers, type TestDriverConfig } from "./helpers/driver-config";

const drivers = process.env.INTEGRATION_TEST === "true" ? getTestDrivers() : [];
const describeServers = drivers.length > 0 ? describe.each(drivers) : describe.skip.each([{} as TestDriverConfig]);

describeServers("[Integration] $label: enum values of a SINGLE_TABLE hierarchy", ({ type, options }: TestDriverConfig) => {
  const table = `se_pet_${String(Date.now()).slice(-7)}`;
  let conn: TestConnectionResult | undefined;
  let em: any;
  let e: ReturnType<typeof declare>;

  function declare(cat: string[], dog: string[], catType?: string, dogType?: string) {
    @Entity({ name: table })
    @Inheritance({ strategy: "SINGLE_TABLE" })
    class Pet {
      @PrimaryColumn({ type: "int" }) id!: number;
    }
    @Entity()
    @DiscriminatorValue("cat")
    class Cat extends Pet {
      @Column({ type: "enum", enumValues: cat, enumName: catType && `${table}_${catType}` }) mood!: string;
    }
    @Entity()
    @DiscriminatorValue("dog")
    class Dog extends Pet {
      @Column({ type: "enum", enumValues: dog, enumName: dogType && `${table}_${dogType}` }) mood!: string;
    }
    /** Uses the type that `Dog` names, which the column of the hierarchy does not have. */
    @Entity({ name: `${table}_owner` })
    class Owner {
      @PrimaryColumn({ type: "int" }) id!: number;
      @Column({ type: "enum", enumValues: ["calm", "loud"], enumName: `${table}_${dogType ?? "own"}` }) mood!: string;
    }
    return { Pet, Cat, Dog, Owner };
  }

  async function boot(cat: string[], dog: string[], catType?: string, dogType?: string) {
    await conn?.cleanup();
    conn = undefined;
    conn = await createTestConnection(
      { ...options, synchronize: { mode: true, continueOnError: false }, logging: false } as any,
      () => {
        e = declare(cat, dog, catType, dogType);
        return { entities: Object.values(e) as any[] };
      },
    );
    em = conn.em;
  }

  async function moodValues(typeName = "mood_enum"): Promise<string[]> {
    if (type === "postgres") {
      const rows = await em.query(
        `SELECT enumlabel FROM pg_enum v JOIN pg_type t ON t.oid = v.enumtypid WHERE t.typname = '${table}_${typeName}' ORDER BY enumsortorder`,
      );
      return rows.map((row: any) => row.enumlabel);
    }
    const [row] = await em.query(
      `SELECT COLUMN_TYPE AS t FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = '${table}' AND COLUMN_NAME = 'mood'`,
    );
    return [...String(row.t).matchAll(/'([^']*)'/g)].map((match) => match[1]);
  }

  const drop = async () => {
    for (const name of [table, `${table}_owner`]) await em.query(`DROP TABLE IF EXISTS ${name}`);
    if (type !== "postgres") return;
    for (const name of ["mood_enum", "mood_a", "mood_b", "own"]) await em.query(`DROP TYPE IF EXISTS "${table}_${name}"`);
  };

  afterAll(async () => {
    if (conn) await drop();
    await conn?.cleanup();
  }, 60000);

  it("a new table takes the values of every class", async () => {
    await boot(["calm", "shy"], ["calm", "loud"]);
    expect(await moodValues()).toEqual(["calm", "shy", "loud"]);
    await em.save(e.Cat, { id: 1, mood: "shy" });
    await em.save(e.Dog, { id: 2, mood: "loud" });
    expect(await em.find(e.Pet, { orderBy: { id: "ASC" } })).toMatchObject([
      { mood: "shy" },
      { mood: "loud" },
    ]);
  }, 60000);

  it("the same declarations are no change", async () => {
    const connector = DatabaseClient.getInstance().getConnection();
    const diff = await new SchemaDiff().diff(
      Object.values(e) as any[],
      { query: (s: string | Sql) => connector.query(s as any) },
      type as any,
    );
    expect(diff.alterColumns ?? []).toEqual([]);
    expect(diff.enumChanges ?? []).toEqual([]);
    await boot(["calm", "shy"], ["calm", "loud"]);
    expect(await em.find(e.Pet, { orderBy: { id: "ASC" } })).toMatchObject([{ mood: "shy" }, { mood: "loud" }]);
  }, 60000);

  it("an existing table takes the values added to a later class", async () => {
    await boot(["calm", "shy"], ["calm", "wild", "loud"]);
    expect(await moodValues()).toEqual(["calm", "shy", "wild", "loud"]);
    await em.save(e.Dog, { id: 3, mood: "wild" });
    expect(await em.find(e.Pet, { orderBy: { id: "ASC" } })).toMatchObject([
      { mood: "shy" },
      { mood: "loud" },
      { mood: "wild" },
    ]);
  }, 60000);

  it("values that a collation takes for equal", async () => {
    await drop();
    await boot(["Calm", "shy"], ["calm", "loud"]);
    expect(await moodValues()).toEqual(type === "postgres" ? ["Calm", "shy", "calm", "loud"] : ["Calm", "shy", "loud"]);
    await em.save(e.Dog, { id: 1, mood: "calm" });
    expect(await em.find(e.Dog)).toMatchObject([{ mood: type === "postgres" ? "calm" : "Calm" }]);
    await boot(["Calm", "shy"], ["calm", "loud"]);
    expect(await moodValues()).toContain("loud");
  }, 60000);

  it("classes that name different enum types", async () => {
    await drop();
    await boot(["calm", "shy"], ["calm", "loud"], "mood_a", "mood_b");
    await em.save(e.Dog, { id: 1, mood: "loud" });
    expect(await em.find(e.Pet)).toMatchObject([{ mood: "loud" }]);
    if (type === "postgres") expect(await moodValues("mood_b")).toEqual(["calm", "loud"]);
  }, 60000);
});
