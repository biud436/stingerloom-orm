/**
 * SQLite In-Memory: model-based consistency check of the WriteBuffer.
 *
 * The buffer's defects have come from operations meeting in an order no
 * single scenario test covered (a bulk UPDATE followed by a dirty write,
 * a remove() undone by persist(), ...). This suite drives the buffer with
 * seeded random sequences of its operations and keeps a reference model of
 * what each one must do. After every flush it compares three things with
 * the model: the table's rows, the values of every instance the buffer
 * manages, and the set of instances it tracks. A PK lookup of every deleted
 * row must miss. Some flushes are made to fail at a random flush event: the
 * table, every instance and the tracked set must then be as they were before
 * it, and the next flush must still do all the queued work.
 *
 * A failure prints the seed and the operations that led to it, so the
 * sequence can be replayed with `BUFFER_MODEL_SEED=<seed>`.
 * `BUFFER_MODEL_RUNS` and `BUFFER_MODEL_OPS` widen a run locally.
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
  Version,
} from "../../../src";
import { bufferPlugin } from "../../../src/core/plugin/buffer/bufferPlugin";
import type { WriteBuffer } from "../../../src/core/plugin/buffer/WriteBuffer";
import { getScannerInstance } from "../../../src/scanner/ScannerContainer";
import { ColumnScanner } from "../../../src/scanner";

// BUFFER_MODEL_RUNS / BUFFER_MODEL_OPS widen a local run; CI uses the defaults.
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

interface Values {
  title: string;
  n: number;
}

interface Row extends Values {
  version: number;
}

type HandleState = "new" | "managed" | "removed" | "detached";

interface Handle {
  obj: any;
  state: HandleState;
  /**
   * The values the buffer compares the instance against at flush, or
   * "forced" after merge(), which writes every column it carries.
   */
  baseline: Values | "forced";
}

function valuesOf(obj: any): Values {
  return { title: obj.title, n: obj.n };
}

function sameValues(a: Values, b: Values): boolean {
  return a.title === b.title && a.n === b.n;
}

class Model {
  readonly db = new Map<number, Row>();
  readonly deleted = new Set<number>();
  handles: Handle[] = [];
  pendingDeletes: number[] = [];
  pendingBulkUpdates: Array<{ id: number; title: string }> = [];
  pendingBulkDeletes: number[] = [];

  /** A copy of the model to go back to when a flush is made to fail. */
  save(): () => void {
    const db = new Map([...this.db].map(([id, row]) => [id, { ...row }]));
    const deleted = new Set(this.deleted);
    const handles = this.handles.map((h) => ({ h, state: h.state, baseline: h.baseline }));
    const pending = {
      deletes: [...this.pendingDeletes],
      bulkUpdates: [...this.pendingBulkUpdates],
      bulkDeletes: [...this.pendingBulkDeletes],
    };
    return () => {
      this.db.clear();
      for (const [id, row] of db) this.db.set(id, row);
      this.deleted.clear();
      for (const id of deleted) this.deleted.add(id);
      this.handles = handles.map(({ h, state, baseline }) => {
        h.state = state;
        h.baseline = baseline;
        return h;
      });
      this.pendingDeletes = pending.deletes;
      this.pendingBulkUpdates = pending.bulkUpdates;
      this.pendingBulkDeletes = pending.bulkDeletes;
    };
  }

  managedFor(id: number): Handle | undefined {
    return this.handles.find((h) => h.state === "managed" && h.obj.id === id);
  }

  managed(): Handle[] {
    return this.handles.filter((h) => h.state === "managed");
  }

