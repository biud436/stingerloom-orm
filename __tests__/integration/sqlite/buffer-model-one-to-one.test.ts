/**
 * SQLite In-Memory: model-based consistency check of the WriteBuffer over
 * both sides of a cascading `@OneToOne`.
 *
 * A member references a profile (owning side) and is referenced by an avatar
 * (inverse side). Seeded random sequences load members, rename all three,
 * give members new, moved or loose profiles and avatars, detach them, persist
 * members, profiles and avatars on their own, remove members and flush. After
 * every flush the suite compares the three tables with what the instances
 * state, `@Version` with the number of changes, and the set of instances the
 * buffer tracks. A removed member takes its profile and avatar along, from
 * the tables and from the buffer. Some flushes are made to fail at a random
 * flush event: nothing may change then, and the next flush must still do all
 * the queued work.
 *
 * Replay a failure with `BUFFER_MODEL_SEED=<seed>`; `BUFFER_MODEL_RUNS` and
 * `BUFFER_MODEL_OPS` widen a run locally.
 */

import "reflect-metadata";
import {
  createTestConnection,
  type TestConnectionResult,
} from "../helpers/test-connection";
import {
  Entity,
  Column,
  PrimaryGeneratedColumn,
  OneToOne,
  RelationColumn,
  Version,
} from "../../../src";
import { bufferPlugin } from "../../../src/core/plugin/buffer/bufferPlugin";
import type { WriteBuffer } from "../../../src/core/plugin/buffer/WriteBuffer";
import { getScannerInstance } from "../../../src/scanner/ScannerContainer";
import { ColumnScanner } from "../../../src/scanner";

const OPS_PER_RUN = Number(process.env.BUFFER_MODEL_OPS ?? 40);
const SEEDS = process.env.BUFFER_MODEL_SEED
  ? [Number(process.env.BUFFER_MODEL_SEED)]
  : Array.from({ length: Number(process.env.BUFFER_MODEL_RUNS ?? 30) }, (_, i) => i + 1);

/** mulberry32: a small seeded PRNG, so a failing run can be replayed. */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface MemberHandle {
  obj: any;
  state: "managed" | "new" | "removed";
  profile: any;
  avatar: any;
}

/** A row's columns; `ref` is the join column, for the tables that have one. */
interface Row {
  name: string;
  ref: number | null;
}

const stamp = Date.now().toString().slice(-7);
const tables = {
  member: `bufm1member_${stamp}`,
  profile: `bufm1profile_${stamp}`,
  avatar: `bufm1avatar_${stamp}`,
};
const refColumn = { member: "profile_id", profile: null, avatar: "member_id" } as const;
type Table = keyof typeof tables;
const TABLES: Table[] = ["member", "profile", "avatar"];

