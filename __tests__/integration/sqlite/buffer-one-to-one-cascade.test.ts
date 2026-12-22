/**
 * SQLite In-Memory: a write buffer cascades a `@OneToOne` in the order
 * `save()` does, from either side.
 *
 * - The target of an owning side was saved after the row that holds its key:
 *   a required join column, or a target whose key the application chooses,
 *   made the flush fail.
 * - The counterpart on an inverse side was inserted without its key.
 * - A new target or counterpart given to a loaded entity with no change of
 *   its own was dropped, and the flush reported success.
 * - The rows a removal cascaded to stayed in the identity map, so a PK
 *   findOne returned them after they were gone.
 * - Without a cascade, a relation set to a row nothing writes was ignored
 *   when the flush had no other work, instead of being refused.
 */

import "reflect-metadata";
import {
  createTestConnection,
  type TestConnectionResult,
} from "../helpers/test-connection";
import {
  Entity,
  Column,
  PrimaryColumn,
  PrimaryGeneratedColumn,
  ManyToOne,
  OneToMany,
  OneToOne,
  RelationColumn,
  Version,
} from "../../../src";
import { bufferPlugin } from "../../../src/core/plugin/buffer/bufferPlugin";
import type { WriteBuffer } from "../../../src/core/plugin/buffer/WriteBuffer";
import { getScannerInstance } from "../../../src/scanner/ScannerContainer";
import { ColumnScanner } from "../../../src/scanner";

const stamp = Date.now().toString().slice(-7);
const tables = {
  member: `bufo2omember_${stamp}`,
  desk: `bufo2odesk_${stamp}`,
  badge: `bufo2obadge_${stamp}`,
  profile: `bufo2oprofile_${stamp}`,
  avatar: `bufo2oavatar_${stamp}`,
  shelf: `bufo2oshelf_${stamp}`,
  box: `bufo2obox_${stamp}`,
  item: `bufo2oitem_${stamp}`,
};

