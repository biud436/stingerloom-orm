/**
 * SQLite In-Memory: model-based consistency check of the WriteBuffer over a
 * one-to-many relation with cascade and orphan removal.
 *
 * A folder holds files through `@OneToMany(..., { cascade: true })`. Seeded
 * random sequences load folders with their files, or without them and assign
 * new and moved files instead, rename both, add, drop and
 * move files between folders (including a folder not flushed yet), persist
 * and remove folders, persist files on their own (in a folder or in none),
 * and flush. A reference model states what each flush must write. After every
 * flush the suite compares the model with the two tables, every managed
 * instance and its `files` array, and the set of instances the buffer tracks;
 * a file's `@Version` must show it was inserted once and updated only when it
 * changed. A PK `findOne` of a tracked file must return that instance, and
 * one of a deleted row must miss. Some flushes are made to
 * fail at a random flush event: nothing may change then, and the next flush
 * must still do all the queued work.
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
  ManyToOne,
  OneToMany,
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

type FolderState = "managed" | "new" | "removed";

/** The folder id of a row moving to a folder the flush has yet to insert. */
const PENDING_FOLDER = -1;

interface FolderHandle {
  obj: any;
  state: FolderState;
  /** The name and file list the buffer compares the folder against. */
  name: string;
  files: Set<any>;
  /** Its files were assigned, not loaded: its table rows may be more. */
  partial?: boolean;
}

class Model {
  readonly folders = new Map<number, { name: string }>();
  readonly files = new Map<number, { name: string; folderId: number | null }>();
  readonly deletedFolders = new Set<number>();
  readonly deletedFiles = new Set<number>();
  folderHandles: FolderHandle[] = [];
  /** Tracked files and the name the buffer compares each against. */
  trackedFiles = new Map<any, string>();
  /** Files given to persist() on their own and not flushed yet. */
  readonly queuedFiles = new Set<any>();

  save(): () => void {
    const folders = new Map([...this.folders].map(([id, r]) => [id, { ...r }]));
    const files = new Map([...this.files].map(([id, r]) => [id, { ...r }]));
    const deletedFolders = new Set(this.deletedFolders);
    const deletedFiles = new Set(this.deletedFiles);
    const handles = this.folderHandles.map((h) => ({
      h,
      state: h.state,
      name: h.name,
      files: new Set(h.files),
    }));
    const trackedFiles = new Map(this.trackedFiles);
    const queuedFiles = new Set(this.queuedFiles);
    return () => {
      const restore = <K, V>(target: Map<K, V> | Set<K>, from: Map<K, V> | Set<K>): void => {
        target.clear();
        if (target instanceof Map) for (const [k, v] of from as Map<K, V>) target.set(k, v);
        else for (const k of from as Set<K>) target.add(k);
      };
      restore(this.folders, folders);
      restore(this.files, files);
      restore(this.deletedFolders, deletedFolders);
      restore(this.deletedFiles, deletedFiles);
      this.folderHandles = handles.map(({ h, state, name, files: list }) => {
        h.state = state;
        h.name = name;
        h.files = list;
        return h;
      });
      this.trackedFiles = trackedFiles;
      restore(this.queuedFiles, queuedFiles);
    };
  }

  /** The files the buffer knows that no managed or new folder holds. */
  looseFiles(): any[] {
    const held = new Set(this.inState("managed", "new").flatMap((h) => h.obj.files));
    return [...new Set([...this.queuedFiles, ...this.trackedFiles.keys()])].filter((f) => !held.has(f));
  }

  inState(...states: FolderState[]): FolderHandle[] {
    return this.folderHandles.filter((h) => states.includes(h.state));
  }

  private deleteFile(id: number): void {
    this.files.delete(id);
    this.deletedFiles.add(id);
  }

