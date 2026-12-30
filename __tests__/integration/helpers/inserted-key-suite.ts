/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * What save() returns for a key that the item does not state.
 *
 * Without RETURNING, as on MySQL, the row is read back by its key. A key that
 * a relation gives (a shared primary key), one of a column that is
 * AUTO_INCREMENT without the entity declaring it, and one that a column
 * DEFAULT gives were not known, and the read had no condition: save()
 * returned the first row of the table.
 */
import "reflect-metadata";
import {
  Column,
  DiscriminatorValue,
  Entity,
  Inheritance,
  ManyToOne,
  OneToMany,
  OneToOne,
  PrimaryColumn,
  PrimaryGeneratedColumn,
  RelationColumn,
  bufferPlugin,
} from "../../../src";
import { ColumnTypeRegistry } from "../../../src/core/ColumnTypeRegistry";
import { WriteExecutor } from "../../../src/core/entity-manager/WriteExecutor";
import { Logger } from "../../../src/utils/Logger";
import { createTestConnection } from "./test-connection";

const TABLES = ["ik_link", "ik_profile", "ik_member", "ik_party", "ik_coupon", "ik_stub", "ik_note", "ik_ticket", "ik_pass", "ik_issue", "ik_subscription", "ik_seat", "ik_user"];

function define() {
  @Entity({ name: "ik_user" })
  class User {
    @PrimaryColumn({ type: "int" }) id!: number;
  }

  @Entity({ name: "ik_profile" })
  class Profile {
    @PrimaryColumn({ type: "int", name: "user_id" }) userId!: number;
    @OneToOne(() => User)
    @RelationColumn({ name: "user_id" })
    user!: User;
    @Column({ type: "varchar", length: 20 }) bio!: string;
    @OneToMany(() => Link, { mappedBy: "profile", cascade: ["insert"] })
    links!: Link[];
  }

  @Entity({ name: "ik_link" })
  class Link {
    @PrimaryGeneratedColumn() id!: number;
    @ManyToOne(() => Profile, (profile) => profile.links, { cascade: ["insert"] })
    @RelationColumn({ name: "profile_id" })
    profile!: Profile;
    @Column({ type: "varchar", length: 20 }) url!: string;
  }

  /** A JOINED child whose key a relation gives. */
  @Entity({ name: "ik_party" })
  @Inheritance({ strategy: "JOINED" })
  class Party {
    @PrimaryColumn({ type: "int" }) id!: number;
    @OneToOne(() => User)
    @RelationColumn({ name: "id" })
    user!: User;
  }
  @Entity({ name: "ik_member" })
  @DiscriminatorValue("member")
  class Member extends Party {
    @Column({ type: "varchar", length: 20 }) level!: string;
  }

  /** A key that only the database knows. */
  @Entity({ name: "ik_coupon" })
  class Coupon {
    @PrimaryColumn({ type: "int" }) region!: number;
    @PrimaryColumn({ type: "varchar", length: 20, default: "zz" }) code!: string;
    @Column({ type: "varchar", length: 20 }) label!: string;
  }

  @Entity({ name: "ik_ticket" })
  class Ticket {
    @PrimaryColumn({ type: "varchar", length: 20, default: "t9" }) id!: string;
    @OneToMany(() => Stub, { mappedBy: "ticket", cascade: ["insert"] })
    stubs!: Stub[];
  }
  @Entity({ name: "ik_stub" })
  class Stub {
    @PrimaryGeneratedColumn() id!: number;
    @ManyToOne(() => Ticket, (ticket) => ticket.stubs)
    @RelationColumn({ name: "ticket_id", nullable: true })
    ticket!: Ticket | null;
  }
  @Entity({ name: "ik_note" })
  class Note {
    @PrimaryGeneratedColumn() id!: number;
    @ManyToOne(() => Ticket, () => undefined, { cascade: ["insert"] })
    @RelationColumn({ name: "ticket_id", nullable: true })
    ticket!: Ticket | null;
  }

  /** A shared key next to a part that only the database knows. */
  @Entity({ name: "ik_pass" })
  class Pass {
    @PrimaryColumn({ type: "int", name: "user_id" }) userId!: number;
    @PrimaryColumn({ type: "varchar", length: 20, default: "day" }) kind!: string;
    @ManyToOne(() => User, () => undefined)
    @RelationColumn({ name: "user_id" })
    user!: User;
  }

  @Entity({ name: "ik_subscription" })
  class Subscription {
    @PrimaryColumn({ type: "varchar", length: 20 }) kind!: string;
    @PrimaryColumn({ type: "int", name: "user_id" }) userId!: number;
    @ManyToOne(() => User, () => undefined)
    @RelationColumn({ name: "user_id" })
    user!: User;
  }

  @Entity({ name: "ik_issue" })
  class Issue {
    @PrimaryGeneratedColumn() id!: number;
    @ManyToOne(() => Subscription, () => undefined, { cascade: ["insert"] })
    @RelationColumn([
      { name: "sub_kind", referencedColumn: "kind" },
      { name: "sub_user", referencedColumn: "userId" },
    ])
    subscription!: Subscription;
  }

  /** As in a table partitioned by date. SQLite has no such key. */
  @Entity({ name: "ik_event" })
  class Event {
    @PrimaryGeneratedColumn() id!: number;
    @PrimaryColumn({ type: "datetime", default: "(CURRENT_TIMESTAMP)" }) at!: Date;
    @Column({ type: "varchar", length: 20 }) label!: string;
  }

  @Entity({ name: "ik_seat" })
  class Seat {
    @PrimaryColumn({ type: "smallint" }) id!: number;
    @Column({ type: "varchar", length: 20 }) label!: string;
  }

  return { User, Profile, Link, Party, Member, Coupon, Ticket, Stub, Note, Pass, Subscription, Issue, Event, Seat };
}