describe("[Integration] SQLite: WriteBuffer model-based consistency over @OneToOne", () => {
  let conn: TestConnectionResult;
  let Member: any;
  let Profile: any;
  let Avatar: any;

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

        // Without the unique indexes, so that a swap needs no order.
        @Entity({ name: tables.member })
        class MemberEntity {
          @PrimaryGeneratedColumn() id!: number;
          @Column() name!: string;
          @Version() version!: number;
          @OneToOne(() => ProfileEntity, { cascade: true, unique: false })
          @RelationColumn({ name: "profile_id", type: "int", nullable: true })
          profile!: any;
          @OneToOne(() => AvatarEntity, { inverseSide: "member", cascade: true })
          avatar!: any;
        }

        @Entity({ name: tables.profile })
        class ProfileEntity {
          @PrimaryGeneratedColumn() id!: number;
          @Column() name!: string;
          @Version() version!: number;
        }

        @Entity({ name: tables.avatar })
        class AvatarEntity {
          @PrimaryGeneratedColumn() id!: number;
          @Column() name!: string;
          @Version() version!: number;
          @OneToOne(() => MemberEntity, { unique: false })
          @RelationColumn({ name: "member_id", type: "int", nullable: true })
          member!: any;
        }

        Member = MemberEntity;
        Profile = ProfileEntity;
        Avatar = AvatarEntity;
        return { entities: [MemberEntity, ProfileEntity, AvatarEntity] };
      },
    );
  });

  afterAll(async () => {
    if (conn) await conn.cleanup();
  });

  async function runSequence(bufferOptions: Record<string, unknown>, seed: number): Promise<void> {
    const em = conn.em as any;
    const rand = prng(seed);
    const pick = <T>(items: readonly T[]): T => items[Math.floor(rand() * items.length)];
    const word = (): string => `n${Math.floor(rand() * 1000)}`;
    const make = (Class: any): any => Object.assign(new Class(), { name: word() });

    for (const t of ["avatar", "member", "profile"] as const) {
      await em.query(`DELETE FROM "${tables[t]}"`);
    }
    const buf: WriteBuffer = em.buffer(bufferOptions);
    const trace: string[] = [];
    const fail = (message: string): never => {
      throw new Error(
        `seed ${seed}, options ${JSON.stringify(bufferOptions)}: ${message}\n` +
          `replay with BUFFER_MODEL_SEED=${seed}\n` +
          trace.map((line, i) => `  ${i + 1}. ${line}`).join("\n"),
      );
    };

    // The rows as of the last flush, and what the buffer holds.
    let rows: Record<Table, Map<number, Row>> = { member: new Map(), profile: new Map(), avatar: new Map() };
    let versions: Record<Table, Map<number, number>> = {
      member: new Map(), profile: new Map(), avatar: new Map(),
    };
    let handles: MemberHandle[] = [];
    /** Tracked or queued profiles and avatars. */
    let known: Record<"profile" | "avatar", Set<any>> = { profile: new Set(), avatar: new Set() };
    /** Avatars whose own `member` was set to null since the last flush. */
    let detached = new Set<any>();

    for (let i = 0; i < 4; i++) {
      const profile = rand() < 0.6 ? await em.save(Profile, { name: word() }) : null;
      if (profile) rows.profile.set(profile.id, { name: profile.name, ref: null });
      const member = await em.save(Member, { name: word(), profileId: profile?.id ?? null });
      rows.member.set(member.id, { name: member.name, ref: profile?.id ?? null });
      if (rand() < 0.6) {
        const avatar = await em.save(Avatar, { name: word(), memberId: member.id });
        rows.avatar.set(avatar.id, { name: avatar.name, ref: member.id });
      }
    }

    const live = (): MemberHandle[] => handles.filter((h) => h.state !== "removed");
    const holderOf = (side: "profile" | "avatar", obj: any): MemberHandle | undefined =>
      live().find((h) => h[side] === obj);
    const loose = (side: "profile" | "avatar"): any[] =>
      [...known[side]].filter((obj) => {
        if (holderOf(side, obj)) return false;
        // The row of a removed member still references these.
        return !handles.some(
          (h) =>
            h.state === "removed" &&
            obj.id !== undefined &&
            (side === "profile"
              ? rows.member.get(h.obj.id)?.ref === obj.id
              : rows.avatar.get(obj.id)?.ref === h.obj.id && !detached.has(obj)),
        );
      });
    /** The member an avatar's own side was set to; undefined while it says nothing. */
    const statedMember = (obj: any): any => Object.getOwnPropertyDescriptor(obj, "member")?.value;
    const label = (obj: any): string => `${obj.constructor.name.slice(0, -6)}#${obj.id ?? "?"}(${obj.name})`;

    const readTables = async (): Promise<Record<Table, any[]>> => ({
      member: await em.query(`SELECT "id", "name", "version", "profile_id" AS "ref" FROM "${tables.member}" ORDER BY "id"`),
      profile: await em.query(`SELECT "id", "name", "version", NULL AS "ref" FROM "${tables.profile}" ORDER BY "id"`),
      avatar: await em.query(`SELECT "id", "name", "version", "member_id" AS "ref" FROM "${tables.avatar}" ORDER BY "id"`),
    });
    const compareTables = async (): Promise<Record<Table, any[]>> => {
      const found = await readTables();
      for (const t of TABLES) {
        const actual = found[t].map((r) => `${r.id}:${r.name}>${r.ref}`).join(" ");
        const expected = [...rows[t]]
          .sort(([a], [b]) => a - b)
          .map(([id, r]) => `${id}:${r.name}>${r.ref}`)
          .join(" ");
        if (actual !== expected) {
          fail(`${t} rows (${refColumn[t] ?? "no key"}) differ\n  expected ${expected}\n  actual   ${actual}`);
        }
      }
      return found;
    };
    const checkTracked = (): void => {
      const tracked = new Set(buf.tracked());
      const expected = new Set<any>([
        ...handles.filter((h) => h.state === "managed").map((h) => h.obj),
        ...[...known.profile, ...known.avatar].filter((obj) => obj.id !== undefined),
      ]);
      const missing = [...expected].filter((o) => !tracked.has(o)).map(label);
      const extra = [...tracked].filter((o) => !expected.has(o)).map(label);
      if (missing.length > 0 || extra.length > 0) {
        fail(`tracked set differs: missing [${missing.join(", ")}], unexpected [${extra.join(", ")}]`);
      }
    };

    /** Works out the rows a successful flush leaves, with the ids it gave. */
    const settle = async (twoKeys: Set<any>): Promise<void> => {
      const before = rows;
      const next: typeof rows = {
        member: new Map(rows.member), profile: new Map(rows.profile), avatar: new Map(rows.avatar),
      };
      const idOf = (t: Table, obj: any): number => {
        if (typeof obj.id !== "number") fail(`${label(obj)} was not inserted`);
        return obj.id;
      };
      for (const h of live()) {
        if (h.profile) known.profile.add(h.profile);
        if (h.avatar) known.avatar.add(h.avatar);
      }
      for (const obj of known.profile) next.profile.set(idOf("profile", obj), { name: obj.name, ref: null });
      for (const h of live()) {
        next.member.set(idOf("member", h.obj), {
          name: h.obj.name,
          ref: h.profile ? idOf("profile", h.profile) : null,
        });
      }
      for (const obj of known.avatar) {
        const holder = holderOf("avatar", obj);
        const ref = holder
          ? idOf("member", holder.obj)
          : detached.has(obj)
            ? null
            : (before.avatar.get(obj.id)?.ref ?? null);
        next.avatar.set(idOf("avatar", obj), { name: obj.name, ref });
      }
      for (const h of handles.filter((x) => x.state === "removed")) {
        next.member.delete(h.obj.id);
        const profileId = before.member.get(h.obj.id)!.ref;
        if (profileId !== null) next.profile.delete(profileId);
        for (const [id, row] of [...next.avatar]) if (row.ref === h.obj.id) next.avatar.delete(id);
      }
      handles = live();
      for (const h of handles) h.state = "managed";
      for (const side of ["profile", "avatar"] as const) {
        known[side] = new Set([...known[side]].filter((obj) => next[side].has(obj.id)));
      }
      detached = new Set();
      rows = next;

      const found = await compareTables();
      const objects = { member: handles.map((h) => h.obj), profile: [...known.profile], avatar: [...known.avatar] };
      for (const t of TABLES) {
        for (const row of found[t]) {
          const old = before[t].get(row.id);
          const was = versions[t].get(row.id);
          const changes = old ? Number(old.name !== row.name) + Number(old.ref !== row.ref) : 0;
          const least = was === undefined ? 1 : was + Math.min(changes, 1);
          // Two keys stated for one avatar are both written, the member's last.
          const twice = t === "avatar" && [...twoKeys].some((obj) => obj.id === row.id) ? 1 : 0;
          const most = was === undefined ? 1 : was + changes + twice;
          if (row.version < least || row.version > most) {
            fail(`${t}#${row.id} is at version ${row.version}, expected ${least} to ${most}`);
          }
          const obj = objects[t].find((o) => o.id === row.id);
          if (obj && obj.version !== row.version) {
            fail(`${label(obj)} holds version ${obj.version}, its row ${row.version}`);
          }
        }
        versions[t] = new Map(found[t].map((r) => [r.id, r.version]));
      }
      checkTracked();
      for (const [t, Class] of [["member", Member], ["profile", Profile], ["avatar", Avatar]] as const) {
        for (const obj of objects[t]) {
          const got = await buf.findOne(Class, { where: { id: obj.id } });
          if (got !== obj) fail(`findOne did not return the tracked ${label(obj)}`);
        }
        for (const id of before[t].keys()) {
          if (rows[t].has(id)) continue;
          if ((await buf.findOne(Class, { where: { id } })) !== null) fail(`findOne(${t}#${id}) found a deleted row`);
        }
      }
    };

    let failAtEvent = -1;
    let eventsSeen = 0;
    let injected = false;
    for (const type of ["preInsert", "postInsert", "preUpdate", "postUpdate", "preDelete", "postDelete"] as const) {
      buf.onFlushEvent(type, () => {
        if (failAtEvent < 0) return;
        if (eventsSeen++ === failAtEvent) {
          failAtEvent = -1;
          injected = true;
          throw new Error("injected flush failure");
        }
      });
    }
    const flush = async (at = -1): Promise<void> => {
      trace.push(at < 0 ? "flush" : `flush failing at event ${at}`);
      const shape = (): string =>
        [...handles.map((h) => h.obj), ...handles.flatMap((h) => [h.profile, h.avatar]), ...known.profile, ...known.avatar]
          .filter(Boolean)
          .map((o) => `${label(o)}v${o.version}`)
          .join(" ");
      const before = shape();
      const twoKeys = new Set(
        [...known.avatar].filter((obj) => {
          const holder = holderOf("avatar", obj);
          const stated = statedMember(obj);
          return holder && stated !== undefined && stated !== holder.obj;
        }),
      );
      failAtEvent = at;
      eventsSeen = 0;
      injected = false;
      try {
        await buf.flush();
      } catch (e) {
        if (!injected) fail(`flush threw ${(e as any)?.code ?? ""} ${(e as Error).message}`);
      }
      failAtEvent = -1;
      if (!injected) return settle(twoKeys);
      await compareTables();
      if (shape() !== before) fail(`failed flush changed instances\n  before ${before}\n  after  ${shape()}`);
      checkTracked();
    };

    const free = (side: "profile" | "avatar"): MemberHandle[] => live().filter((h) => !h[side]);
    const holding = (side: "profile" | "avatar"): MemberHandle[] => live().filter((h) => h[side]);
    const give = (h: MemberHandle, side: "profile" | "avatar", obj: any): void => {
      h[side] = obj;
      h.obj[side] = obj;
      if (side === "profile") return;
      // An avatar may be given on both sides. It has to be when it goes back
      // to the member it was loaded with after its own side was changed: the
      // member then holds what it held before, so the avatar's side decides.
      const stated = statedMember(obj) !== undefined;
      const back = rows.avatar.get(obj.id)?.ref === h.obj.id;
      if (rand() < 0.4 || (stated && back)) {
        obj.member = h.obj;
        detached.delete(obj);
      }
    };
    const loadable = (): number[] =>
      [...rows.member.keys()].filter((id) => !handles.some((h) => h.obj.id === id));

    type Op = { when: () => boolean; run: () => Promise<void> | void };
    const sides = ["profile", "avatar"] as const;
    const ops: Op[] = [
      {
        when: () => loadable().length > 0,
        run: async () => {
          const id = pick(loadable());
          const lazily = rand() < 0.5;
          trace.push(`load member#${id}${lazily ? " lazily" : ""}`);
          const obj: any = await buf.findOne(Member, {
            where: { id },
            ...(lazily ? {} : { relations: ["profile", "avatar"] }),
          } as any);
          const h: MemberHandle = {
            obj, state: "managed",
            profile: (await obj.profile) ?? null,
            avatar: (await obj.avatar) ?? null,
          };
          handles.push(h);
          for (const side of sides) if (h[side]) known[side].add(h[side]);
          if (h.profile?.id !== (rows.member.get(id)!.ref ?? undefined)) fail(`member#${id} has the wrong profile`);
        },
      },
      {
        when: () => live().length > 0,
        run: () => {
          const h = pick(live());
          const obj = pick([h.obj, h.profile, h.avatar, ...known.profile, ...known.avatar].filter(Boolean));
          const was = label(obj);
          obj.name = word();
          trace.push(`rename ${was} -> ${obj.name}`);
        },
      },
      ...sides.map((side): Op => ({
        when: () => free(side).length > 0,
        run: () => {
          const h = pick(free(side));
          const reuse = loose(side);
          const obj = reuse.length > 0 && rand() < 0.5 ? pick(reuse) : make(side === "profile" ? Profile : Avatar);
          trace.push(`give ${label(obj)} to ${label(h.obj)}`);
          give(h, side, obj);
        },
      })),
      ...sides.map((side): Op => ({
        when: () => free(side).length > 0 && holding(side).length > 0,
        run: () => {
          const from = pick(holding(side));
          const to = pick(free(side));
          const obj = from[side];
          trace.push(`move ${label(obj)} from ${label(from.obj)} to ${label(to.obj)}`);
          from[side] = null;
          from.obj[side] = null;
          give(to, side, obj);
        },
      })),
      {
        when: () => holding("profile").length > 0,
        run: () => {
          const h = pick(holding("profile"));
          trace.push(`take ${label(h.profile)} from ${label(h.obj)}`);
          h.profile = null;
          h.obj.profile = null;
        },
      },
      {
        when: () => holding("avatar").length > 0,
        run: () => {
          const h = pick(holding("avatar"));
          trace.push(`detach ${label(h.avatar)} from ${label(h.obj)}`);
          h.avatar.member = null;
          detached.add(h.avatar);
          h.avatar = null;
          h.obj.avatar = null;
        },
      },
      ...sides.map((side): Op => ({
        when: () => true,
        run: () => {
          const obj = make(side === "profile" ? Profile : Avatar);
          const h = free(side).length > 0 && rand() < 0.7 ? pick(free(side)) : undefined;
          trace.push(`persist new ${label(obj)}${h ? ` for ${label(h.obj)}` : ""}`);
          known[side].add(obj);
          if (rand() < 0.5) {
            buf.persist(obj);
            if (h) give(h, side, obj);
          } else {
            if (h) give(h, side, obj);
            buf.persist(obj);
          }
        },
      })),
      {
        when: () => true,
        run: () => {
          const h: MemberHandle = { obj: make(Member), state: "new", profile: null, avatar: null };
          for (const side of sides) {
            if (rand() < 0.5) give(h, side, make(side === "profile" ? Profile : Avatar));
          }
          trace.push(`persist new ${label(h.obj)}${h.profile ? " + profile" : ""}${h.avatar ? " + avatar" : ""}`);
          handles.push(h);
          buf.persist(h.obj);
        },
      },
      {
        // Not while another member was given the profile its row still names.
        when: () => removable().length > 0,
        run: () => {
          const h = pick(removable());
          trace.push(`remove ${label(h.obj)}`);
          h.state = "removed";
          buf.remove(h.obj);
        },
      },
      { when: () => true, run: () => flush(Math.floor(rand() * 4)) },
      { when: () => true, run: () => flush() },
    ];
    const removable = (): MemberHandle[] =>
      handles.filter((h) => {
        if (h.state !== "managed") return false;
        // A related row given to it that the flush has yet to insert, or
        // that another row still holds, would lose its place.
        const row = rows.member.get(h.obj.id)!;
        return (
          (h.profile?.id ?? null) === row.ref &&
          (!h.avatar || rows.avatar.get(h.avatar.id)?.ref === h.obj.id) &&
          !live().some((o) => o !== h && o.profile && o.profile.id === row.ref)
        );
      });

    await compareTables().then((found) => {
      for (const t of TABLES) versions[t] = new Map(found[t].map((r) => [r.id, r.version]));
    });
    for (let step = 0; step < OPS_PER_RUN; step++) {
      try {
        await pick(ops.filter((o) => o.when())).run();
      } catch (e) {
        if ((e as Error).message.startsWith(`seed ${seed}`)) throw e;
        fail(`threw ${(e as any)?.code ?? ""} ${(e as Error).stack}`);
      }
      checkTracked();
    }
    await flush();
    const idle = await buf.flush();
    if (idle.inserts + idle.updates + idle.deletes > 0) fail(`an idle flush wrote ${JSON.stringify(idle)}`);
  }

  it.each<[string, Record<string, unknown>]>([
    ["default", {}],
    ["batchInsert", { batchInsert: true }],
    ["batchUpdate", { batchUpdate: true }],
  ])("keeps rows, instances and tracking consistent (%s)", async (_name, bufferOptions) => {
    for (const seed of SEEDS) await runSequence(bufferOptions, seed);
  }, 60_000);
});