  /** Applies a successful flush, in the order WriteBuffer.flush() runs. */
  applyFlush(): void {
    // 1. Renamed tracked folders and files are written.
    for (const h of this.inState("managed")) {
      if (h.obj.name !== h.name) this.folders.get(h.obj.id)!.name = h.obj.name;
    }
    for (const [obj, name] of this.trackedFiles) {
      if (obj.name !== name) this.files.get(obj.id)!.name = obj.name;
    }
    // 2 and 4. A file with a row that a managed or persisted folder now
    // holds, and did not before, moves to that folder; one a managed folder
    // dropped without any other folder taking it is an orphan.
    const takenBy = new Map<any, FolderHandle>();
    for (const h of this.inState("managed", "new")) {
      for (const obj of h.obj.files) {
        if (obj.id !== undefined && !h.files.has(obj)) takenBy.set(obj, h);
      }
    }
    for (const h of this.inState("managed")) {
      for (const obj of h.files) {
        if (!h.obj.files.includes(obj) && !takenBy.has(obj)) this.deleteFile(obj.id);
      }
    }
    // A folder being persisted has no id yet; the row is moved off its old
    // folder now (step 2 runs before the deletes) and given the id later.
    for (const [obj, h] of takenBy) {
      this.files.get(obj.id)!.folderId = h.state === "managed" ? h.obj.id : PENDING_FOLDER;
    }
    // 5 and 6. A removed folder's row goes, and so do the rows of the files
    // still pointing at it.
    for (const h of this.inState("removed")) {
      this.folders.delete(h.obj.id);
      this.deletedFolders.add(h.obj.id);
      for (const [id, row] of [...this.files]) {
        if (row.folderId === h.obj.id) this.deleteFile(id);
      }
    }
    this.folderHandles = this.folderHandles.filter((h) => h.state !== "removed");
    this.pendingMoves = [...takenBy].filter(([, h]) => h.state === "new");
  }

  private pendingMoves: Array<[any, FolderHandle]> = [];

  /** Completes the inserts with the ids the buffer gave, then re-baselines. */
  afterFlush(fail: (message: string) => never): void {
    const fresh = (id: unknown, rows: Map<number, unknown>): boolean =>
      typeof id === "number" && !rows.has(id);
    for (const h of this.inState("new")) {
      if (!fresh(h.obj.id, this.folders)) fail(`persisted folder got id ${h.obj.id}`);
      this.folders.set(h.obj.id, { name: h.obj.name });
      h.state = "managed";
    }
    for (const [obj, h] of this.pendingMoves) this.files.get(obj.id)!.folderId = h.obj.id;
    this.pendingMoves = [];
    const known = [...this.trackedFiles.keys(), ...this.queuedFiles];
    this.trackedFiles = new Map();
    for (const h of this.inState("managed")) {
      for (const obj of h.obj.files) {
        if (!this.files.has(obj.id)) {
          if (!fresh(obj.id, this.files)) fail(`inserted file got id ${obj.id}`);
          this.files.set(obj.id, { name: obj.name, folderId: h.obj.id });
        }
        this.trackedFiles.set(obj, obj.name);
      }
      h.name = h.obj.name;
      h.files = new Set(h.obj.files);
    }
    // A file queued on its own is inserted without a folder. It stays
    // tracked, as does any other file whose row the flush left alone.
    for (const obj of this.queuedFiles) {
      if (this.files.has(obj.id)) continue;
      if (!fresh(obj.id, this.files)) fail(`persisted file got id ${obj.id}`);
      this.files.set(obj.id, { name: obj.name, folderId: null });
    }
    this.queuedFiles.clear();
    for (const obj of known) {
      if (this.files.has(obj.id)) this.trackedFiles.set(obj, obj.name);
    }
  }
}

interface RunContext {
  em: any;
  Folder: any;
  File: any;
  folderTable: string;
  fileTable: string;
  bufferOptions: Record<string, unknown>;
}