  /** Applies a successful flush, in the order WriteBuffer.flush() runs. */
  applyFlush(): void {
    // 1. Dirty tracked instances are written; each write bumps @Version.
    for (const h of this.managed()) {
      const dirty = h.baseline === "forced" || !sameValues(valuesOf(h.obj), h.baseline);
      if (!dirty) continue;
      const row = this.db.get(h.obj.id);
      if (!row) throw new Error(`model: managed #${h.obj.id} has no row`);
      if (row.version !== h.obj.version) {
        throw new Error(`model: managed #${h.obj.id} is stale (v${h.obj.version}, row v${row.version})`);
      }
      Object.assign(row, valuesOf(h.obj), { version: row.version + 1 });
    }
    // 2. Persisted instances are inserted. Their ids are only known once the
    //    buffer has run, so the caller completes them in afterFlush().
    // 6. Removed instances' rows are deleted.
    for (const id of this.pendingDeletes) {
      this.db.delete(id);
      this.deleted.add(id);
    }
    this.handles = this.handles.filter((h) => h.state !== "removed");
    // 7. Bulk updates, in queue order; the matching tracked instance follows.
    for (const { id, title } of this.pendingBulkUpdates) {
      const row = this.db.get(id);
      if (!row) continue;
      row.title = title;
      row.version += 1;
    }
    // 8. Bulk deletes; the matching tracked instance is no longer tracked.
    for (const id of this.pendingBulkDeletes) {
      if (!this.db.delete(id)) continue;
      this.deleted.add(id);
      const h = this.managedFor(id);
      if (h) h.state = "detached";
    }
    this.pendingDeletes = [];
    this.pendingBulkUpdates = [];
    this.pendingBulkDeletes = [];
  }

  /** Completes step 2 with the ids the buffer gave, then re-baselines. */
  afterFlush(): void {
    for (const h of this.handles) {
      if (h.state !== "new") continue;
      if (typeof h.obj.id !== "number" || this.db.has(h.obj.id)) {
        throw new Error(`persisted instance got id ${h.obj.id}`);
      }
      this.db.set(h.obj.id, { ...valuesOf(h.obj), version: 1 });
      h.state = "managed";
    }
    for (const h of this.managed()) h.baseline = valuesOf(h.obj);
  }
}

interface RunContext {
  em: any;
  Doc: any;
  table: string;
  bufferOptions: Record<string, unknown>;
}

