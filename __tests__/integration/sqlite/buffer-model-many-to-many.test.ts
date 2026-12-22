/**
 * SQLite In-Memory: model-based consistency check of the WriteBuffer over
 * the owning side of a cascading `@ManyToMany`.
 *
 * A post holds tags, whose keys the database generates, and labels, whose
 * keys the application chooses. Seeded random sequences load posts, rename
 * all three, put new rows, tracked rows, second instances of a row and bare
 * keys into the collections (twice at times), take them out, persist rows on
 * their own, remove posts, tags and labels, and flush. After every flush the
 * suite compares the tables and the join tables with what the instances
 * state, the counts `flush()` returned and the join-table rows `preview()`
 * listed with the changes, `@Version` with the number of updates, and the
 * set of tracked instances. Some flushes are made to fail at a random flush
 * event: nothing may change then, and the next flush must still do all the
 * queued work.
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
import type { BufferFlushResult } from "../../../src/core/plugin/buffer/BufferPreview";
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

type Side = "tags" | "labels";
const SIDES: Side[] = ["tags", "labels"];
type Key = number | string;

interface PostHandle {
  obj: any;
  state: "managed" | "new" | "removed";
  /** What each collection holds: rows, or bare keys. */
  tags: any[];
  labels: any[];
}

const stamp = Date.now().toString().slice(-7);
const tables = {
  posts: `bufmmpost_${stamp}`,
  tags: `bufmmtag_${stamp}`,
  labels: `bufmmlabel_${stamp}`,
};
const joins = { tags: `bufmmposttags_${stamp}`, labels: `bufmmpostlabels_${stamp}` };
const joinKey = { tags: "tag_id", labels: "label_code" };
const keyOf = { posts: "id", tags: "id", labels: "code" } as const;
type Table = keyof typeof tables;
const TABLES: Table[] = ["posts", "tags", "labels"];