async function runSequence(ctx: RunContext, seed: number): Promise<void> {
  const rand = prng(seed);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(rand() * items.length)];
  const word = (): string => `n${Math.floor(rand() * 1000)}`;

  await ctx.em.query(`DELETE FROM "${ctx.fileTable}"`);
  await ctx.em.query(`DELETE FROM "${ctx.folderTable}"`);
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
  const fname = (h: FolderHandle): string =>
    `${h.state} folder#${h.obj.id ?? "?"}@${model.folderHandles.indexOf(h)}`;
  const filename = (obj: any): string => `file#${obj.id ?? "?"}(${obj.name})`;

  for (let i = 0; i < 3; i++) {
    const folder = await ctx.em.save(ctx.Folder, { name: word() });
    model.folders.set(folder.id, { name: folder.name });
    const count = Math.floor(rand() * 3);
    for (let j = 0; j < count; j++) {
      const file = await ctx.em.save(ctx.File, { name: word(), folder });
      model.files.set(file.id, { name: file.name, folderId: folder.id });
    }
  }

  const checkTracked = (): void => {
    const tracked = new Set(buf.tracked());
    const expected = new Set<any>([
      ...model.inState("managed").map((h) => h.obj),
      ...model.trackedFiles.keys(),
    ]);
    const describe = (o: any): string => `${o instanceof ctx.Folder ? "folder" : "file"}#${o.id}`;
    const missing = [...expected].filter((o) => !tracked.has(o)).map(describe);
    const extra = [...tracked].filter((o) => !expected.has(o)).map(describe);
    if (missing.length > 0 || extra.length > 0) {
      fail(`tracked set differs: missing [${missing.join(", ")}], unexpected [${extra.join(", ")}]`);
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

  const checkTables = async (): Promise<void> => {
    const folders: any[] = await ctx.em.query(
      `SELECT "id", "name" FROM "${ctx.folderTable}" ORDER BY "id"`,
    );
    const files: any[] = await ctx.em.query(
      `SELECT "id", "name", "folder_id" FROM "${ctx.fileTable}" ORDER BY "id"`,
    );
    const actual =
      folders.map((r) => `${r.id}:${r.name}`).join(" ") +
      " | " +
      files.map((r) => `${r.id}:${r.name}>${r.folder_id}`).join(" ");
    const expected =
      [...model.folders].sort(([a], [b]) => a - b).map(([id, r]) => `${id}:${r.name}`).join(" ") +
      " | " +
      [...model.files]
        .sort(([a], [b]) => a - b)
        .map(([id, r]) => `${id}:${r.name}>${r.folderId}`)
        .join(" ");
    if (actual !== expected) fail(`tables differ\n  expected ${expected}\n  actual   ${actual}`);
  };

  /** What each file row held after the last flush, to judge its @Version. */
  let written = new Map<number, { name: string; folder: number | null; version: number }>();
  const checkVersions = async (): Promise<void> => {
    const rows: any[] = await ctx.em.query(
      `SELECT "id", "name", "folder_id", "version" FROM "${ctx.fileTable}"`,
    );
    const now = new Map(rows.map((r) => [r.id, { name: r.name, folder: r.folder_id, version: r.version }]));
    for (const [id, row] of now) {
      const before = written.get(id);
      const changes = before ? Number(before.name !== row.name) + Number(before.folder !== row.folder) : 0;
      const least = before ? before.version + Math.min(changes, 1) : 1;
      const most = before ? before.version + changes : 1;
      if (row.version < least || row.version > most) {
        fail(`file#${id} is at version ${row.version}, expected ${least} to ${most}`);
      }
    }
    for (const obj of model.trackedFiles.keys()) {
      const version = now.get(obj.id)?.version;
      if (obj.version !== version) fail(`${filename(obj)} holds version ${obj.version}, its row ${version}`);
    }
    written = now;
  };

  const checkAfterFlush = async (): Promise<void> => {
    await checkTables();
    await checkVersions();
    for (const h of model.inState("managed")) {
      if (h.obj.name !== model.folders.get(h.obj.id)!.name) fail(`${fname(h)} name is ${h.obj.name}`);
      const held = h.obj.files.map((f: any) => f.id).sort((a: number, b: number) => a - b);
      const rows = [...model.files]
        .filter(([, r]) => r.folderId === h.obj.id)
        .map(([id]) => id)
        .sort((a, b) => a - b);
      const agree = h.partial ? held.every((id: number) => rows.includes(id)) : held.join() === rows.join();
      if (!agree) {
        fail(`${fname(h)} holds files [${held}], its rows are [${rows}]`);
      }
    }
    for (const obj of model.trackedFiles.keys()) {
      if (obj.name !== model.files.get(obj.id)?.name) fail(`${filename(obj)} differs from its row`);
    }
    checkTracked();
    for (const obj of model.trackedFiles.keys()) {
      const got = await buf.findOne(ctx.File, { where: { id: obj.id } });
      if (got !== obj) fail(`findOne(file#${obj.id}) did not return the tracked instance`);
    }
    for (const id of model.deletedFiles) {
      if ((await buf.findOne(ctx.File, { where: { id } })) !== null) fail(`findOne(file#${id}) found a deleted row`);
    }
    for (const id of model.deletedFolders) {
      if ((await buf.findOne(ctx.Folder, { where: { id } })) !== null) fail(`findOne(folder#${id}) found a deleted row`);
    }
  };

  const newFile = (): any => {
    const obj = new ctx.File();
    obj.name = word();
    return obj;
  };
  const loadable = (): number[] =>
    [...model.folders.keys()].filter(
      (id) => !model.folderHandles.some((h) => h.obj.id === id),
    );
  const withFiles = (...states: FolderState[]): FolderHandle[] =>
    model.inState(...states).filter((h) => h.obj.files.length > 0);
  const allFiles = (): any[] => [
    ...model.inState("managed", "new").flatMap((h) => h.obj.files),
    ...model.looseFiles(),
  ];

  type Op = { name: string; when: () => boolean; run: () => Promise<void> | void };
  const ops: Op[] = [
    {
      name: "load folder",
      when: () => loadable().length > 0,
      run: async () => {
        const id = pick(loadable());
        trace.push(`load folder#${id} with files`);
        const got: any = await buf.findOne(ctx.Folder, { where: { id }, relations: ["files"] });
        if (!got) return fail(`findOne(folder#${id}) returned null`);
        model.folderHandles.push({ obj: got, state: "managed", name: got.name, files: new Set(got.files) });
        for (const obj of got.files) model.trackedFiles.set(obj, obj.name);
      },
    },
    {
      name: "load folder and assign files",
      when: () => loadable().length > 0,
      run: async () => {
        const id = pick(loadable());
        const got: any = await buf.findOne(ctx.Folder, { where: { id } });
        if (!got) return fail(`findOne(folder#${id}) returned null`);
        const files = Array.from({ length: Math.floor(rand() * 2) }, newFile);
        const loose = model.looseFiles();
        if (loose.length > 0 && rand() < 0.5) files.push(pick(loose));
        const from = withFiles("managed", "new");
        if (from.length > 0 && rand() < 0.5) files.push(pick(from).obj.files.shift());
        got.files = files;
        model.folderHandles.push({ obj: got, state: "managed", name: got.name, files: new Set(), partial: true });
        trace.push(`load folder#${id} and assign ${files.map(filename).join(", ") || "no files"}`);
      },
    },
    {
      name: "rename folder",
      when: () => model.inState("managed", "new").length > 0,
      run: () => {
        const h = pick(model.inState("managed", "new"));
        h.obj.name = word();
        trace.push(`rename ${fname(h)} -> ${h.obj.name}`);
      },
    },
    {
      name: "rename file",
      when: () => allFiles().length > 0,
      run: () => {
        const obj = pick(allFiles());
        const was = filename(obj);
        obj.name = word();
        trace.push(`rename ${was} -> ${obj.name}`);
      },
    },
    {
      name: "add file",
      when: () => model.inState("managed", "new").length > 0,
      run: () => {
        const h = pick(model.inState("managed", "new"));
        const obj = newFile();
        h.obj.files.push(obj);
        trace.push(`add new ${filename(obj)} to ${fname(h)}`);
      },
    },
    {
      name: "drop file",
      when: () => withFiles("managed", "new").length > 0,
      run: () => {
        const h = pick(withFiles("managed", "new"));
        const [obj] = h.obj.files.splice(Math.floor(rand() * h.obj.files.length), 1);
        trace.push(`drop ${filename(obj)} from ${fname(h)}`);
      },
    },
    {
      name: "move file",
      when: () => withFiles("managed", "new").length > 0 && model.inState("managed", "new").length > 1,
      run: () => {
        const from = pick(withFiles("managed", "new"));
        const to = pick(model.inState("managed", "new").filter((h) => h !== from));
        const [obj] = from.obj.files.splice(Math.floor(rand() * from.obj.files.length), 1);
        to.obj.files.push(obj);
        trace.push(`move ${filename(obj)} from ${fname(from)} to ${fname(to)}`);
      },
    },
    {
      name: "persist file",
      when: () => true,
      run: () => {
        const obj = newFile();
        const folders = model.inState("managed", "new");
        const h = folders.length > 0 && rand() < 0.7 ? pick(folders) : undefined;
        trace.push(`persist new ${filename(obj)} ${h ? `in ${fname(h)}` : "in no folder"}`);
        h?.obj.files.push(obj);
        model.queuedFiles.add(obj);
        buf.persist(obj);
      },
    },
    {
      name: "file a loose file",
      when: () => model.looseFiles().length > 0 && model.inState("managed", "new").length > 0,
      run: () => {
        const obj = pick(model.looseFiles());
        const h = pick(model.inState("managed", "new"));
        h.obj.files.push(obj);
        trace.push(`put loose ${filename(obj)} in ${fname(h)}`);
      },
    },
    {
      name: "persist folder",
      when: () => true,
      run: () => {
        const obj = new ctx.Folder();
        obj.name = word();
        obj.files = Array.from({ length: Math.floor(rand() * 3) }, newFile);
        model.folderHandles.push({ obj, state: "new", name: obj.name, files: new Set() });
        trace.push(`persist new folder ${obj.name} with ${obj.files.length} files`);
        buf.persist(obj);
      },
    },
    {
      name: "remove folder",
      when: () => model.inState("managed", "new").length > 0,
      run: () => {
        const h = pick(model.inState("managed", "new"));
        trace.push(`remove ${fname(h)}`);
        buf.remove(h.obj);
        if (h.state === "new") {
          model.folderHandles = model.folderHandles.filter((x) => x !== h);
          return;
        }
        h.state = "removed";
      },
    },
    {
      name: "failing flush",
      when: () => true,
      run: async () => {
        const at = Math.floor(rand() * 3);
        trace.push(`flush failing at event ${at}`);
        const restoreModel = model.save();
        const shape = (): string =>
          model.folderHandles
            .map((h) => `${h.obj.id}:${h.obj.name}[${h.obj.files.map((f: any) => `${f.id}:${f.name}:${f.version}`)}]`)
            .concat(model.looseFiles().map((f) => `${f.id}:${f.name}:${f.version}`))
            .join(" ");
        const before = shape();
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
          model.afterFlush(fail);
          await checkAfterFlush();
          return;
        }
        restoreModel();
        await checkTables();
        const after = shape();
        if (after !== before) fail(`failed flush changed instances\n  before ${before}\n  after  ${after}`);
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
        model.afterFlush(fail);
        await checkAfterFlush();
      },
    },
  ];

  await checkVersions();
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
  model.afterFlush(fail);
  await checkAfterFlush();
}