async function runSequence(ctx: RunContext, seed: number): Promise<void> {
  const rand = prng(seed);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(rand() * items.length)];
  const word = (): string => `t${Math.floor(rand() * 1000)}`;
  const num = (): number => Math.floor(rand() * 100);

  await ctx.em.query(`DELETE FROM "${ctx.table}"`);
  const buf: WriteBuffer = ctx.em.buffer(ctx.bufferOptions);
  const model = new Model();
  const trace: string[] = [];

  const fail = (message: string): never => {
    throw new Error(
      `seed ${seed}, options ${JSON.stringify(ctx.bufferOptions)}: ${message}\n` +
        `replay with BUFFER_MODEL_SEED=${seed}\n` +
        trace.map((line, i) => `  ${i + 1}. ${line}`).join("\n"),
    );
  };

  const label = (h: Handle): string => `${h.state}#${h.obj.id ?? "?"}@${model.handles.indexOf(h)}`;

  // Seed a few rows through the EntityManager, outside the buffer.
  for (let i = 0; i < 3; i++) {
    const saved = await ctx.em.save(ctx.Doc, { title: word(), n: num() });
    model.db.set(saved.id, { title: saved.title, n: saved.n, version: saved.version });
  }

  const checkTracked = (): void => {
    const tracked = new Set(buf.tracked());
    const expected = new Set(model.managed().map((h) => h.obj));
    const missing = [...expected].filter((o) => !tracked.has(o));
    const extra = [...tracked].filter((o) => !expected.has(o));
    if (missing.length > 0 || extra.length > 0) {
      fail(
        `tracked set differs: missing ${JSON.stringify(missing.map((o) => o.id))}, ` +
          `unexpected ${JSON.stringify(extra.map((o) => o.id))}`,
      );
    }
  };

  // Flush events throw once, at the event counted by failAtEvent.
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

  const checkTable = async (): Promise<void> => {
    const rows: any[] = await ctx.em.query(
      `SELECT "id", "title", "n", "version" FROM "${ctx.table}" ORDER BY "id"`,
    );
    const actual = rows.map((r) => `${r.id}:${r.title}:${r.n}:v${r.version}`).join(" ");
    const expected = [...model.db.entries()]
      .sort(([a], [b]) => a - b)
      .map(([id, r]) => `${id}:${r.title}:${r.n}:v${r.version}`)
      .join(" ");
    if (actual !== expected) fail(`table differs\n  expected ${expected}\n  actual   ${actual}`);
  };

  const checkAfterFlush = async (): Promise<void> => {
    await checkTable();
    for (const h of model.managed()) {
      const row = model.db.get(h.obj.id)!;
      const got = `${h.obj.title}:${h.obj.n}:v${h.obj.version}`;
      const want = `${row.title}:${row.n}:v${row.version}`;
      if (got !== want) fail(`instance ${label(h)} is ${got}, its row is ${want}`);
    }
    checkTracked();

    for (const id of model.deleted) {
      const ghost = await buf.findOne(ctx.Doc, { where: { id } });
      if (ghost !== null) fail(`findOne(#${id}) returned a deleted row`);
    }
  };

  type Op = { name: string; when: () => boolean; run: () => Promise<void> | void };
  const committedIds = (): number[] => [...model.db.keys()];
  const loadableIds = (): number[] =>
    committedIds().filter((id) => !model.pendingDeletes.includes(id));
  const inState = (...states: HandleState[]): Handle[] =>
    model.handles.filter((h) => states.includes(h.state));
  const mergeable = (): Handle[] =>
    inState("detached").filter((h) => {
      const row = model.db.get(h.obj.id);
      return (
        row !== undefined &&
        row.version === h.obj.version &&
        !model.managedFor(h.obj.id) &&
        !model.pendingDeletes.includes(h.obj.id)
      );
    });
  const removedBaselines = new Map<Handle, Values | "forced">();

  const ops: Op[] = [
    {
      name: "load",
      when: () => loadableIds().length > 0,
      run: async () => {
        const id = pick(loadableIds());
        const existing = model.managedFor(id);
        trace.push(`load #${id}${existing ? " (managed)" : ""}`);
        const got: any = await buf.findOne(ctx.Doc, { where: { id } });
        if (!got) return fail(`findOne(#${id}) returned null`);
        if (existing) {
          if (got !== existing.obj) fail(`findOne(#${id}) returned a second instance`);
          return;
        }
        const row = model.db.get(id)!;
        if (got.title !== row.title || got.n !== row.n || got.version !== row.version) {
          fail(`findOne(#${id}) loaded ${got.title}:${got.n}:v${got.version}`);
        }
        model.handles.push({ obj: got, state: "managed", baseline: valuesOf(got) });
      },
    },
    {
      name: "modify",
      when: () => inState("managed", "new", "detached", "removed").length > 0,
      run: () => {
        const h = pick(inState("managed", "new", "detached", "removed"));
        const title = word();
        const n = num();
        trace.push(`modify ${label(h)} -> ${title}:${n}`);
        h.obj.title = title;
        h.obj.n = n;
      },
    },
    {
      name: "persist",
      when: () => true,
      run: () => {
        const obj = new ctx.Doc();
        obj.title = word();
        obj.n = num();
        model.handles.push({ obj, state: "new", baseline: valuesOf(obj) });
        trace.push(`persist new ${obj.title}:${obj.n} @${model.handles.length - 1}`);
        buf.persist(obj);
      },
    },
    {
      name: "remove",
      when: () => inState("managed", "new").length > 0,
      run: () => {
        const h = pick(inState("managed", "new"));
        trace.push(`remove ${label(h)}`);
        buf.remove(h.obj);
        if (h.state === "new") {
          model.handles = model.handles.filter((x) => x !== h);
          return;
        }
        removedBaselines.set(h, h.baseline);
        h.state = "removed";
        model.pendingDeletes.push(h.obj.id);
      },
    },
    {
      name: "resurrect",
      when: () => inState("removed").length > 0,
      run: () => {
        const h = pick(inState("removed"));
        trace.push(`persist removed ${label(h)}`);
        buf.persist(h.obj);
        h.state = "managed";
        h.baseline = removedBaselines.get(h)!;
        const i = model.pendingDeletes.indexOf(h.obj.id);
        model.pendingDeletes.splice(i, 1);
      },
    },
    {
      name: "updateMany",
      when: () => committedIds().length > 0,
      run: () => {
        const id = pick(committedIds());
        const title = word();
        trace.push(`updateMany #${id} title=${title}`);
        buf.updateMany(ctx.Doc, { where: { id }, set: { title } });
        model.pendingBulkUpdates.push({ id, title });
      },
    },
    {
      name: "deleteMany",
      when: () => committedIds().length > 1,
      run: () => {
        const id = pick(committedIds());
        trace.push(`deleteMany #${id}`);
        buf.deleteMany(ctx.Doc, { id });
        model.pendingBulkDeletes.push(id);
      },
    },
    {
      name: "detach",
      when: () => inState("managed").length > 0,
      run: () => {
        const h = pick(inState("managed"));
        trace.push(`detach ${label(h)}`);
        buf.detach(h.obj);
        h.state = "detached";
      },
    },
    {
      name: "merge",
      when: () => mergeable().length > 0,
      run: () => {
        const h = pick(mergeable());
        trace.push(`merge ${label(h)}`);
        buf.merge(h.obj);
        h.state = "managed";
        h.baseline = "forced";
      },
    },
    {
      name: "refresh",
      when: () => inState("managed").length > 0,
      run: async () => {
        const h = pick(inState("managed"));
        trace.push(`refresh ${label(h)}`);
        await buf.refresh(h.obj);
        const row = model.db.get(h.obj.id)!;
        if (h.obj.title !== row.title || h.obj.n !== row.n || h.obj.version !== row.version) {
          fail(`refresh left ${label(h)} at ${h.obj.title}:${h.obj.n}:v${h.obj.version}`);
        }
        h.baseline = valuesOf(h.obj);
      },
    },
    {
      name: "failing flush",
      when: () => true,
      run: async () => {
        const at = Math.floor(rand() * 3);
        trace.push(`flush failing at event ${at}`);
        const restoreModel = model.save();
        const before = new Map(
          model.handles.map((h) => [h, `${h.obj.id}:${h.obj.title}:${h.obj.n}:v${h.obj.version}`]),
        );
        model.applyFlush();
        failAtEvent = at;
        eventsSeen = 0;
        injected = false;
        try {
          await buf.flush();
        } catch (e) {
          if (!injected) fail(`flush threw ${(e as any)?.code ?? ""} ${(e as Error).message}`);
        }
        failAtEvent = -1;
        if (!injected) {
          // Fewer events than `at`: the flush ran through.
          model.afterFlush();
          await checkAfterFlush();
          return;
        }
        restoreModel();
        await checkTable();
        for (const [h, was] of before) {
          const now = `${h.obj.id}:${h.obj.title}:${h.obj.n}:v${h.obj.version}`;
          if (now !== was) fail(`failed flush left ${label(h)} at ${now}, it was ${was}`);
        }
        checkTracked();
      },
    },
    {
      name: "flush",
      when: () => true,
      run: async () => {
        trace.push("flush");
        model.applyFlush();
        try {
          await buf.flush();
        } catch (e) {
          fail(`flush threw ${(e as any)?.code ?? ""} ${(e as Error).message}`);
        }
        model.afterFlush();
        await checkAfterFlush();
      },
    },
  ];

  for (let step = 0; step < OPS_PER_RUN; step++) {
    const op = pick(ops.filter((o) => o.when()));
    try {
      await op.run();
    } catch (e) {
      if ((e as Error).message.startsWith(`seed ${seed}`)) throw e;
      fail(`${op.name} threw ${(e as any)?.code ?? ""} ${(e as Error).message}`);
    }
    checkTracked();
  }
  trace.push("flush (final)");
  model.applyFlush();
  try {
    await buf.flush();
  } catch (e) {
    fail(`final flush threw ${(e as any)?.code ?? ""} ${(e as Error).message}`);
  }
  model.afterFlush();
  await checkAfterFlush();
}

describe("[Integration] SQLite: WriteBuffer model-based consistency", () => {
  let conn: TestConnectionResult;
  let Doc: any;
  const table = `bufmodel_${Date.now().toString().slice(-7)}`;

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

        @Entity({ name: table })
        class DocEntity {
          @PrimaryGeneratedColumn() id!: number;
          @Column() title!: string;
          @Column({ type: "int" }) n!: number;
          @Version() version!: number;
        }

        Doc = DocEntity;
        return { entities: [DocEntity] };
      },
    );
  });

  afterAll(async () => {
    if (conn) await conn.cleanup();
  });

  const configs: Array<[string, Record<string, unknown>]> = [
    ["default options", {}],
    ["batchUpdate", { batchUpdate: true }],
    ["batchInsert", { batchInsert: true }],
  ];

  it.each(configs)("keeps rows, instances and tracking consistent (%s)", async (_name, bufferOptions) => {
    for (const seed of SEEDS) {
      await runSequence({ em: conn.em, Doc, table, bufferOptions }, seed);
    }
  });
});
