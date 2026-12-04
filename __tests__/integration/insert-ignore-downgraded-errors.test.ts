/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * The ORM's skip-on-conflict writes skip a duplicate key and nothing else.
 *
 * MySQL / MariaDB have no `DO NOTHING`, so `insertIgnore()`,
 * `createInsertBuilder().doNothing()` and `attachRelation()` send
 * `INSERT IGNORE` — which turns every error in the statement into a warning,
 * not just the duplicate key: a NULL in a NOT NULL column is stored as the
 * column's implicit default, an over-long string is cut, and a row whose
 * foreign key points nowhere is dropped. The ORM reads the statement's
 * warnings and refuses the write when one is anything but a duplicate key,
 * so these calls fail on MySQL / MariaDB as they do on PostgreSQL.
 */
import "reflect-metadata";
import {
  createTestConnection,
  dropTestTable,
  rawQuery,
  type TestConnectionResult,
} from "./helpers/test-connection";
import { getTestDrivers, type TestDriverConfig } from "./helpers/driver-config";
import {
  Entity,
  Column,
  PrimaryGeneratedColumn,
  UniqueIndex,
  ManyToMany,
  ManyToOne,
  RelationColumn,
} from "../../src";
import { OrmErrorCode } from "../../src/errors/OrmErrorCode";
import { ForeignKeyViolationError } from "../../src/errors/ForeignKeyViolationError";

describe.each(getTestDrivers())(
  "[Integration] $label: skip-on-conflict writes skip only a duplicate key",
  ({ type, options }: TestDriverConfig) => {
    const suffix = String(Date.now()).slice(-7);
    const TABLES = {
      pivot: `igd_owner_tag_${suffix}`,
      item: `igd_item_${suffix}`,
      owner: `igd_owner_${suffix}`,
      tag: `igd_tag_${suffix}`,
    };
    const mysql = type === "mysql";
    let conn: TestConnectionResult;
    let Owner: any;
    let Tag: any;
    let Item: any;
    let owner: any;

    beforeAll(async () => {
      // Declared in the factory: createTestConnection resets the metadata first.
      conn = await createTestConnection(
        { logging: false, ...options, synchronize: true } as any,
        () => {
          @Entity({ name: TABLES.tag })
          class IgdTag {
            @PrimaryGeneratedColumn() id!: number;
            @Column({ type: "varchar", length: 20 }) name!: string;
          }

          @Entity({ name: TABLES.owner })
          class IgdOwner {
            @PrimaryGeneratedColumn() id!: number;
            @Column({ type: "varchar", length: 20 }) name!: string;
            @ManyToMany(() => IgdTag, {
              joinTable: { name: TABLES.pivot, joinColumn: "owner_id", inverseJoinColumn: "tag_id" },
            })
            tags!: IgdTag[];
          }

          @Entity({ name: TABLES.item })
          @UniqueIndex(["code"])
          class IgdItem {
            @PrimaryGeneratedColumn() id!: number;
            @Column({ type: "varchar", length: 5 }) code!: string;
            @Column({ type: "varchar", length: 20 }) label!: string;

            @ManyToOne(() => IgdOwner, () => undefined)
            @RelationColumn({ name: "owner_id" })
            owner!: IgdOwner;
          }

          Owner = IgdOwner;
          Tag = IgdTag;
          Item = IgdItem;
          return { entities: [IgdOwner, IgdTag, IgdItem] };
        },
      );
    }, 60000);

    beforeEach(async () => {
      const q = (t: string) => (mysql ? `\`${t}\`` : `"${t}"`);
      await rawQuery(`DELETE FROM ${q(TABLES.pivot)}`);
      await rawQuery(`DELETE FROM ${q(TABLES.item)}`);
      await rawQuery(`DELETE FROM ${q(TABLES.owner)}`);
      await rawQuery(`DELETE FROM ${q(TABLES.tag)}`);
      owner = await conn.em.save(Owner, { name: "owner" });
      await conn.em.save(Item, { code: "a", label: "first", owner });
    });

    afterAll(async () => {
      for (const table of Object.values(TABLES)) {
        try {
          await dropTestTable(table);
        } catch {
          // ignore
        }
      }
      await conn.cleanup();
    }, 30000);

    const codes = async () =>
      (await conn.em.find(Item, { orderBy: { id: "ASC" } } as any)).map((i: any) => i.code);

    describe("insertIgnore()", () => {
      it("skips a row that duplicates a unique key", async () => {
        const result = await conn.em.insertIgnore(
          Item,
          { code: "a", label: "second", owner } as any,
          ["code"],
        );

        expect(result).toEqual({ affected: 0 });
        expect(await codes()).toEqual(["a"]);
      });

      it("refuses a NULL in a NOT NULL column instead of storing the implicit default", async () => {
        const call = conn.em.insertIgnore(Item, { code: "b", label: null, owner } as any, ["code"]);

        if (mysql) {
          await expect(call).rejects.toMatchObject({ code: OrmErrorCode.INVALID_QUERY });
        } else {
          await expect(call).rejects.toThrow();
        }
        expect(await codes()).toEqual(["a"]);
      });

      it("refuses a value too long for its column instead of cutting it", async () => {
        const call = conn.em.insertIgnore(
          Item,
          { code: "toolong", label: "x", owner } as any,
          ["code"],
        );

        if (mysql) {
          await expect(call).rejects.toMatchObject({ code: OrmErrorCode.INVALID_QUERY });
        } else {
          await expect(call).rejects.toThrow();
        }
        expect(await codes()).toEqual(["a"]);
      });

      it("refuses a foreign key that points nowhere instead of dropping the row", async () => {
        const call = conn.em.insertIgnore(
          Item,
          { code: "c", label: "x", owner: { id: owner.id + 1000 } } as any,
          ["code"],
        );

        await expect(call).rejects.toBeInstanceOf(ForeignKeyViolationError);
        expect(await codes()).toEqual(["a"]);
      });
    });

    describe("createInsertBuilder().doNothing()", () => {
      it("skips a row that duplicates a unique key", async () => {
        const result = await conn.em
          .createInsertBuilder(Item)
          .values({ code: "a", label: "second", owner } as any)
          .onConflict(["code"])
          .doNothing()
          .execute();

        expect(result).toEqual({ affected: 0 });
        expect(await codes()).toEqual(["a"]);
      });

      it("refuses a value too long for its column instead of cutting it", async () => {
        const call = conn.em
          .createInsertBuilder(Item)
          .values([
            { code: "b", label: "x", owner },
            { code: "toolong", label: "x", owner },
          ] as any)
          .onConflict(["code"])
          .doNothing()
          .execute();

        if (mysql) {
          await expect(call).rejects.toMatchObject({ code: OrmErrorCode.INVALID_QUERY });
        } else {
          await expect(call).rejects.toThrow();
        }
        expect(await codes()).toEqual(["a"]);
      });
    });

    describe("attachRelation()", () => {
      it("skips a pair that is already linked", async () => {
        const tag: any = await conn.em.save(Tag, { name: "t" });
        await conn.em.attachRelation(Owner, owner.id, "tags", tag.id);

        const again = await conn.em.attachRelation(Owner, owner.id, "tags", tag.id);

        expect(again).toEqual({ affected: 0 });
      });

      it("refuses a related id that does not exist instead of reporting it as linked", async () => {
        const call = conn.em.attachRelation(Owner, owner.id, "tags", 999999);

        await expect(call).rejects.toBeInstanceOf(ForeignKeyViolationError);
      });
    });
  },
);