describe("[Integration] SQLite: WriteBuffer model-based consistency over relations", () => {
  let conn: TestConnectionResult;
  let Folder: any;
  let File: any;
  const stamp = Date.now().toString().slice(-7);
  const folderTable = `bufmodelfolder_${stamp}`;
  const fileTable = `bufmodelfile_${stamp}`;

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

        @Entity({ name: folderTable })
        class FolderEntity {
          @PrimaryGeneratedColumn() id!: number;
          @Column() name!: string;
          @OneToMany(() => FileEntity, { mappedBy: "folder", cascade: true })
          files!: FileEntity[];
        }

        @Entity({ name: fileTable })
        class FileEntity {
          @PrimaryGeneratedColumn() id!: number;
          @Column() name!: string;
          @Version() version!: number;
          @ManyToOne(() => FolderEntity, (f) => f.files)
          @RelationColumn({ name: "folder_id", type: "int", nullable: true })
          folder!: FolderEntity;
        }

        Folder = FolderEntity;
        File = FileEntity;
        return { entities: [FolderEntity, FileEntity] };
      },
    );
  });

  afterAll(async () => {
    if (conn) await conn.cleanup();
  });

  const configs: Array<[string, Record<string, unknown>]> = [
    ["orphanRemoval", { orphanRemoval: true }],
    ["orphanRemoval + batchInsert", { orphanRemoval: true, batchInsert: true }],
    ["orphanRemoval + batchUpdate", { orphanRemoval: true, batchUpdate: true }],
  ];

  it.each(configs)("keeps rows, instances and tracking consistent (%s)", async (_name, bufferOptions) => {
    for (const seed of SEEDS) {
      await runSequence({ em: conn.em, Folder, File, folderTable, fileTable, bufferOptions }, seed);
    }
  }, 60_000);
});
