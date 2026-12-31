/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * What a read gives is what the row holds, so saving it with one change leaves
 * the rest of the row alone; and a relation is read whatever its name.
 */
import "reflect-metadata";
import {
  Column,
  DeletedAt,
  DiscriminatorColumn,
  DiscriminatorValue,
  Entity,
  Inheritance,
  ManyToOne,
  OneToOne,
  PrimaryGeneratedColumn,
} from "../../../src";
import type { DatabaseClientOptions } from "../../../src/core/DatabaseClientOptions";
import { bufferPlugin } from "../../../src/core/plugin/buffer/bufferPlugin";
import { createTestConnection, dropTestTable, type TestConnectionResult } from "./test-connection";

// Dependents first, so the tables can be dropped in this order.
const TABLES = ["rts_flag", "rts_player", "rts_member", "rts_team", "rts_desk", "rts_garage", "rts_van", "rts_vehicle", "rts_category"];

function defineEntities() {
  @Entity({ name: "rts_flag" })
  class Flag {
    @PrimaryGeneratedColumn() id!: number;
    @Column({ type: "boolean", nullable: true }) done!: boolean | null;
    @Column({ type: "varchar", length: 20 }) name!: string;
  }

  @Entity({ name: "rts_team" })
  class Team {
    @PrimaryGeneratedColumn() id!: number;
    @Column({ type: "varchar", length: 20 }) name!: string;
    @DeletedAt() deletedAt!: Date | null;
  }

  @Entity({ name: "rts_player" })
  class Player {
    @PrimaryGeneratedColumn() id!: number;
    @Column({ type: "varchar", length: 20 }) name!: string;
    @Column({ name: "team_id", type: "int", nullable: true }) teamId!: number | null;
    @ManyToOne(() => Team, undefined as any, { joinColumn: "team_id" }) team!: Team | null;
  }

  /** Declares no property for its foreign key. */
  @Entity({ name: "rts_member" })
  class Member {
    @PrimaryGeneratedColumn() id!: number;
    @Column({ type: "varchar", length: 20 }) name!: string;
    @ManyToOne(() => Team, undefined as any, { joinColumn: "team_id" }) team!: Team | null;
  }

  @Entity({ name: "rts_category" })
  class Category {
    @PrimaryGeneratedColumn() id!: number;
    @Column({ type: "varchar", length: 20 }) name!: string;
    @ManyToOne(() => Category, undefined as any, { joinColumn: "parent_id" }) rts_category!: Category | null;
  }

  @Entity({ name: "rts_desk" })
  class Desk {
    @PrimaryGeneratedColumn() id!: number;
    @Column({ type: "varchar", length: 20 }) name!: string;
    @OneToOne(() => Category, { joinColumn: "category_id" }) RTS_DESK!: Category | null;
    @ManyToOne(() => Category, undefined as any, { joinColumn: "other_id" }) RTS_DESK_joined!: Category | null;
  }

  @Entity({ name: "rts_vehicle" })
  @Inheritance({ strategy: "JOINED" })
  @DiscriminatorColumn({ name: "kind", type: "varchar", length: 10 } as any)
  class Vehicle {
    @PrimaryGeneratedColumn() id!: number;
    @Column({ type: "varchar", length: 20 }) name!: string;
    /** Read as if it were a column of the table "rts_van", it would be "id". */
    @ManyToOne(() => Category, undefined as any, { joinColumn: "rts_van_id" }) rts_van!: Category | null;
    @Column({ name: "rts_van_note", type: "varchar", length: 20, nullable: true }) vanNote!: string | null;
  }

  @Entity({ name: "rts_garage" })
  class Garage {
    @PrimaryGeneratedColumn() id!: number;
    @ManyToOne(() => Vehicle, undefined as any, { joinColumn: "vehicle_id" }) vehicle!: Vehicle | null;
  }

  @Entity({ name: "rts_van" })
  @DiscriminatorValue("van")
  class Van extends Vehicle {
    @Column({ type: "int", nullable: true }) seats!: number | null;
    @ManyToOne(() => Category, undefined as any, { joinColumn: "use_id" }) rts_vehicle!: Category | null;
  }

  return { Flag, Team, Player, Member, Category, Desk, Garage, Vehicle, Van };
}

