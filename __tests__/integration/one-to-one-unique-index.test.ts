/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * synchronize gives the owning side of a `@OneToOne` a unique index on its
 * join column (MySQL/MariaDB + PostgreSQL), so a second owner of one row is
 * rejected. `unique: false` leaves the index out.
 *
 * SQLite, existing tables and the inverse-side warning:
 * __tests__/integration/sqlite/one-to-one-unique-index.test.ts
 */
import "reflect-metadata";
import {
  createTestConnection,
  dropTestTable,
  rawQuery,
  type TestConnectionResult,
} from "./helpers/test-connection";
import { getTestDrivers, type TestDriverConfig } from "./helpers/driver-config";
import { Entity, Column, PrimaryGeneratedColumn, OneToOne, RelationColumn } from "../../src";
import { OrmErrorCode } from "../../src/errors/OrmErrorCode";

describe.each(getTestDrivers())(
  "[Integration] $label: @OneToOne unique join column",
  ({ type, options }: TestDriverConfig) => {
    const suffix = String(Date.now()).slice(-7);
    const tables = {
      profile: `ouqd_profile_${suffix}`,
      user: `ouqd_user_${suffix}`,
      card: `ouqd_card_${suffix}`,
      holder: `ouqd_holder_${suffix}`,
    };
    let conn: TestConnectionResult;
    let Profile: any;
    let User: any;
    let Card: any;
    let Holder: any;

    beforeAll(async () => {
      conn = await createTestConnection(
        { logging: false, ...options, synchronize: true } as any,
        () => {
          @Entity({ name: tables.profile })
          class OuqdProfile {
            @PrimaryGeneratedColumn() id!: number;
            @Column({ type: "varchar", length: 40 }) bio!: string;
          }
          @Entity({ name: tables.user })
          class OuqdUser {
            @PrimaryGeneratedColumn() id!: number;
            @Column({ type: "varchar", length: 40 }) name!: string;
            @OneToOne(() => OuqdProfile)
            @RelationColumn({ name: "profile_id", nullable: true })
            profile!: OuqdProfile | null;
          }
          @Entity({ name: tables.card })
          class OuqdCard {
            @PrimaryGeneratedColumn() id!: number;
            @Column({ type: "varchar", length: 40 }) label!: string;
          }
          @Entity({ name: tables.holder })
          class OuqdHolder {
            @PrimaryGeneratedColumn() id!: number;
            @Column({ type: "varchar", length: 40 }) name!: string;
            @OneToOne(() => OuqdCard, { unique: false })
            @RelationColumn({ name: "card_id", nullable: true })
            card!: OuqdCard | null;
          }
          Profile = OuqdProfile;
          User = OuqdUser;
          Card = OuqdCard;
          Holder = OuqdHolder;
          return { entities: [OuqdProfile, OuqdUser, OuqdCard, OuqdHolder] };
        },
      );
    }, 60000);

    afterAll(async () => {
      for (const table of [tables.user, tables.holder, tables.profile, tables.card]) {
        await dropTestTable(table);
      }
      await conn.cleanup();
    }, 30000);

    /** The columns of each unique index on `table`, the primary key left out. */
    const uniqueIndexes = async (table: string): Promise<string[][]> => {
      if (type === "postgres") {
        const result = await rawQuery(
          `SELECT i.relname AS name, a.attname AS col FROM pg_index x
             JOIN pg_class t ON t.oid = x.indrelid JOIN pg_class i ON i.oid = x.indexrelid
             JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = ANY(x.indkey)
           WHERE t.relname = '${table}' AND x.indisunique AND NOT x.indisprimary ORDER BY i.relname`,
        );
        const rows: any[] = Array.isArray(result) ? result : (result?.rows ?? []);
        const byName = new Map<string, string[]>();
        for (const row of rows) byName.set(row.name, [...(byName.get(row.name) ?? []), row.col]);
        return [...byName.values()];
      }
      const rows = (await rawQuery(
        `SHOW INDEX FROM \`${table}\` WHERE Non_unique = 0 AND Key_name <> 'PRIMARY'`,
      )) as any[];
      const byName = new Map<string, string[]>();
      for (const row of rows) byName.set(row.Key_name, [...(byName.get(row.Key_name) ?? []), row.Column_name]);
      return [...byName.values()];
    };

    it("creates a unique index on the owning side's join column", async () => {
      expect(await uniqueIndexes(tables.user)).toEqual([["profile_id"]]);
    });

    it("rejects a second owner of the same row", async () => {
      const profile = await conn.em.save(Profile, { bio: "hi" });
      await conn.em.save(User, { name: "alice", profile });
      await conn.em.save(User, { name: "nobody-1", profile: null });
      await conn.em.save(User, { name: "nobody-2", profile: null });

      await expect(conn.em.save(User, { name: "bob", profile })).rejects.toMatchObject({
        code: OrmErrorCode.UNIQUE_VIOLATION,
      });
    });

    it("creates no index with unique: false", async () => {
      expect(await uniqueIndexes(tables.holder)).toEqual([]);

      const card = await conn.em.save(Card, { label: "c" });
      await conn.em.save(Holder, { name: "first", card });
      await conn.em.save(Holder, { name: "second", card });
      expect(await conn.em.count(Holder)).toBe(2);
    });
  },
);