describe("[Integration] SQLite: write buffer @OneToOne cascade", () => {
  let conn: TestConnectionResult;
  let Member: any;
  let Desk: any;
  let Badge: any;
  let Profile: any;
  let Avatar: any;
  let Shelf: any;
  let Box: any;
  let Item: any;

  beforeAll(async () => {
    conn = await createTestConnection(
      {
        type: "sqlite",
        database: ":memory:",
        synchronize: true,
        logging: false,
        plugins: [bufferPlugin()],
      },
      () => {
        getScannerInstance(ColumnScanner).clear();

        @Entity({ name: tables.member })
        class MemberEntity {
          @PrimaryGeneratedColumn() id!: number;
          @Column() name!: string;
          @Version() version!: number;
          @OneToOne(() => ProfileEntity, { cascade: true })
          @RelationColumn({ name: "profile_id", type: "int", nullable: true })
          profile!: any;
          // The application chooses a badge's key.
          @OneToOne(() => BadgeEntity, { cascade: true })
          @RelationColumn({ name: "badge_code", type: "varchar", nullable: true })
          badge!: any;
          @OneToOne(() => AvatarEntity, { inverseSide: "member", cascade: true })
          avatar!: any;
          // No cascade.
          @ManyToOne(() => DeskEntity, (d) => d.id)
          @RelationColumn({ name: "seat_id", type: "int", nullable: true })
          seat!: any;
        }

        @Entity({ name: tables.desk })
        class DeskEntity {
          @PrimaryGeneratedColumn() id!: number;
          @Column() name!: string;
          // A desk cannot exist without its profile.
          @OneToOne(() => ProfileEntity, { cascade: ["insert"] })
          @RelationColumn({ name: "profile_id", type: "int", nullable: false })
          profile!: any;
        }

        @Entity({ name: tables.badge })
        class BadgeEntity {
          @PrimaryColumn() code!: string;
          @Column() name!: string;
        }

        @Entity({ name: tables.profile })
        class ProfileEntity {
          @PrimaryGeneratedColumn() id!: number;
          @Column() name!: string;
          @OneToOne(() => MemberEntity, { inverseSide: "profile", cascade: ["insert"] })
          member!: any;
        }

        @Entity({ name: tables.avatar })
        class AvatarEntity {
          @PrimaryGeneratedColumn() id!: number;
          @Column() name!: string;
          @Version() version!: number;
          @OneToOne(() => MemberEntity)
          @RelationColumn({ name: "member_id", type: "int", nullable: false })
          member!: any;
        }

        @Entity({ name: tables.shelf })
        class ShelfEntity {
          @PrimaryGeneratedColumn() id!: number;
          @Column() name!: string;
          @OneToMany(() => BoxEntity, { mappedBy: "shelf", cascade: true })
          boxes!: any[];
        }

        @Entity({ name: tables.box })
        class BoxEntity {
          @PrimaryGeneratedColumn() id!: number;
          @Column() name!: string;
          @ManyToOne(() => ShelfEntity, (s) => s.boxes)
          @RelationColumn({ name: "shelf_id", type: "int", nullable: true })
          shelf!: any;
          @OneToMany(() => ItemEntity, { mappedBy: "box", cascade: true })
          items!: any[];
        }

        @Entity({ name: tables.item })
        class ItemEntity {
          @PrimaryGeneratedColumn() id!: number;
          @Column() name!: string;
          @ManyToOne(() => BoxEntity, (b) => b.items)
          @RelationColumn({ name: "box_id", type: "int", nullable: true })
          box!: any;
        }

        Shelf = ShelfEntity;
        Box = BoxEntity;
        Item = ItemEntity;
        Member = MemberEntity;
        Desk = DeskEntity;
        Badge = BadgeEntity;
        Profile = ProfileEntity;
        Avatar = AvatarEntity;
        // Registered with the referencing entities first, so nothing works by
        // registration order alone.
        return {
          entities: [
            MemberEntity, DeskEntity, BadgeEntity, ProfileEntity, AvatarEntity,
            ShelfEntity, BoxEntity, ItemEntity,
          ],
        };
      },
    );
  });

  afterAll(async () => {
    if (conn) await conn.cleanup();
  });

  beforeEach(async () => {
    for (const t of [
      tables.avatar, tables.member, tables.desk, tables.badge, tables.profile,
      tables.item, tables.box, tables.shelf,
    ]) {
      await conn.em.query(`DELETE FROM "${t}"`);
    }
  });

  const make = (Class: any, values: Record<string, unknown>): any =>
    Object.assign(new Class(), values);
  const rows = (table: string, columns: string): Promise<any[]> =>
    conn.em.query(`SELECT ${columns} FROM "${table}" ORDER BY "name"`) as any;
  const members = () => rows(tables.member, `"name", "profile_id", "badge_code"`);
  const avatars = () => rows(tables.avatar, `"name", "version", "member_id"`);
  const load = async (buf: WriteBuffer, values: Record<string, unknown>, relations?: string[]): Promise<any> => {
    const { id } = (await conn.em.save(Member, make(Member, values))) as any;
    return buf.findOne(Member, { where: { id }, relations } as any);
  };
  const nothing = { inserts: 0, updates: 0, deletes: 0 };

  const modes: Array<[string, Record<string, unknown>]> = [
    ["default", {}],
    ["batchInsert + batchUpdate", { batchInsert: true, batchUpdate: true }],
  ];

  describe.each(modes)("%s", (_name, options) => {
    it("inserts the target of a new row first, so its key goes into the INSERT", async () => {
      const buf = conn.em.buffer(options);
      const desks = ["a", "b"].map((name) =>
        make(Desk, { name, profile: make(Profile, { name: `for ${name}` }) }),
      );
      for (const desk of desks) buf.persist(desk);

      const result = await buf.flush();

      expect(await rows(tables.desk, `"name", "profile_id"`)).toEqual([
        { name: "a", profile_id: desks[0].profile.id },
        { name: "b", profile_id: desks[1].profile.id },
      ]);
      expect(result).toEqual({ inserts: 4, updates: 0, deletes: 0 });
      expect(await buf.flush()).toEqual(nothing);
    });

    it("inserts a target whose key the application chooses", async () => {
      const buf = conn.em.buffer(options);
      const loaded = await load(buf, { name: "loaded" });
      loaded.badge = make(Badge, { code: "L", name: "l" });
      buf.persist(make(Member, { name: "new", badge: make(Badge, { code: "N", name: "n" }) }));

      const result = await buf.flush();

      expect(await members()).toEqual([
        { name: "loaded", profile_id: null, badge_code: "L" },
        { name: "new", profile_id: null, badge_code: "N" },
      ]);
      expect(result).toEqual({ inserts: 3, updates: 1, deletes: 0 });
    });

    it("writes a new target given to a loaded entity with no other change", async () => {
      const buf = conn.em.buffer(options);
      const member = await load(buf, { name: "m" });
      const profile = make(Profile, { name: "p" });
      member.profile = profile;

      const result = await buf.flush();

      expect(await members()).toEqual([{ name: "m", profile_id: profile.id, badge_code: null }]);
      expect(result).toEqual({ inserts: 1, updates: 1, deletes: 0 });
      expect(member.version).toBe(2);
      // The target is tracked from here on.
      profile.name = "edited";
      await buf.flush();
      expect(await rows(tables.profile, `"name"`)).toEqual([{ name: "edited" }]);
    });

    it("gives the counterpart on the inverse side the key of the row", async () => {
      const buf = conn.em.buffer(options);
      const loaded = await load(buf, { name: "loaded" });
      loaded.avatar = make(Avatar, { name: "of loaded" });
      const fresh = make(Member, { name: "new", avatar: make(Avatar, { name: "of new" }) });
      buf.persist(fresh);

      const result = await buf.flush();

      expect(await avatars()).toEqual([
        { name: "of loaded", version: 1, member_id: loaded.id },
        { name: "of new", version: 1, member_id: fresh.id },
      ]);
      expect(result).toEqual({ inserts: 3, updates: 0, deletes: 0 });
      expect(fresh.avatar.member).toBe(fresh);
      expect(await buf.flush()).toEqual(nothing);
    });

    it("moves a counterpart to the row it is given to", async () => {
      const buf = conn.em.buffer(options);
      const from = await load(buf, { name: "from", avatar: make(Avatar, { name: "av" }) }, ["avatar"]);
      const to = await load(buf, { name: "to" });
      to.avatar = from.avatar;
      from.avatar = null;

      expect(await buf.flush()).toEqual({ inserts: 0, updates: 1, deletes: 0 });

      expect(await avatars()).toEqual([{ name: "av", version: 2, member_id: to.id }]);
    });

    it.each([
      ["loaded with the entity", ["avatar"]],
      ["loaded lazily", undefined],
    ])("keeps a key changed on the owning side (counterpart %s)", async (_how, relations) => {
      const buf = conn.em.buffer(options);
      const member = await load(buf, { name: "m", avatar: make(Avatar, { name: "av" }) }, relations);
      const other = await load(buf, { name: "other" });
      const avatar = await member.avatar;
      avatar.member = other;
      member.name = "renamed";

      await buf.flush();

      // `member.avatar` still names the avatar, but only as it was loaded.
      expect(await avatars()).toEqual([{ name: "av", version: 2, member_id: other.id }]);
      expect(await buf.flush()).toEqual(nothing);
    });

    it("writes related rows given to persist() as well once", async () => {
      const buf = conn.em.buffer(options);
      const avatar = make(Avatar, { name: "av" });
      const profile = make(Profile, { name: "p" });
      const member = make(Member, { name: "m", avatar, profile });
      buf.persist(avatar).persist(member).persist(profile);
      const loaded = await load(buf, { name: "loaded" });
      const second = make(Avatar, { name: "second" });
      buf.persist(second);
      loaded.avatar = second;

      const result = await buf.flush();

      expect(await members()).toEqual([
        { name: "loaded", profile_id: null, badge_code: null },
        { name: "m", profile_id: profile.id, badge_code: null },
      ]);
      expect(await avatars()).toEqual([
        { name: "av", version: 1, member_id: member.id },
        { name: "second", version: 1, member_id: loaded.id },
      ]);
      expect(result).toEqual({ inserts: 4, updates: 0, deletes: 0 });
    });

    it("writes each row once when both sides point at each other", async () => {
      const buf = conn.em.buffer(options);
      const profile = make(Profile, { name: "p" });
      const avatar = make(Avatar, { name: "av" });
      const member = make(Member, { name: "m", profile, avatar });
      profile.member = member;
      avatar.member = member;
      buf.persist(member);
      const loaded = await load(buf, { name: "loaded" });
      loaded.profile = make(Profile, { name: "q", member: loaded });

      const result = await buf.flush();

      expect(await members()).toEqual([
        { name: "loaded", profile_id: loaded.profile.id, badge_code: null },
        { name: "m", profile_id: profile.id, badge_code: null },
      ]);
      expect(await avatars()).toEqual([{ name: "av", version: 1, member_id: member.id }]);
      expect(result).toEqual({ inserts: 4, updates: 1, deletes: 0 });
      expect([member.version, loaded.version]).toEqual([1, 2]);
    });

    it("gives a member persisted through its profile the profile's key", async () => {
      const buf = conn.em.buffer(options);
      const member = make(Member, { name: "m" });
      const profile = make(Profile, { name: "p", member });
      buf.persist(profile);

      const result = await buf.flush();

      expect(await members()).toEqual([{ name: "m", profile_id: profile.id, badge_code: null }]);
      expect(result).toEqual({ inserts: 2, updates: 0, deletes: 0 });
    });

    it("undoes the cascade when the flush fails, and repeats it on the retry", async () => {
      const buf = conn.em.buffer(options);
      const member = await load(buf, { name: "m" });
      member.profile = make(Profile, { name: "p" });
      member.avatar = make(Avatar, { name: "av" });
      let fail = true;
      buf.onFlushEvent("postUpdate", () => {
        if (fail) throw new Error("injected");
      });

      await expect(buf.flush()).rejects.toThrow("injected");
      expect(member.profile.id).toBeUndefined();
      expect(await rows(tables.profile, `"name"`)).toEqual([]);

      fail = false;
      await buf.flush();
      expect(await members()).toEqual([
        { name: "m", profile_id: member.profile.id, badge_code: null },
      ]);
      expect(await avatars()).toEqual([{ name: "av", version: 1, member_id: member.id }]);
    });
  });

  it("deletes the row that holds the key before its target", async () => {
    const buf = conn.em.buffer({ cascade: false });
    const member = await load(buf, { name: "m", profile: make(Profile, { name: "p" }) }, ["profile"]);
    buf.remove(member.profile);
    buf.remove(member);

    expect(await buf.flush()).toEqual({ inserts: 0, updates: 0, deletes: 2 });
    expect(await members()).toEqual([]);
    expect(await rows(tables.profile, `"name"`)).toEqual([]);
  });

  it("forgets the rows a removal cascaded to", async () => {
    const buf = conn.em.buffer();
    const member = await load(
      buf,
      { name: "m", profile: make(Profile, { name: "p" }), avatar: make(Avatar, { name: "av" }) },
      ["profile", "avatar"],
    );
    const other = await load(buf, { name: "other", avatar: make(Avatar, { name: "kept" }) }, ["avatar"]);
    const { profile, avatar } = member;
    buf.remove(member);

    await buf.flush();

    expect(await avatars()).toEqual([{ name: "kept", version: 1, member_id: other.id }]);
    expect(new Set(buf.tracked())).toEqual(new Set([other, other.avatar]));
    expect(await buf.findOne(Profile, { where: { id: profile.id } } as any)).toBeNull();
    expect(await buf.findOne(Avatar, { where: { id: avatar.id } } as any)).toBeNull();
  });

  it.each<[string, (buf: WriteBuffer, shelf: any) => void]>([
    ["an orphan", (_buf, shelf) => { shelf.boxes = []; }],
    ["a row deleteMany() matched", (buf, shelf) => { buf.deleteMany(Box, { id: shelf.boxes[0].id } as any); }],
  ])("forgets the children deleted with %s", async (_what, remove) => {
    const buf = conn.em.buffer({ orphanRemoval: true });
    const shelf = make(Shelf, {
      name: "s",
      boxes: [make(Box, { name: "b", items: [make(Item, { name: "i" })] })],
    });
    buf.persist(shelf);
    await buf.flush();
    const [box] = shelf.boxes;
    const [item] = box.items;

    remove(buf, shelf);
    await buf.flush();

    expect(await rows(tables.item, `"name"`)).toEqual([]);
    expect(buf.tracked()).toEqual([shelf]);
    expect(await buf.findOne(Item, { where: { id: item.id } } as any)).toBeNull();
  });

  it("leaves the key of a counterpart that was taken off the inverse side", async () => {
    const buf = conn.em.buffer();
    const member = await load(buf, { name: "m", avatar: make(Avatar, { name: "av" }) }, ["avatar"]);
    member.avatar = null;

    expect(await buf.flush()).toEqual(nothing);
    expect(await avatars()).toEqual([{ name: "av", version: 1, member_id: member.id }]);
  });

  it("replaces a counterpart once the previous one has given up the key", async () => {
    const buf = conn.em.buffer();
    // Profile.member is the inverse side; members hold a unique profile_id.
    const profile = make(Profile, { name: "p", member: make(Member, { name: "old" }) });
    buf.persist(profile);
    await buf.flush();
    const old = profile.member;
    profile.member = make(Member, { name: "new" });

    await expect(buf.flush()).rejects.toMatchObject({ code: "ORM_UNIQUE_VIOLATION" });

    old.profile = null;
    await buf.flush();
    expect(await members()).toEqual([
      { name: "new", profile_id: profile.id, badge_code: null },
      { name: "old", profile_id: null, badge_code: null },
    ]);
  });

  it("refuses a relation set to a row nothing writes, with no other work queued", async () => {
    const buf = conn.em.buffer();
    const member = await load(buf, { name: "m" });
    member.seat = make(Desk, { name: "unsaved" });

    await expect(buf.flush()).rejects.toThrow(/seat holds a DeskEntity that this flush does not write/);
  });

  it("auto-flushes a target that cascades, and leaves one that does not to the caller", async () => {
    const buf = conn.em.buffer({ autoFlush: true });
    const member = await load(buf, { name: "m" });
    const desk = make(Desk, { name: "desk", profile: make(Profile, { name: "d" }) });
    member.seat = desk;
    // Not persisted yet: a query must not refuse the relation.
    await buf.find(Profile, {} as any);
    buf.persist(desk);
    await buf.flush();
    expect(await rows(tables.member, `"seat_id"`)).toEqual([{ seat_id: desk.id }]);

    member.profile = make(Profile, { name: "p" });
    const found = await buf.find(Profile, { where: { name: "p" } } as any);

    expect(found).toEqual([member.profile]);
  });

  it("previews the target before the row and the counterpart after it", async () => {
    const buf = conn.em.buffer();
    const loaded = await load(buf, { name: "loaded" });
    loaded.avatar = make(Avatar, { name: "of loaded" });
    loaded.profile = make(Profile, { name: "l" });
    buf.persist(
      make(Member, {
        name: "new",
        profile: make(Profile, { name: "p" }),
        avatar: make(Avatar, { name: "of new" }),
      }),
    );

    const entries = buf.preview();

    expect(entries.map((e) => [e.action, e.entity])).toEqual([
      ["insert", "ProfileEntity"],
      ["update", "MemberEntity"],
      ["insert", "ProfileEntity"],
      ["insert", "MemberEntity"],
      ["insert", "AvatarEntity"],
      ["insert", "AvatarEntity"],
    ]);
    expect(entries[5]).toMatchObject({ data: { name: "of loaded", memberId: loaded.id } });
  });
});