describe("[Integration] SQLite: WriteBuffer model-based consistency over @ManyToMany", () => {
  let conn: TestConnectionResult;
  let classes: Record<Table, any>;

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

        @Entity({ name: tables.posts })
        class PostEntity {
          @PrimaryGeneratedColumn() id!: number;
          @Column() name!: string;
          @Version() version!: number;
          @ManyToMany(() => TagEntity, {
            cascade: true,
            joinTable: { name: joins.tags, joinColumn: "post_id", inverseJoinColumn: joinKey.tags },
          })
          tags!: any[];
          @ManyToMany(() => LabelEntity, {
            cascade: true,
            joinTable: { name: joins.labels, joinColumn: "post_id", inverseJoinColumn: joinKey.labels },
          })
          labels!: any[];
        }

        @Entity({ name: tables.tags })
        class TagEntity {
          @PrimaryGeneratedColumn() id!: number;
          @Column() name!: string;
          @Version() version!: number;
        }

        @Entity({ name: tables.labels })
        class LabelEntity {
          @PrimaryColumn() code!: string;
          @Column() name!: string;
          @Version() version!: number;
        }

        classes = { posts: PostEntity, tags: TagEntity, labels: LabelEntity };
        return { entities: [PostEntity, TagEntity, LabelEntity] };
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
    const make = (t: Table): any =>
      Object.assign(new classes[t](), { name: word() }, t === "labels" ? { code: `c${++codes}` } : {});

    for (const t of [joins.tags, joins.labels, tables.posts, tables.tags, tables.labels]) {
      await em.query(`DELETE FROM "${t}"`);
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
    interface Row { name: string; version: number }
    let rows: Record<Table, Map<Key, Row>> = { posts: new Map(), tags: new Map(), labels: new Map() };
    let links: Record<Side, Map<number, Set<Key>>> = { tags: new Map(), labels: new Map() };
    let handles: PostHandle[] = [];
    /** Tracked tags and labels. */
    let tracked: Record<Side, Set<any>> = { tags: new Set(), labels: new Set() };
    /** Tags and labels given to persist() or remove() since the last flush. */
    let queued: Record<Side, Set<any>> = { tags: new Set(), labels: new Set() };
    let removed: Record<Side, Set<any>> = { tags: new Set(), labels: new Set() };
    /** Instances made for a row the buffer has not read: they are only linked. */
    const seconds = new Set<any>();

    const live = (): PostHandle[] => handles.filter((h) => h.state !== "removed");
    const isRow = (item: any): boolean => item !== null && typeof item === "object";
    const itemKey = (side: Side, item: any): Key => (isRow(item) ? item[keyOf[side]] : item);
    const show = (item: any): string =>
      isRow(item) ? `${item.constructor.name.slice(0, -6)}#${item.id ?? item.code ?? "?"}(${item.name})` : `key ${item}`;
    const isNew = (side: Side, item: any): boolean =>
      isRow(item) && !tracked[side].has(item) && !seconds.has(item) && !removed[side].has(item);
    /** The rows of `side` the next flush inserts. */
    const pending = (side: Side): Set<any> =>
      new Set([...queued[side], ...live().flatMap((h) => h[side])].filter((item) => isNew(side, item)));

    for (const side of SIDES) {
      for (let i = 0; i < 4; i++) {
        const row = await em.save(classes[side], make(side));
        rows[side].set(row[keyOf[side]], { name: row.name, version: 1 });
      }
    }
    for (let i = 0; i < 4; i++) {
      const post = await em.save(classes.posts, make("posts"));
      rows.posts.set(post.id, { name: post.name, version: 1 });
      for (const side of SIDES) {
        const keys = new Set([...rows[side].keys()].filter(() => rand() < 0.4));
        links[side].set(post.id, keys);
        for (const key of keys) await em.attachRelation(classes.posts, post.id, side, key);
      }
    }

    const compareTables = async (): Promise<void> => {
      for (const t of TABLES) {
        const found: any[] = await em.query(`SELECT "${keyOf[t]}" AS "k", "name", "version" FROM "${tables[t]}"`);
        const actual = found.map((r) => `${r.k}:${r.name}v${r.version}`).sort().join(" ");
        const expected = [...rows[t]].map(([k, r]) => `${k}:${r.name}v${r.version}`).sort().join(" ");
        if (actual !== expected) fail(`${t} rows differ\n  expected ${expected}\n  actual   ${actual}`);
      }
      for (const side of SIDES) {
        const found: any[] = await em.query(`SELECT "post_id" AS "p", "${joinKey[side]}" AS "k" FROM "${joins[side]}"`);
        const actual = found.map((r) => `${r.p}-${r.k}`).sort().join(" ");
        const expected = [...links[side]].flatMap(([p, keys]) => [...keys].map((k) => `${p}-${k}`)).sort().join(" ");
        if (actual !== expected) fail(`${side} links differ\n  expected ${expected}\n  actual   ${actual}`);
      }
    };
    const checkTracked = (): void => {
      const actual = new Set(buf.tracked());
      const expected = new Set<any>([
        ...handles.filter((h) => h.state === "managed").map((h) => h.obj),
        ...[...tracked.tags, ...tracked.labels].filter((o) => !removed.tags.has(o) && !removed.labels.has(o)),
      ]);
      const missing = [...expected].filter((o) => !actual.has(o)).map(show);
      const extra = [...actual].filter((o) => !expected.has(o)).map(show);
      if (missing.length > 0 || extra.length > 0) {
        fail(`tracked set differs: missing [${missing.join(", ")}], unexpected [${extra.join(", ")}]`);
      }
    };

    /** Works out what a successful flush leaves, given the counts it returned. */
    const settle = async (counts: BufferFlushResult, previewed: Record<string, number>): Promise<void> => {
      const expected = { inserts: 0, updates: 0, deletes: 0 };
      const next: typeof rows = {
        posts: new Map(rows.posts), tags: new Map(rows.tags), labels: new Map(rows.labels),
      };
      const write = (t: Table, obj: any): void => {
        const key = obj[keyOf[t]];
        if (key === undefined) fail(`${show(obj)} was not inserted`);
        const old = rows[t].get(key);
        if (!old) expected.inserts++;
        else if (old.name !== obj.name) expected.updates++;
        next[t].set(key, {
          name: obj.name,
          version: old ? old.version + Number(old.name !== obj.name) : 1,
        });
      };
      for (const side of SIDES) {
        for (const item of pending(side)) tracked[side].add(item);
        for (const item of tracked[side]) if (!removed[side].has(item)) write(side, item);
      }
      for (const h of live()) write("posts", h.obj);

      const nextLinks: typeof links = { tags: new Map(links.tags), labels: new Map(links.labels) };
      for (const side of SIDES) {
        const changes = { insert: 0, delete: 0 };
        for (const h of live()) {
          const before = links[side].get(h.obj.id) ?? new Set();
          const after = new Set(h[side].map((item) => itemKey(side, item)));
          changes.insert += [...after].filter((k) => !before.has(k)).length;
          changes.delete += [...before].filter((k) => !after.has(k)).length;
          nextLinks[side].set(h.obj.id, after);
        }
        expected.inserts += changes.insert;
        expected.deletes += changes.delete;
        for (const action of ["insert", "delete"] as const) {
          const listed = previewed[`${action} ${joins[side]}`] ?? 0;
          if (listed !== changes[action]) {
            fail(`preview() listed ${listed} ${action}(s) of ${side} links, the flush made ${changes[action]}`);
          }
        }
      }
      for (const h of handles.filter((x) => x.state === "removed")) {
        expected.deletes++;
        next.posts.delete(h.obj.id);
        for (const side of SIDES) nextLinks[side].delete(h.obj.id);
      }
      for (const side of SIDES) {
        for (const item of removed[side]) {
          const key = itemKey(side, item);
          expected.deletes++;
          next[side].delete(key);
          tracked[side].delete(item);
          nextLinks[side] = new Map(
            [...nextLinks[side]].map(([p, keys]) => [p, new Set([...keys].filter((k) => k !== key))]),
          );
        }
      }
      const before = rows;
      rows = next;
      links = nextLinks;
      handles = live();
      for (const h of handles) h.state = "managed";
      queued = { tags: new Set(), labels: new Set() };
      removed = { tags: new Set(), labels: new Set() };

      await compareTables();
      if ((["inserts", "updates", "deletes"] as const).some((n) => counts[n] !== expected[n])) {
        fail(`flush() returned ${JSON.stringify(counts)}, expected ${JSON.stringify(expected)}`);
      }
      checkTracked();
      const objects = { posts: handles.map((h) => h.obj), tags: [...tracked.tags], labels: [...tracked.labels] };
      for (const t of TABLES) {
        for (const obj of objects[t]) {
          const key = obj[keyOf[t]];
          if (obj.version !== rows[t].get(key)!.version) fail(`${show(obj)} holds version ${obj.version}`);
          if ((await buf.findOne(classes[t], { where: { [keyOf[t]]: key } })) !== obj) {
            fail(`findOne did not return the tracked ${show(obj)}`);
          }
        }
        for (const key of before[t].keys()) {
          if (rows[t].has(key)) continue;
          if ((await buf.findOne(classes[t], { where: { [keyOf[t]]: key } })) !== null) {
            fail(`findOne(${t}#${key}) found a deleted row`);
          }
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
        [
          ...handles.map((h) => `${show(h.obj)}v${h.obj.version}[${SIDES.map((s) => h.obj[s].map(show)).join("|")}]`),
          ...SIDES.flatMap((s) => [...tracked[s], ...pending(s)]).map((o) => `${show(o)}v${o.version}`),
        ].join(" ");
      const before = shape();
      const previewed: Record<string, number> = {};
      for (const { action, entity } of buf.preview()) {
        previewed[`${action} ${entity}`] = (previewed[`${action} ${entity}`] ?? 0) + 1;
      }
      const newTags = previewed["insert TagEntity"] ?? 0;
      if (newTags !== pending("tags").size) fail(`preview() listed ${newTags} new tag(s) of ${pending("tags").size}`);
      failAtEvent = at;
      eventsSeen = 0;
      injected = false;
      let counts: BufferFlushResult = { inserts: 0, updates: 0, deletes: 0 };
      try {
        counts = await buf.flush();
      } catch (e) {
        if (!injected) fail(`flush threw ${(e as any)?.code ?? ""} ${(e as Error).message}`);
      }
      failAtEvent = -1;
      if (!injected) return settle(counts, previewed);
      await compareTables();
      if (shape() !== before) fail(`failed flush changed instances\n  before ${before}\n  after  ${shape()}`);
      checkTracked();
    };

    /** Something to put into a collection of `side`. */
    const anItem = (side: Side): any => {
      const stored = [...rows[side].keys()].filter(
        (key) => ![...removed[side]].some((item) => itemKey(side, item) === key),
      );
      const kept = [...tracked[side]].filter((item) => !removed[side].has(item));
      const roll = rand();
      if (roll < 0.2 && stored.length > 0) return pick(stored);
      if (roll < 0.35 && stored.length > 0) {
        const second = Object.assign(new classes[side](), { [keyOf[side]]: pick(stored), name: "not written" });
        seconds.add(second);
        return second;
      }
      if (roll < 0.55 && kept.length > 0) return pick(kept);
      if (roll < 0.7 && pending(side).size > 0) return pick([...pending(side)]);
      return make(side);
    };
    const put = (h: PostHandle, side: Side, item: any): void => {
      h[side].push(item);
      if (rand() < 0.5) h.obj[side].push(item);
      else h.obj[side] = [...h.obj[side], item];
      // Nothing inserts it for a buffer that does not cascade.
      if (!cascades && isNew(side, item) && !queued[side].has(item)) enqueue(side, item);
    };
    const enqueue = (side: Side, item: any): void => {
      queued[side].add(item);
      buf.persist(item);
    };
    const loadable = (): Key[] =>
      [...rows.posts.keys()].filter((id) => !handles.some((h) => h.obj.id === id));
    const holding = (): Array<[PostHandle, Side]> =>
      live().flatMap((h) => SIDES.filter((side) => h[side].length > 0).map((side): [PostHandle, Side] => [h, side]));
    /** Tracked rows no collection holds, so that removing one leaves none behind. */
    const removable = (side: Side): any[] =>
      [...tracked[side]].filter(
        (item) =>
          !removed[side].has(item) &&
          !live().some((h) => h[side].some((held) => itemKey(side, held) === itemKey(side, item))),
      );

    type Op = { when: () => boolean; run: () => Promise<void> | void };
    const ops: Op[] = [
      {
        // Not while a remove() is queued: its row would be read back.
        when: () => loadable().length > 0 && removed.tags.size + removed.labels.size === 0,
        run: async () => {
          const id = pick(loadable()) as number;
          const lazily = rand() < 0.5;
          trace.push(`load post#${id}${lazily ? " lazily" : ""}`);
          const obj: any = await buf.findOne(classes.posts, {
            where: { id },
            ...(lazily ? {} : { relations: SIDES }),
          } as any);
          const h: PostHandle = {
            obj, state: "managed", tags: [...(await obj.tags)], labels: [...(await obj.labels)],
          };
          handles.push(h);
          for (const side of SIDES) {
            for (const item of h[side]) tracked[side].add(item);
            const keys = h[side].map((item) => itemKey(side, item)).sort().join();
            if (keys !== [...links[side].get(id)!].sort().join()) fail(`post#${id} has the wrong ${side}`);
          }
        },
      },
      {
        when: () => live().length > 0,
        run: () => {
          const obj = pick([
            ...live().map((h) => h.obj),
            ...SIDES.flatMap((side) => [...tracked[side], ...pending(side)].filter((o) => !removed[side].has(o))),
          ]);
          const was = show(obj);
          obj.name = word();
          trace.push(`rename ${was} -> ${obj.name}`);
        },
      },
      ...SIDES.flatMap((side): Op[] => [
        {
          when: () => live().length > 0,
          run: () => {
            const h = pick(live());
            const item = anItem(side);
            trace.push(`put ${isNew(side, item) ? "new " : seconds.has(item) ? "second " : ""}${show(item)} into ${show(h.obj)}`);
            put(h, side, item);
          },
        },
        {
          when: () => true,
          run: () => {
            const item = make(side);
            const h = live().length > 0 && rand() < 0.6 ? pick(live()) : undefined;
            trace.push(`persist new ${show(item)}${h ? ` for ${show(h.obj)}` : ""}`);
            const first = rand() < 0.5;
            if (first) enqueue(side, item);
            if (h) put(h, side, item);
            if (!first && !queued[side].has(item)) enqueue(side, item);
          },
        },
        {
          when: () => removable(side).length > 0,
          run: () => {
            const item = pick(removable(side));
            trace.push(`remove ${show(item)}`);
            removed[side].add(item);
            buf.remove(item);
          },
        },
      ]),
      {
        when: () => holding().length > 0,
        run: () => {
          const [h, side] = pick(holding());
          const at = Math.floor(rand() * h[side].length);
          trace.push(`take ${show(h[side][at])} out of ${show(h.obj)}`);
          h[side].splice(at, 1);
          if (rand() < 0.5) h.obj[side].splice(at, 1);
          else h.obj[side] = [...h[side]];
        },
      },
      {
        when: () => true,
        run: () => {
          const obj = Object.assign(make("posts"), { tags: [], labels: [] });
          const h: PostHandle = { obj, state: "new", tags: [], labels: [] };
          const first = rand() < 0.5;
          if (first) buf.persist(obj);
          for (const side of SIDES) while (rand() < 0.5) put(h, side, anItem(side));
          if (!first) buf.persist(obj);
          handles.push(h);
          trace.push(`persist new ${show(obj)} with ${[...h.tags, ...h.labels].map(show).join(", ") || "nothing"}`);
        },
      },
      {
        when: () => handles.some((h) => h.state === "managed"),
        run: () => {
          const h = pick(handles.filter((x) => x.state === "managed"));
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
    ["batchInsert", { batchInsert: true }],
    ["batchUpdate", { batchUpdate: true }],
    ["links only", { cascade: false, manyToManySync: true }],
  ])("keeps rows, links, instances and tracking consistent (%s)", async (_name, bufferOptions) => {
    for (const seed of SEEDS) await runSequence(bufferOptions, seed);
  }, 60_000);
});
