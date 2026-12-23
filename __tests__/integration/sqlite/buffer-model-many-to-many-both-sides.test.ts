/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * SQLite In-Memory: model-based consistency check of the WriteBuffer over
 * both sides of a `@ManyToMany`.
 *
 * Posts (`tags`, the owning side; the database makes their keys) and tags
 * (`posts`, the inverse side; the application chooses their keys) hold each
 * other. Seeded random sequences load either of them, put new rows, tracked
 * rows, second instances and bare keys into a collection of either side or
 * of both, take them out again, assign an array to a collection that was not
 * loaded, rename, persist and remove rows, and flush.
 * A collection is not updated when the other side changes, so many of them
 * are out of date. After every flush the suite compares the tables with the
 * changes each collection made to what it held at the last flush, the counts
 * `flush()` returned and the links `preview()` listed with them, `@Version`
 * with the number of updates, and the set of tracked instances. A flush that
 * fails at a random flush event must change nothing.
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
  PrimaryColumn,
  PrimaryGeneratedColumn,
  ManyToMany,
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

type Side = "post" | "tag";
const SIDES: Side[] = ["post", "tag"];
const other = (side: Side): Side => (side === "post" ? "tag" : "post");
const KEY = { post: "id", tag: "code" } as const;
/** The collection each side holds of the other. */
const HOLDS = { post: "tags", tag: "posts" } as const;
type Key = number | string;

const stamp = Date.now().toString().slice(-7);
const tables = { post: `bufmmbpost_${stamp}`, tag: `bufmmbtag_${stamp}` };
const join = `bufmmbposttags_${stamp}`;

/** What the model knows of an instance the buffer tracks or is to insert. */
interface Handle {
  side: Side;
  obj: any;
  state: "managed" | "new" | "removed";
  queued: boolean;
  /** What its collection holds; undefined while it is not loaded. */
  held?: any[];
  /** The keys it held when the buffer last compared it. */
  base: Set<Key>;
}

