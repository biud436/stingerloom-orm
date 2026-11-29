/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * MySQL / MariaDB name no conflict target: `ON DUPLICATE KEY UPDATE` and
 * `INSERT IGNORE` react to a duplicate on any unique key. A row that
 * duplicates a unique key other than the conflict target updates (or is
 * skipped in favour of) the row that holds it, where PostgreSQL rejects it.
 * The ORM keeps each database's behaviour and warns once per entity class
 * on MySQL / MariaDB.
 */
import "reflect-metadata";
import {
  createTestConnection,
  dropTestTable,
  rawQuery,
  type TestConnectionResult,
} from "./helpers/test-connection";
import { getTestDrivers, type TestDriverConfig } from "./helpers/driver-config";
import { Entity, Column, PrimaryGeneratedColumn, UniqueIndex } from "../../src";
import { OrmErrorCode } from "../../src/errors/OrmErrorCode";
import { Logger } from "../../src/utils/Logger";

describe.each(getTestDrivers())(
  "[Integration] $label: an upsert row that duplicates another unique key",
  ({ type, options }: TestDriverConfig) => {
    const table = `umc_member_${String(Date.now()).slice(-7)}`;
    const mysql = type === "mysql";
    let conn: TestConnectionResult;
    let warnings: string[] = [];
    let Member: any;

    beforeAll(async () => {
      // Declared in the factory: createTestConnection resets the metadata first.
      conn = await createTestConnection(
        { logging: false, ...options, synchronize: true } as any,
        () => {
          @Entity({ name: table })
          @UniqueIndex(["slug"])
          @UniqueIndex(["email"])
          class UmcMember {
            @PrimaryGeneratedColumn() id!: number;
            @Column({ type: "varchar", length: 40 }) slug!: string;
            @Column({ type: "varchar", length: 40 }) email!: string;
            @Column({ type: "varchar", length: 40 }) name!: string;
          }
          Member = UmcMember;
          return { entities: [UmcMember] };
        },
      );
    }, 60000);

    beforeEach(async () => {
      warnings = [];
      Logger.setOutput((message) => {
        if (message.includes("WARN")) warnings.push(message);
      });
      await rawQuery(`DELETE FROM ${mysql ? `\`${table}\`` : `"${table}"`}`);
      await conn.em.save(Member, { slug: "a", email: "x@example.com", name: "first" });
    });

    afterEach(() => {
      Logger.reset();
    });

    afterAll(async () => {
      await dropTestTable(table);
      await conn.cleanup();
    }, 30000);

    const rows = async () =>
      (await conn.em.find(Member, { orderBy: { id: "ASC" } } as any)).map((m: any) => ({
        slug: m.slug,
        email: m.email,
        name: m.name,
      }));

    it("upsert() on another key's duplicate: MySQL updates that row and warns, PostgreSQL rejects it", async () => {
      const call = () =>
        conn.em.upsert(Member, { slug: "b", email: "x@example.com", name: "second" }, ["slug"]);

      if (mysql) {
        await call();
        expect(await rows()).toEqual([{ slug: "a", email: "x@example.com", name: "second" }]);
        expect(warnings).toHaveLength(1);
        expect(warnings[0]).toContain("targets (slug)");
        expect(warnings[0]).toContain("(email)");
      } else {
        await expect(call()).rejects.toMatchObject({ code: OrmErrorCode.UNIQUE_VIOLATION });
        expect(warnings).toEqual([]);
      }
    });

    it("warns once per entity class", async () => {
      await conn.em.upsert(Member, { slug: "a", email: "x@example.com", name: "again" }, ["slug"]);
      await conn.em.batchUpsert(Member, [{ slug: "c", email: "c@example.com", name: "c" }], ["slug"]);
      await conn.em.insertIgnore(Member, { slug: "d", email: "d@example.com", name: "d" }, ["slug"]);

      // The first test already warned on MySQL; PostgreSQL never does.
      expect(warnings).toEqual([]);
    });
  },
);

const mysqlDrivers = getTestDrivers().filter((d) => d.type === "mysql");
const describeMySql =
  mysqlDrivers.length > 0 ? describe.each(mysqlDrivers) : describe.skip.each([{} as TestDriverConfig]);

describeMySql(
  "[Integration] $label: insertIgnore() and the conflict target",
  ({ options }: TestDriverConfig) => {
    const table = `umc_tag_${String(Date.now()).slice(-7)}`;
    let conn: TestConnectionResult;
    const warnings: string[] = [];
    let Tag: any;

    beforeAll(async () => {
      conn = await createTestConnection(
        { logging: false, ...options, synchronize: true } as any,
        () => {
          @Entity({ name: table })
          @UniqueIndex(["slug"])
          @UniqueIndex(["label"])
          class UmcTag {
            @PrimaryGeneratedColumn() id!: number;
            @Column({ type: "varchar", length: 40 }) slug!: string;
            @Column({ type: "varchar", length: 40 }) label!: string;
          }
          Tag = UmcTag;
          return { entities: [UmcTag] };
        },
      );
    }, 60000);

    afterAll(async () => {
      Logger.reset();
      await dropTestTable(table);
      await conn.cleanup();
    }, 30000);

    it("skips a row that duplicates another key, and warns", async () => {
      Logger.setOutput((message) => {
        if (message.includes("WARN")) warnings.push(message);
      });
      await conn.em.save(Tag, { slug: "a", label: "A" });

      const result = await conn.em.insertIgnore(Tag, { slug: "b", label: "A" }, ["slug"]);

      expect(result).toEqual({ affected: 0 });
      expect(await conn.em.count(Tag)).toBe(1);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("insertIgnore()");
      expect(warnings[0]).toContain("(label)");
    });
  },
);