export function defineInsertedKeySuite(
  label: string,
  type: string,
  options: () => Record<string, any>,
): void {
  const isMySql = type === "mysql" || type === "mariadb";
  const tables = isMySql ? [...TABLES, "ik_event"] : TABLES;

  // PostgreSQL always has RETURNING. MySQL has none, and neither do older
  // versions of MariaDB and SQLite.
  const servers =
    type === "postgres"
      ? ["with RETURNING"]
      : type === "mysql"
        ? ["without RETURNING"]
        : ["with RETURNING", "without RETURNING"];

  describe.each(servers)(`[Integration][${label}] the row save() returns, %s`, (server) => {
    let conn: Awaited<ReturnType<typeof createTestConnection>>;
    let em: any;
    let e: ReturnType<typeof define>;
    let lines: string[];

    beforeAll(async () => {
      ColumnTypeRegistry.getInstance().register("smallint", { mysql: "SMALLINT", postgres: "SMALLINT", sqlite: "INTEGER" });
      conn = await createTestConnection({ ...options(), synchronize: true, logging: false }, () => {
        e = define();
        return { entities: Object.values(e).filter((entity) => isMySql || entity !== e.Event) };
      });
      em = conn.em;
      em.extend(bufferPlugin());
    }, 60000);
    afterAll(async () => {
      for (const table of tables) await em.query(`DROP TABLE IF EXISTS ${table}`);
      await conn.cleanup();
    }, 60000);

    beforeEach(async () => {
      if (server === "without RETURNING") {
        jest.spyOn(WriteExecutor.prototype as any, "supportsInsertReturning").mockReturnValue(false);
      }
      lines = [];
      Logger.setOutput((line) => lines.push(line));
      for (const table of tables) await em.query(`DELETE FROM ${table}`);
      for (const id of [1, 2, 3]) await em.save(e.User, { id });
    }, 60000);
    afterEach(() => {
      Logger.reset();
      jest.restoreAllMocks();
    });

    it("is the saved one when a relation gives the key", async () => {
      const [ann, bob, cat] = await em.find(e.User, { orderBy: { id: "ASC" } });
      await em.save(e.Profile, { user: ann, bio: "ann" });

      const item: any = { user: bob, bio: "bob" };
      expect(await em.save(e.Profile, item)).toMatchObject({ userId: 2, bio: "bob" });
      if (server === "with RETURNING") expect(item.userId).toBe(2);
      expect(await em.saveMany(e.Profile, [{ user: cat, bio: "cat" }])).toMatchObject([{ userId: 3, bio: "cat" }]);
    }, 60000);

    it("is the one of the relation when the item states another key", async () => {
      const ann = await em.save(e.Profile, { user: { id: 1 }, bio: "ann" });
      const saved = await em.save(e.Profile, { userId: 5, user: { id: 2 }, bio: "bob", links: [{ url: "x" }] });
      expect([ann, saved]).toMatchObject([{ userId: 1, bio: "ann" }, { userId: 2, bio: "bob" }]);
      expect(await em.query("SELECT profile_id FROM ik_link")).toEqual([{ profile_id: 2 }]);
    }, 60000);

    it("is the saved one for a JOINED child whose key a relation gives", async () => {
      await em.save(e.Member, { user: { id: 1 }, level: "a" });
      const item: any = { user: { id: 2 }, level: "b" };
      expect(await em.save(e.Member, item)).toMatchObject({ level: "b" });
      if (server === "with RETURNING") expect(item.id).toBe(2);
    }, 60000);

    it("gives its key to the rows it cascades to", async () => {
      await em.save(e.Profile, { user: { id: 1 }, bio: "ann" });
      await em.save(e.Profile, { user: { id: 2 }, bio: "bob", links: [{ url: "x" }] });
      expect(await em.query("SELECT profile_id, url FROM ik_link")).toEqual([{ profile_id: 2, url: "x" }]);
    }, 60000);

    it("gives its key to the row that is saved with it", async () => {
      await em.save(e.Profile, { user: { id: 1 }, bio: "ann" });
      await em.save(e.Link, { url: "x", profile: { user: { id: 2 }, bio: "bob" } });
      expect(await em.query("SELECT profile_id FROM ik_link")).toEqual([{ profile_id: 2 }]);

      await em.save(e.Issue, { subscription: { kind: "day", user: { id: 2 } } });
      expect(await em.query("SELECT sub_kind, sub_user FROM ik_issue")).toEqual([{ sub_kind: "day", sub_user: 2 }]);
    }, 60000);

    it("is the one a buffer keeps", async () => {
      await em.save(e.Profile, { user: { id: 1 }, bio: "ann" });
      const buf = em.buffer();
      const profile = Object.assign(new e.Profile(), { user: { id: 2 }, bio: "bob" });
      buf.persist(profile);
      await buf.flush();
      expect(profile).toMatchObject({ userId: 2, bio: "bob" });
      profile.bio = "new";
      buf.persist(profile);
      await buf.flush();
      expect(await em.query("SELECT user_id, bio FROM ik_profile ORDER BY user_id")).toEqual([
        { user_id: 1, bio: "ann" },
        { user_id: 2, bio: "new" },
      ]);
    }, 60000);

    it("has the saved values, and not another row's, when only the database knows the key", async () => {
      await em.save(e.Coupon, { region: 1, code: "a", label: "first" });
      const saved = await em.save(e.Coupon, { region: 1, label: "second" });

      expect(saved).toBeInstanceOf(e.Coupon);
      if (server === "with RETURNING") {
        expect(saved).toEqual({ region: 1, code: "zz", label: "second" });
        expect(lines.filter((line) => line.includes("does not report it"))).toEqual([]);
      } else {
        expect(saved).toEqual({ region: 1, label: "second" });
        await em.query("DELETE FROM ik_coupon WHERE code = 'zz'");
        expect(await em.save(e.Coupon, { region: 1, label: "third" })).toEqual({ region: 1, label: "third" });
        expect(lines.filter((line) => /save\(Coupon\) stored a row whose code .* does not report it/.test(line))).toHaveLength(1);
      }
    }, 60000);

    it("is found by the known part of a key when that part is enough", async () => {
      expect(await em.save(e.Pass, { user: { id: 2 } })).toMatchObject({ userId: 2, kind: "day" });
      await em.save(e.Pass, { user: { id: 3 }, kind: "week" });
      const saved = await em.save(e.Pass, { user: { id: 3 } });
      expect(saved).toMatchObject(server === "with RETURNING" ? { userId: 3, kind: "day" } : { userId: 3 });
      expect(saved.kind).not.toBe("week");
    }, 60000);

    it("is a new one when an object is saved again for another relation", async () => {
      const item: any = { kind: "day", user: { id: 1 } };
      await em.save(e.Subscription, item);
      item.user = { id: 2 };
      expect(await em.save(e.Subscription, item)).toMatchObject({ kind: "day", userId: 2 });
      expect(await em.query("SELECT kind, user_id FROM ik_subscription ORDER BY user_id")).toEqual([
        { kind: "day", user_id: 1 },
        { kind: "day", user_id: 2 },
      ]);
    }, 60000);

    if (server === "without RETURNING") {
      it("is a new one too when the relation gives the whole key", async () => {
        for (const [Entity, values, table, column] of [
          [e.Profile, { bio: "x" }, "ik_profile", "user_id"],
          [e.Member, { level: "x" }, "ik_member", "id"],
        ] as const) {
          const item: any = { ...values, user: { id: 1 } };
          await em.save(Entity, item);
          item.user = { id: 2 };
          expect(await em.save(Entity, item)).toMatchObject(values);
          expect(await em.query(`SELECT ${column} AS k FROM ${table} ORDER BY ${column}`)).toEqual([{ k: 1 }, { k: 2 }]);
        }
      }, 60000);
    }

    it("is the saved one for an object that cannot be changed", async () => {
      const member = await em.save(e.Member, Object.freeze({ id: 2, user: { id: 2 }, level: "b" }));
      expect(member).toMatchObject({ level: "b" });
      const saved = await em.save(e.Profile, Object.freeze({ userId: 2, user: { id: 2 }, bio: "bob" }));
      expect(saved).toMatchObject({ userId: 2, bio: "bob" });
    }, 60000);

    it.each([
      ["save() to the children", "stub", /Cannot cascade Ticket\.stubs/, () => em.save(e.Ticket, { stubs: [{}] })],
      ["save() to the parent", "note", /Cannot cascade Note\.ticket/, () => em.save(e.Note, { ticket: {} })],
      ["a flush to the children", "stub", /Cannot cascade Ticket\.stubs/, async () => {
        const buf = em.buffer({ cascade: { insert: true, update: true } });
        buf.persist(Object.assign(new e.Ticket(), { stubs: [new e.Stub()] }));
        await buf.flush();
      }],
    ])("refuses a cascade that would lose the key: %s", async (_, table, message, write) => {
      const written = write();
      if (server === "with RETURNING") {
        await written;
        expect(await em.query(`SELECT ticket_id FROM ik_${table}`)).toEqual([{ ticket_id: "t9" }]);
      } else {
        await expect(written).rejects.toThrow(message);
        expect(await em.query("SELECT id FROM ik_ticket")).toEqual([]);
        expect(await em.query(`SELECT id FROM ik_${table}`)).toEqual([]);
      }
    }, 60000);

    it("is tracked by a flush, which writes nothing when the key stays unknown", async () => {
      const buf = em.buffer();
      const ticket = new e.Ticket();
      buf.persist(ticket);
      if (server === "with RETURNING") {
        await buf.flush();
        expect(buf.tracked()).toEqual([ticket]);
      } else {
        await expect(buf.flush()).rejects.toMatchObject({ code: "ORM_PRIMARY_KEY_NOT_FOUND" });
        expect(await em.query("SELECT id FROM ik_ticket")).toEqual([]);
      }
    }, 60000);

    if (isMySql) {
      it("is the saved one for an AUTO_INCREMENT column the entity does not declare as one", async () => {
        await em.query("ALTER TABLE ik_seat MODIFY COLUMN id SMALLINT NOT NULL AUTO_INCREMENT");
        const [one, two] = [await em.save(e.Seat, { label: "x" }), await em.save(e.Seat, { label: "y" })];
        expect([one.label, two.label]).toEqual(["x", "y"]);
        expect(two.id).toBe(one.id + 1);
      }, 60000);

      it("is the saved one when a second key column is rounded or has a DEFAULT", async () => {
        const saved = await em.save(e.Event, { at: new Date("2026-01-02T03:04:05.678Z"), label: "x" });
        expect(saved).toMatchObject({ label: "x" });
        expect(saved.id).toBeGreaterThan(0);
        const defaulted = await em.save(e.Event, { label: "y" });
        expect(defaulted).toMatchObject({ id: saved.id + 1, label: "y" });
        expect(defaulted.at).toBeInstanceOf(Date);
      }, 60000);

      it("does not take the insert id of another column for the key", async () => {
        await em.query("ALTER TABLE ik_ticket ADD COLUMN seq INT NOT NULL AUTO_INCREMENT UNIQUE");
        const saved = await em.save(e.Ticket, {});
        expect(saved.id).toBe(server === "with RETURNING" ? "t9" : undefined);
        await em.query("ALTER TABLE ik_ticket DROP COLUMN seq");
      }, 60000);
    }
  });
}