describe("[Integration] SQLite: WriteBuffer model-based consistency over both sides of @ManyToMany", () => {
  let conn: TestConnectionResult;
  let classes: Record<Side, any>;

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

        @Entity({ name: tables.post })
        class PostEntity {
          @PrimaryGeneratedColumn() id!: number;
          @Column() name!: string;
          @Version() version!: number;
          @ManyToMany(() => TagEntity, {
            joinTable: { name: join, joinColumn: "post_id", inverseJoinColumn: "tag_code" },
          })
          tags!: any[];
        }

        @Entity({ name: tables.tag })
        class TagEntity {
          @PrimaryColumn() code!: string;
          @Column() name!: string;
          @Version() version!: number;
          @ManyToMany(() => PostEntity, { mappedBy: "tags" })
          posts!: any[];
        }

        classes = { post: PostEntity, tag: TagEntity };
        return { entities: [PostEntity, TagEntity] };
      },
    );
  });

  afterAll(async () => {
    if (conn) await conn.cleanup();
  });

  async function runSequence(bufferOptions: Record<string, unknown>, seed: number): Promise<void> {
    const em = conn.em as any;
    const cascades = bufferOptions.cascade !== false;
    const rand = prng(seed);
    const pick = <T>(items: readonly T[]): T => items[Math.floor(rand() * items.length)];
    const word = (): string => `n${Math.floor(rand() * 1000)}`;
    let codes = 0;
    const make = (side: Side): any =>
      Object.assign(new classes[side](), { name: word() }, side === "tag" ? { code: `c${++codes}` } : {});

    for (const t of [join, tables.post, tables.tag]) await em.query(`DELETE FROM "${t}"`);
    const buf: WriteBuffer = em.buffer(bufferOptions);
    const trace: string[] = [];
    const fail = (message: string): never => {
      throw new Error(
        `seed ${seed}, options ${JSON.stringify(bufferOptions)}: ${message}\n` +
          `replay with BUFFER_MODEL_SEED=${seed}\n` +
          trace.map((line, i) => `  ${i + 1}. ${line}`).join("\n"),
      );
    };

    interface Row { name: string; version: number }
    let rows: Record<Side, Map<Key, Row>> = { post: new Map(), tag: new Map() };
    /** "<post id> <tag code>" */
    let links = new Set<string>();
    let handles = new Map<any, Handle>();
    /** Instances made for a row the buffer may not have read: they are only linked. */
    const seconds = new Set<any>();

    const live = (): Handle[] => [...handles.values()].filter((h) => h.state !== "removed");
    const keyOf = (side: Side, item: any): Key => (typeof item === "object" ? item[KEY[side]] : item);
    const pair = (side: Side, own: Key, related: Key): string =>
      side === "post" ? `${own} ${related}` : `${related} ${own}`;
    const show = (item: any): string => {
      if (typeof item !== "object") return `key ${item}`;
      return `${item.constructor.name.slice(0, -6)}#${item.id ?? item.code ?? "?"}(${item.name})`;
    };
    /**
     * New rows a flush inserts: the queued ones, and those a cascade reaches.
     * `preview()` does not follow the cascade through a new tag: only a query
     * tells whether its key is there already.
     */
    const inserted = (previewed = false): Handle[] => {
      const found = new Set<Handle>(live().filter((h) => h.queued));
      const open = live().filter((h) => h.state === "managed" || h.queued);
      for (let h = open.pop(); cascades && h; h = open.pop()) {
        for (const item of h.held ?? []) {
          const row = handles.get(item);
          if (row?.state !== "new" || found.has(row) || (previewed && row.side === "tag")) continue;
          found.add(row);
          open.push(row);
        }
      }
      return [...found];
    };

    for (const side of SIDES) {
      for (let i = 0; i < 5; i++) {
        const row = await em.save(classes[side], make(side));
        rows[side].set(row[KEY[side]], { name: row.name, version: 1 });
      }
    }
    for (const id of rows.post.keys()) {
      for (const code of rows.tag.keys()) {
        if (rand() < 0.6) continue;
        await em.attachRelation(classes.post, id, "tags", code);
        links.add(`${id} ${code}`);
      }
    }

    const compareTables = async (): Promise<void> => {
      for (const side of SIDES) {
        const found: any[] = await em.query(`SELECT "${KEY[side]}" AS "k", "name", "version" FROM "${tables[side]}"`);
        const actual = found.map((r) => `${r.k}:${r.name}v${r.version}`).sort().join(" ");
        const expected = [...rows[side]].map(([k, r]) => `${k}:${r.name}v${r.version}`).sort().join(" ");
        if (actual !== expected) fail(`${side} rows differ\n  expected ${expected}\n  actual   ${actual}`);
      }
      const found: any[] = await em.query(`SELECT "post_id" AS "p", "tag_code" AS "t" FROM "${join}"`);
      const actual = found.map((r) => `${r.p} ${r.t}`).sort().join(", ");
      const expected = [...links].sort().join(", ");
      if (actual !== expected) fail(`links differ\n  expected ${expected}\n  actual   ${actual}`);
    };
    const checkTracked = (): void => {
      const actual = new Set(buf.tracked());
      const expected = new Set(live().filter((h) => h.state === "managed").map((h) => h.obj));
      const missing = [...expected].filter((o) => !actual.has(o)).map(show);
      const extra = [...actual].filter((o) => !expected.has(o)).map(show);
      if (missing.length > 0 || extra.length > 0) {
        fail(`tracked set differs: missing [${missing.join(", ")}], unexpected [${extra.join(", ")}]`);
      }
    };

    const settle = async (
      counts: Record<"inserts" | "updates" | "deletes", number>,
      created: Handle[],
      listed: Handle[],
      previewed: Record<string, number>,
    ): Promise<void> => {
      const expected = { inserts: created.length, updates: 0, deletes: 0 };
      for (const h of created) {
        if (h.obj[KEY[h.side]] === undefined) fail(`${show(h.obj)} was not inserted`);
        rows[h.side].set(h.obj[KEY[h.side]], { name: h.obj.name, version: 1 });
      }
      const added = new Set<string>();
      const removed = new Set<string>();
      const addedInPreview = new Set<string>();
      for (const h of live()) {
        if (h.state === "new" && !created.includes(h)) continue;
        const own = h.obj[KEY[h.side]];
        const row = rows[h.side].get(own)!;
        if (row.name !== h.obj.name) {
          expected.updates++;
          rows[h.side].set(own, { name: h.obj.name, version: row.version + 1 });
        }
        if (!h.held) continue;
        const now = new Set(h.held.map((item) => keyOf(other(h.side), item)));
        for (const key of now) {
          if (h.base.has(key)) continue;
          added.add(pair(h.side, own, key));
          if (h.state === "managed" || listed.includes(h)) addedInPreview.add(pair(h.side, own, key));
        }
        for (const key of h.base) if (!now.has(key)) removed.add(pair(h.side, own, key));
        h.base = now;
      }
      if ((previewed.insert ?? 0) !== addedInPreview.size || (previewed.delete ?? 0) !== removed.size) {
        fail(
          `preview() listed ${JSON.stringify(previewed)} links, ` +
            `the collections add ${addedInPreview.size} and remove ${removed.size}`,
        );
      }
      // A link one side removes and the other adds is there afterwards.
      const kept = new Set([...links].filter((link) => !removed.has(link)));
      expected.deletes += links.size - kept.size;
      expected.inserts += [...added].filter((link) => !kept.has(link)).length;
      links = new Set([...kept, ...added]);
      for (const h of created) Object.assign(h, { state: "managed", queued: false });
      const gone = [...handles.values()].filter((h) => h.state === "removed");
      for (const h of gone) {
        const own = h.obj[KEY[h.side]];
        expected.deletes++;
        rows[h.side].delete(own);
        links = new Set([...links].filter((link) => link.split(" ")[h.side === "post" ? 0 : 1] !== String(own)));
        handles.delete(h.obj);
      }

      await compareTables();
      if ((["inserts", "updates", "deletes"] as const).some((n) => counts[n] !== expected[n])) {
        fail(`flush() returned ${JSON.stringify(counts)}, expected ${JSON.stringify(expected)}`);
      }
      checkTracked();
      for (const { side, obj, state } of live()) {
        if (state !== "managed") continue;
        const key = obj[KEY[side]];
        if (obj.version !== rows[side].get(key)!.version) fail(`${show(obj)} holds version ${obj.version}`);
        if ((await buf.findOne(classes[side], { where: { [KEY[side]]: key } })) !== obj) {
          fail(`findOne did not return the tracked ${show(obj)}`);
        }
      }
      for (const { side, obj } of gone) {
        if ((await buf.findOne(classes[side], { where: { [KEY[side]]: obj[KEY[side]] } })) !== null) {
          fail(`findOne found the deleted ${show(obj)}`);
        }
      }
    };

    let failAtEvent = -1;
    let eventsSeen = 0;
    let injected = false;
    for (const type of ["preInsert", "postInsert", "preUpdate", "postUpdate", "preDelete", "postDelete"] as const) {
      buf.onFlushEvent(type, () => {
        if (failAtEvent < 0 || eventsSeen++ !== failAtEvent) return;
        failAtEvent = -1;
        injected = true;
        throw new Error("injected flush failure");
      });
    }
    const flush = async (at = -1): Promise<void> => {
      trace.push(at < 0 ? "flush" : `flush failing at event ${at}`);
      const shape = (): string =>
        [...handles.values()]
          .map((h) => `${show(h.obj)}v${h.obj.version}[${h.held ? h.obj[HOLDS[h.side]].map(show).join("|") : ""}]`)
          .join(" ");
      const before = shape();
      const created = inserted();
      const listed = inserted(true);
      const previewed: Record<string, number> = {};
      for (const { action, entity } of buf.preview()) {
        if (entity === join) previewed[action] = (previewed[action] ?? 0) + 1;
      }
      failAtEvent = at;
      eventsSeen = 0;
      injected = false;
      let counts = { inserts: 0, updates: 0, deletes: 0 };
      try {
        counts = await buf.flush();
      } catch (e) {
        if (!injected) fail(`flush threw ${(e as any)?.code ?? ""} ${(e as Error).message}`);
      }
      failAtEvent = -1;
      if (!injected) return settle(counts, created, listed, previewed);
      await compareTables();
      if (shape() !== before) fail(`failed flush changed instances\n  before ${before}\n  after  ${shape()}`);
      checkTracked();
    };

    const isRemoved = (side: Side, key: Key): boolean =>
      [...handles.values()].some((h) => h.side === side && h.state === "removed" && h.obj[KEY[side]] === key);
    const adopt = (side: Side, obj: any, state: Handle["state"], held?: any[]): Handle => {
      const h: Handle = { side, obj, state, queued: false, held, base: new Set() };
      handles.set(obj, h);
      return h;
    };
    const enqueue = (h: Handle): void => {
      h.queued = true;
      buf.persist(h.obj);
    };
    const makeNew = (side: Side): Handle => {
      const h = adopt(side, Object.assign(make(side), { [HOLDS[side]]: [] }), "new", []);
      // Nothing else inserts it for a buffer that does not cascade.
      if (!cascades) enqueue(h);
      return h;
    };
    /** Something of `side` to put into a collection. */
    const anItem = (side: Side): any => {
      const stored = [...rows[side].keys()].filter((key) => !isRemoved(side, key));
      const known = live().filter((h) => h.side === side);
      const roll = rand();
      if (roll < 0.15 && stored.length > 0) return pick(stored);
      if (roll < 0.25 && stored.length > 0) {
        const second = Object.assign(new classes[side](), { [KEY[side]]: pick(stored), name: "not written" });
        seconds.add(second);
        return second;
      }
      return roll < 0.8 && known.length > 0 ? pick(known).obj : makeNew(side).obj;
    };
    const put = (h: Handle, item: any): void => {
      const name = HOLDS[h.side];
      h.held!.push(item);
      if (rand() < 0.5) h.obj[name].push(item);
      else h.obj[name] = [...h.obj[name], item];
    };
    const takeOut = (h: Handle, at: number): void => {
      const name = HOLDS[h.side];
      h.held!.splice(at, 1);
      if (rand() < 0.5) h.obj[name].splice(at, 1);
      else h.obj[name] = [...h.held!];
    };
    const loaded = (): Handle[] => live().filter((h) => h.held);
    const unloaded = (): Handle[] => live().filter((h) => !h.held);
    const removable = (): Handle[] =>
      live().filter(
        (h) =>
          h.state === "managed" &&
          !loaded().some(
            (l) => l.side !== h.side && l.held!.some((item) => keyOf(h.side, item) === h.obj[KEY[h.side]]),
          ),
      );
    const noneRemoved = (): boolean => live().length === handles.size;

    const ops: Array<{ when: () => boolean; run: () => Promise<void> | void }> = [
      {
        // Not while a remove() is queued: its row would be read back.
        when: noneRemoved,
        run: async () => {
          const side = pick(SIDES);
          const name = HOLDS[side];
          const known = live().filter((h) => h.side === side && h.held && h.state === "managed").map((h) => h.obj[KEY[side]]);
          const open = [...rows[side].keys()].filter((key) => !known.includes(key));
          if (open.length === 0) return;
          const key = pick(open);
          const lazily = rand() < 0.5;
          trace.push(`load ${side}#${key}${lazily ? " lazily" : ""}`);
          const obj: any = await buf.findOne(classes[side], {
            where: { [KEY[side]]: key },
            ...(lazily ? {} : { relations: [name] }),
          } as any);
          const held = [...(await obj[name])];
          const h = handles.get(obj) ?? adopt(side, obj, "managed");
          h.held = held;
          h.base = new Set(held.map((item) => keyOf(other(side), item)));
          for (const item of held) if (!handles.has(item)) adopt(other(side), item, "managed");
          const expected = [...links].map((link) => link.split(" ")).filter((l) => l[side === "post" ? 0 : 1] === String(key));
          if (expected.length !== h.base.size) fail(`${show(obj)} has the wrong ${name}`);
        },
      },
      {
        when: () => live().length > 0,
        run: () => {
          const { obj } = pick(live());
          const was = show(obj);
          obj.name = word();
          trace.push(`rename ${was} -> ${obj.name}`);
        },
      },
      ...[1, 2, 3].map(() => ({
        when: () => loaded().length > 0,
        run: () => {
          const h = pick(loaded());
          const item = anItem(other(h.side));
          const back = handles.get(item);
          const both = back?.held && rand() < 0.5;
          trace.push(`put ${seconds.has(item) ? "second " : ""}${show(item)} into ${show(h.obj)}${both ? " and back" : ""}`);
          put(h, item);
          if (both) put(back!, h.obj);
        },
      })),
      ...[1, 2].map(() => ({
        when: () => loaded().some((h) => h.held!.length > 0),
        run: () => {
          const h = pick(loaded().filter((x) => x.held!.length > 0));
          const at = Math.floor(rand() * h.held!.length);
          const item = h.held![at];
          const back = handles.get(item);
          const there = back?.held?.indexOf(h.obj) ?? -1;
          const both = there >= 0 && rand() < 0.5;
          trace.push(`take ${show(item)} out of ${show(h.obj)}${both ? " and back" : ""}`);
          takeOut(h, at);
          if (both) takeOut(back!, there);
        },
      })),
      {
        when: () => unloaded().length > 0,
        run: () => {
          const h = pick(unloaded());
          h.held = Array.from({ length: Math.floor(rand() * 3) }, () => anItem(other(h.side)));
          h.obj[HOLDS[h.side]] = [...h.held];
          trace.push(`assign ${h.held.map(show).join(", ") || "nothing"} to the unloaded ${show(h.obj)}`);
        },
      },
      {
        when: () => true,
        run: () => {
          const h = makeNew(pick(SIDES));
          for (let n = Math.floor(rand() * 3); n > 0; n--) put(h, anItem(other(h.side)));
          if (!h.queued) enqueue(h);
          trace.push(`persist new ${show(h.obj)} with ${h.held!.map(show).join(", ") || "nothing"}`);
        },
      },
      {
        when: () => removable().length > 0,
        run: () => {
          const h = pick(removable());
          trace.push(`remove ${show(h.obj)}`);
          h.state = "removed";
          buf.remove(h.obj);
        },
      },
      { when: () => true, run: () => flush(Math.floor(rand() * 4)) },
      { when: () => true, run: () => flush() },
    ];

    await compareTables();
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
    ["batchInsert + batchUpdate", { batchInsert: true, batchUpdate: true }],
    ["links only", { cascade: false, manyToManySync: true }],
  ])("keeps rows, links, instances and tracking consistent (%s)", async (_name, bufferOptions) => {
    for (const seed of SEEDS) await runSequence(bufferOptions, seed);
  }, 60_000);
});
