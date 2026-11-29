/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * The owning side of a `@OneToOne` gets a unique index on its join column,
 * so the database keeps one owner per related row. `unique: false` leaves it
 * out, for a table that already holds duplicates.
 *
 * Before: the join column was a plain FK, indistinguishable from a
 * `@ManyToOne`'s. Two users could point at one profile, and `profile.user`
 * then held whichever row was read last, with no warning.
 *
 * PG / MariaDB: __tests__/integration/one-to-one-unique-index.test.ts
 */
import "reflect-metadata";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { Entity } from "../../../src/decorators/Entity";
import { Column } from "../../../src/decorators/Column";
import { PrimaryGeneratedColumn } from "../../../src/decorators/PrimaryGeneratedColumn";
import { OneToOne } from "../../../src/decorators/OneToOne";
import { RelationColumn } from "../../../src/decorators/RelationColumn";
import { Relation } from "../../../src/types/Relation";
import { createTestEntityManager } from "../../../src/testing/createTestEntityManager";
import { EntityManager } from "../../../src/core/EntityManager";
import { OrmErrorCode } from "../../../src/errors/OrmErrorCode";
import { Logger } from "../../../src/utils/Logger";

@Entity({ name: "ouq_profiles" })
class OuqProfile {
  @PrimaryGeneratedColumn() id!: number;
  @Column({ type: "varchar", length: 40 }) bio!: string;
  @OneToOne(() => OuqUser, { inverseSide: "profile" })
  user!: Relation<OuqUser> | null;
}

@Entity({ name: "ouq_users" })
class OuqUser {
  @PrimaryGeneratedColumn() id!: number;
  @Column({ type: "varchar", length: 40 }) name!: string;
  @OneToOne(() => OuqProfile)
  @RelationColumn({ name: "profile_id", nullable: true })
  profile!: Relation<OuqProfile> | null;
}

@Entity({ name: "ouq_cards" })
class OuqCard {
  @PrimaryGeneratedColumn() id!: number;
  @Column({ type: "varchar", length: 40 }) label!: string;
  @OneToOne(() => OuqHolder, { inverseSide: "card" })
  holder!: Relation<OuqHolder> | null;
}

@Entity({ name: "ouq_holders" })
class OuqHolder {
  @PrimaryGeneratedColumn() id!: number;
  @Column({ type: "varchar", length: 40 }) name!: string;
  @OneToOne(() => OuqCard, { unique: false })
  @RelationColumn({ name: "card_id", nullable: true })
  card!: Relation<OuqCard> | null;
}

const uniqueIndexes = async (em: EntityManager, table: string): Promise<string[][]> => {
  const list = (await em.query(`PRAGMA index_list(${table})`)) as any[];
  const result: string[][] = [];
  for (const index of list.filter((i) => Number(i.unique) === 1 && i.origin !== "pk")) {
    const info = (await em.query(`PRAGMA index_info(${index.name})`)) as any[];
    result.push(info.map((c) => c.name));
  }
  return result;
};

describe("[Integration] SQLite: @OneToOne unique join column", () => {
  let em: EntityManager;
  const warnings: string[] = [];

  beforeAll(async () => {
    em = await createTestEntityManager({ entities: [OuqProfile, OuqUser, OuqCard, OuqHolder] });
  });

  afterAll(async () => {
    Logger.reset();
    await em.propagateShutdown();
  });

  beforeEach(async () => {
    warnings.length = 0;
    Logger.setOutput((message) => {
      if (message.includes("WARN")) warnings.push(message);
    });
    for (const table of ["ouq_users", "ouq_profiles", "ouq_holders", "ouq_cards"]) {
      await em.query(`DELETE FROM ${table}`);
    }
  });

  it("creates a unique index on the owning side's join column", async () => {
    expect(await uniqueIndexes(em, "ouq_users")).toEqual([["profile_id"]]);
  });

  it("rejects a second owner of the same row, and lets owners without one coexist", async () => {
    const profile = await em.save(OuqProfile, { bio: "hi" });
    await em.save(OuqUser, { name: "alice", profile } as any);
    await em.save(OuqUser, { name: "nobody-1", profile: null } as any);
    await em.save(OuqUser, { name: "nobody-2", profile: null } as any);

    await expect(em.save(OuqUser, { name: "bob", profile } as any)).rejects.toMatchObject({
      code: OrmErrorCode.UNIQUE_VIOLATION,
    });
  });

  it("creates no index with unique: false, and a shared row warns once on the inverse side", async () => {
    expect(await uniqueIndexes(em, "ouq_holders")).toEqual([]);

    const card = await em.save(OuqCard, { label: "c" });
    await em.save(OuqHolder, { name: "first", card } as any);
    const second = await em.save(OuqHolder, { name: "second", card } as any);

    const read = () => em.findOne(OuqCard, { where: { id: card.id }, relations: ["holder"] });
    expect((await read())!.holder!.id).toBe(second.id);
    await read();

    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("OuqCard.holder");
    expect(warnings[0]).toContain("card_id");
  });
});

describe("[Integration] SQLite: the @OneToOne index on an existing table", () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "ouq-"));
  });

  afterEach(() => {
    Logger.reset();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** The table as an earlier release created it: a plain join column. */
  const createLegacyTables = async (database: string, rows: Array<[string, number]>) => {
    const em = await createTestEntityManager({ entities: [], database, synchronize: false });
    await em.query(`CREATE TABLE "ouq_profiles" ("id" INTEGER PRIMARY KEY AUTOINCREMENT, "bio" VARCHAR(40) NOT NULL)`);
    await em.query(`CREATE TABLE "ouq_users" ("id" INTEGER PRIMARY KEY AUTOINCREMENT, "name" VARCHAR(40) NOT NULL, "profile_id" INTEGER NULL)`);
    await em.query(`INSERT INTO "ouq_profiles" ("bio") VALUES ('a'), ('b')`);
    for (const [name, profileId] of rows) {
      await em.query(`INSERT INTO "ouq_users" ("name", "profile_id") VALUES ('${name}', ${profileId})`);
    }
    await em.propagateShutdown();
  };

  it("adds the index on the next synchronize", async () => {
    const database = path.join(dir, "db.sqlite");
    await createLegacyTables(database, [["alice", 1], ["bob", 2]]);

    const em = await createTestEntityManager({ entities: [OuqProfile, OuqUser], database });
    try {
      expect(await uniqueIndexes(em, "ouq_users")).toEqual([["profile_id"]]);
    } finally {
      await em.propagateShutdown();
    }
  });

  it("keeps booting when rows already share a related row, and says how to proceed", async () => {
    const database = path.join(dir, "db.sqlite");
    await createLegacyTables(database, [["alice", 1], ["bob", 1]]);
    const logged: string[] = [];
    Logger.setOutput((message) => logged.push(message));

    const em = await createTestEntityManager({ entities: [OuqProfile, OuqUser], database });
    try {
      expect(await uniqueIndexes(em, "ouq_users")).toEqual([]);
      expect(logged.some((m) => m.includes("unique: false"))).toBe(true);
    } finally {
      await em.propagateShutdown();
    }
  });
});
