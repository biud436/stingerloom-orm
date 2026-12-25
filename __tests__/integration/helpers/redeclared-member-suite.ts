/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * A subclass that declares an inherited column, computed column, index or
 * relation again. Its declaration replaces the inherited one.
 *
 * Both were kept: CREATE TABLE and INSERT named the column twice, and under
 * another column name the table got the old column as well.
 */
import "reflect-metadata";
import {
  Column,
  ComputedColumn,
  DiscriminatorValue,
  Entity,
  Index,
  Inheritance,
  ManyToOne,
  OneToMany,
  OneToOne,
  PrimaryColumn,
  RelationColumn,
} from "../../../src";
import { ENTITY_TOKEN } from "../../../src/decorators/Entity";
import { createTestConnection, type TestConnectionResult } from "./test-connection";

type Strategy = "none" | "SINGLE_TABLE" | "JOINED" | "TABLE_PER_CLASS";

const TABLES = ["rm_note", "rm_player", "rm_member", "rm_badge", "rm_club"];

export function defineRedeclaredMemberSuite(label: string, options: () => object): void {
  describe(`[Integration/${label}] members declared again by a subclass`, () => {
    let conn: TestConnectionResult | undefined;
    let em: any;
    let e: ReturnType<typeof declare>;

    /** `name` keeps its column name, or takes `columnName`. */
    function declare(strategy: Strategy, columnName?: string) {
      @Entity({ name: "rm_club" })
      class Club {
        @PrimaryColumn({ type: "int" }) id!: number;
      }
      @Entity({ name: "rm_badge" })
      class Badge {
        @PrimaryColumn({ type: "int" }) id!: number;
      }
      class Member {
        @PrimaryColumn({ type: "int" }) id!: number;
        @Index() @Column({ type: "varchar", length: 20 }) name!: string;
        @ComputedColumn({ expression: "id + 1", type: "int" } as any) next!: number;
        @RelationColumn({ name: "club_id" })
        @ManyToOne(() => Club, (c: any) => c.id, { nullable: true } as any) club!: any;
        @RelationColumn({ name: "badge_id" })
        @OneToOne(() => Badge) badge!: any;
        @OneToMany(() => Note, { mappedBy: "member" }) notes!: any[];
      }
      class Player extends Member {
        @Index() @Column({ type: "varchar", length: 50, name: columnName } as any) declare name: string;
        @ComputedColumn({ expression: "id + 10", type: "int" } as any) declare next: number;
        @RelationColumn({ name: "club_id" })
        @ManyToOne(() => Club, (c: any) => c.id, { nullable: true, eager: true } as any) declare club: any;
        @RelationColumn({ name: "badge_id" })
        @OneToOne(() => Badge, { eager: true } as any) declare badge: any;
        @OneToMany(() => Note, { mappedBy: "member", cascade: ["insert"] } as any) declare notes: any[];
        @Column({ type: "int", nullable: true }) score!: number;
      }
      if (strategy !== "none") {
        Inheritance({ strategy })(Member);
        Entity({ name: "rm_member" })(Member);
        DiscriminatorValue("player")(Player);
      }
      if (strategy === "SINGLE_TABLE") Entity()(Player);
      else Entity({ name: "rm_player" })(Player);
      @Entity({ name: "rm_note" })
      class Note {
        @PrimaryColumn({ type: "int" }) id!: number;
        @RelationColumn({ name: "member_id" })
        @ManyToOne(() => (strategy === "none" || strategy === "TABLE_PER_CLASS" ? Player : Member) as any, (m: any) => m.notes, { nullable: true } as any) member!: any;
      }
      return { Club, Badge, Note, Player, ...(strategy === "none" ? {} : { Member }) };
    }

    async function boot(strategy: Strategy, columnName?: string) {
      conn = await createTestConnection(
        { ...options(), synchronize: { mode: true, continueOnError: false }, logging: false } as any,
        () => {
          e = declare(strategy, columnName);
          return { entities: Object.values(e) as any[] };
        },
      );
      em = conn.em;
      await em.save(e.Club, { id: 7 });
      await em.save(e.Badge, { id: 8 });
    }

    const drop = async () => {
      for (const table of TABLES) await em.query(`DROP TABLE IF EXISTS ${table}`);
    };

    /** The table with a column of that name, whatever its case. */
    const hasColumn = (table: string, column: string): Promise<boolean> =>
      em.query(`SELECT ${column} FROM ${table} WHERE 1 = 0`).then(() => true, () => false);

    afterEach(async () => {
      if (conn) await drop();
      await conn?.cleanup();
      conn = undefined;
    });

    it.each<Strategy>(["none", "SINGLE_TABLE", "JOINED", "TABLE_PER_CLASS"])("saves and reads rows, %s", async (strategy) => {
      await boot(strategy);
      await em.save(e.Player, { id: 1, name: "ann", club: { id: 7 }, badge: { id: 8 }, notes: [{ id: 3 }] });
      await em.save(e.Player, { id: 1, name: "bea" });
      // `eager` and `cascade` are options of the second declaration alone.
      const [row] = await em.find(e.Player, { where: { name: "bea" }, relations: ["notes"] });
      expect(row).toMatchObject({ id: 1, name: "bea", club: { id: 7 }, badge: { id: 8 }, notes: [{ id: 3 }] });
      if (e.Member) expect(await em.find(e.Member)).toMatchObject([{ id: 1, name: "bea" }]);
    });

    it("creates the column of the second declaration alone", async () => {
      await boot("none", "full_name");
      expect(await hasColumn("rm_player", "full_name")).toBe(true);
      expect(await hasColumn("rm_player", "name")).toBe(false);
      const name = "a".repeat(50);
      await em.save(e.Player, { id: 1, name });
      expect(await em.find(e.Player, { where: { name } })).toMatchObject([{ name, next: 11 }]);
    });

    it.each<Strategy>(["SINGLE_TABLE", "JOINED", "TABLE_PER_CLASS"])("keeps the column name of the root, %s", async (strategy) => {
      await boot(strategy, "full_name");
      const own = strategy === "TABLE_PER_CLASS" ? "rm_player" : "rm_member";
      // A computed column of a shared table has the expression of the root.
      const next = strategy === "TABLE_PER_CLASS" ? 12 : 3;
      expect(await hasColumn(own, "name")).toBe(true);
      expect(await hasColumn(own, "full_name")).toBe(false);
      await em.save(e.Member, { id: 1, name: "ann" });
      await em.save(e.Player, { id: 2, name: "bea", score: 3 });
      expect(await em.find(e.Member, { where: { name: "bea" } })).toMatchObject([{ id: 2, name: "bea", next }]);
      expect(await em.find(e.Player, { where: { name: "bea" } })).toMatchObject([{ id: 2, score: 3 }]);
      await em.delete(e.Player, { name: "bea" });
      expect(await em.find(e.Member)).toMatchObject([{ id: 1, name: "ann", next: 2 }]);
    });

    it("keeps the place of the column", () => {
      const { Player } = declare("none");
      const { columns } = Reflect.getMetadata(ENTITY_TOKEN, Player);
      expect(columns.map((c: any) => c.propertyKey).slice(0, 2)).toEqual(["id", "name"]);
      expect(columns.filter((c: any) => c.propertyKey === "name")).toHaveLength(1);
    });
  });
}