export function defineReadThenSaveSuite(label: string, connection: () => Partial<DatabaseClientOptions>): void {
  describe(`[Integration] ${label}: read a row and save it`, () => {
    let conn: TestConnectionResult;
    let em: any;
    let E: ReturnType<typeof defineEntities>;

    const byId = (id: unknown) => ({ where: { id } });

    beforeAll(async () => {
      conn = await createTestConnection({ ...connection(), synchronize: true, logging: false }, () => {
        E = defineEntities();
        return { entities: Object.values(E) };
      });
      em = conn.em;
      em.extend(bufferPlugin());
    }, 60000);

    afterAll(async () => {
      if (!conn) return;
      for (const table of TABLES) await dropTestTable(table);
      await conn.cleanup();
    }, 60000);

    it("keeps a boolean that is NULL", async () => {
      for (const done of [null, false, true]) {
        const { id } = await em.save(E.Flag, { name: "a", done });
        const flag = await em.findOne(E.Flag, byId(id));
        expect(flag.done).toBe(done);
        expect((await em.find(E.Flag, { ...byId(id), select: ["done"] }))[0].done).toBe(done);

        flag.name = "b";
        await em.save(E.Flag, flag);
        const where = done === null ? { id, done: { isNull: true } } : { id, done };
        expect(await em.findOne(E.Flag, { where })).toMatchObject({ name: "b", done });
      }
    });

    describe("a relation named like a table of the read", () => {
      let root: any;
      let leaf: any;

      beforeAll(async () => {
        root = await em.save(E.Category, { name: "root" });
        leaf = await em.save(E.Category, { name: "leaf", rts_category: root });
      });

      it("loads from the table itself", async () => {
        const found = await em.findOne(E.Category, {
          where: { id: leaf.id, name: "leaf" },
          relations: ["rts_category"],
          orderBy: { name: "ASC" },
        });
        expect(found).toMatchObject({ name: "leaf", rts_category: { id: root.id, name: "root" } });

        const [rows, count] = await em.findAndCount(E.Category, {
          where: { rts_category: { is: { name: "root" } } },
          relations: ["rts_category.rts_category"],
        });
        expect(count).toBe(1);
        expect(rows[0]).toMatchObject({ name: "leaf", rts_category: { name: "root" } });
      });

      it("loads beside a relation that has the name it is joined under", async () => {
        const { id } = await em.save(E.Desk, { name: "d", RTS_DESK: root, RTS_DESK_joined: leaf });
        const desk = await em.findOne(E.Desk, { ...byId(id), relations: ["RTS_DESK", "RTS_DESK_joined"] });
        expect(desk).toMatchObject({ name: "d", RTS_DESK: { name: "root" }, RTS_DESK_joined: { name: "leaf" } });
      });

      it("loads from the tables of a JOINED hierarchy", async () => {
        const { id } = await em.save(E.Van, { name: "v", seats: 3, vanNote: "n", rts_van: root, rts_vehicle: leaf });
        const own = { id, name: "v", seats: 3, vanNote: "n" };

        const van = await em.findOne(E.Van, { ...byId(id), relations: ["rts_van", "rts_vehicle"] });
        expect(van).toMatchObject({ ...own, rts_van: { name: "root" }, rts_vehicle: { name: "leaf" } });
        const vehicle = await em.findOne(E.Vehicle, { ...byId(id), relations: ["rts_van"] });
        expect(vehicle).toBeInstanceOf(E.Van);
        expect(vehicle).toMatchObject({ ...own, rts_van: { name: "root" } });

        // The same rows by the other reads of the root.
        expect(await em.findOne(E.Vehicle, byId(id))).toMatchObject(own);
        const page = await em.findWithCursor(E.Vehicle, { take: 5 });
        expect(page.data).toEqual([expect.objectContaining(own)]);
        expect(await em.createQueryBuilder(E.Vehicle, "v").getMany()).toEqual([expect.objectContaining(own)]);
        await em.save(E.Garage, { vehicle: { id } });
        const [garage] = await em.find(E.Garage, { relations: ["vehicle"] });
        expect(garage.vehicle).toMatchObject(own);
      });
    });

    describe("a write buffer that holds a row whose related row is soft-deleted", () => {
      let team: any;
      let other: any;
      const keyOf = async (type: any, id: unknown) => {
        const row = await em.findOne(type, { ...byId(id), relations: ["team"], withDeleted: true });
        return row.team?.id ?? null;
      };

      beforeAll(async () => {
        team = await em.save(E.Team, { name: "gone" });
        other = await em.save(E.Team, { name: "here" });
        await em.softDelete(E.Team, { id: team.id });
      });

      it.each(["Player", "Member"] as const)("leaves the foreign key of a %s alone", async (name) => {
        const type: any = E[name];
        const { id } = await em.save(type, { name: "a", team: { id: team.id } });
        const buf = em.buffer();
        const row = await buf.findOne(type, { ...byId(id), relations: ["team"] });
        expect(row.team).toBeNull();
        expect(buf.dirty()).toEqual([]);

        row.name = "b";
        await buf.flush();
        await buf.refresh(row);
        row.name = "c";
        await buf.flush();
        expect(await keyOf(type, id)).toBe(team.id);

        // Pointed at another row and cleared, it is a change like any other.
        row.team = await buf.findOne(E.Team, byId(other.id));
        await buf.flush();
        expect(await keyOf(type, id)).toBe(other.id);
        row.team = null;
        await buf.flush();
        expect(await keyOf(type, id)).toBeNull();
      });

      it("clears the key when its property is set to null", async () => {
        const { id } = await em.save(E.Player, { name: "a", team: { id: team.id } });
        const buf = em.buffer();
        const row = await buf.findOne(E.Player, { ...byId(id), relations: ["team"] });
        row.teamId = null;
        await buf.flush();
        expect(await keyOf(E.Player, id)).toBeNull();
      });
    });
  });
}
