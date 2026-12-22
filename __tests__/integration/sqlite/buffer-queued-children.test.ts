/**
 * SQLite In-Memory: a child the buffer inserts gets the key of the parent
 * that holds it, whichever way it was queued, and is written once.
 *
 * - A child given to persist() and pushed into a loaded parent's collection
 *   was inserted with a NULL foreign key: the collection step skipped it as
 *   already written. A child queued before its own new parent lost its key
 *   the same way.
 * - A child queued next to its new parent was inserted by the cascade and
 *   then saved again by the persist step: a second write, @Version 2, and
 *   one insert too many in the flush result.
 * - The relations of a new child added to a loaded parent were not cascaded,
 *   so its own new children were dropped.
 * - A cascade left the parent's raw key on the child's relation property
 *   (`file.folder === 3`).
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

const stamp = Date.now().toString().slice(-7);
const tables = {
  folder: `bufqcfolder_${stamp}`,
  file: `bufqcfile_${stamp}`,
  note: `bufqcnote_${stamp}`,
  tree: `bufqctree_${stamp}`,
};

describe("[Integration] SQLite: children queued in a write buffer", () => {
  let conn: TestConnectionResult;
  let Folder: any;
  let File: any;
  let Note: any;
  let Tree: any;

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

        @Entity({ name: tables.folder })
        class FolderEntity {
          @PrimaryGeneratedColumn() id!: number;
          @Column() name!: string;
          @OneToMany(() => FileEntity, { mappedBy: "folder", cascade: true })
          files!: FileEntity[];
        }

        @Entity({ name: tables.file })
        class FileEntity {
          @PrimaryGeneratedColumn() id!: number;
          @Column() name!: string;
          @Version() version!: number;
          @ManyToOne(() => FolderEntity, (f) => f.files)
          @RelationColumn({ name: "folder_id", type: "int", nullable: true })
          folder!: FolderEntity | null;
          @OneToMany(() => NoteEntity, { mappedBy: "file", cascade: true })
          notes!: NoteEntity[];
        }

        @Entity({ name: tables.note })
        class NoteEntity {
          @PrimaryGeneratedColumn() id!: number;
          @Column() body!: string;
          // Required: a note can only be inserted with its key.
          @ManyToOne(() => FileEntity, (f) => f.notes)
          @RelationColumn({ name: "file_id", type: "int", nullable: false })
          file!: FileEntity;
        }

        @Entity({ name: tables.tree })
        class TreeEntity {
          @PrimaryGeneratedColumn() id!: number;
          @Column() name!: string;
          @ManyToOne(() => TreeEntity, (t) => t.children)
          @RelationColumn({ name: "parent_id", type: "int", nullable: true })
          parent!: TreeEntity | null;
          @OneToMany(() => TreeEntity, { mappedBy: "parent", cascade: true })
          children!: TreeEntity[];
        }

        Folder = FolderEntity;
        File = FileEntity;
        Note = NoteEntity;
        Tree = TreeEntity;
        return { entities: [FolderEntity, FileEntity, NoteEntity, TreeEntity] };
      },
    );
  });

  afterAll(async () => {
    if (conn) await conn.cleanup();
  });

  beforeEach(async () => {
    for (const t of [tables.note, tables.file, tables.folder, tables.tree]) {
      await conn.em.query(`DELETE FROM "${t}"`);
    }
  });

  const make = (Class: any, values: Record<string, unknown>): any =>
    Object.assign(new Class(), values);
  const files = (): Promise<any[]> =>
    conn.em.query(`SELECT "name", "version", "folder_id" FROM "${tables.file}" ORDER BY "id"`) as any;
  const notes = (): Promise<any[]> =>
    conn.em.query(`SELECT "body", "file_id" FROM "${tables.note}" ORDER BY "id"`) as any;
  const loadFolder = async (buf: WriteBuffer): Promise<any> => {
    const { id } = (await conn.em.save(Folder, { name: "docs" })) as any;
    return buf.findOne(Folder, { where: { id }, relations: ["files"] } as any);
  };
  const recordEvents = (buf: WriteBuffer): string[] => {
    const events: string[] = [];
    for (const type of ["preInsert", "postInsert", "preUpdate", "postUpdate"] as const) {
      buf.onFlushEvent(type, (e) => {
        events.push(`${type} ${(e.instance as any).name ?? (e.instance as any).body}`);
      });
    }
    return events;
  };

  const modes: Array<[string, Record<string, unknown>]> = [
    ["default", {}],
    ["batchInsert + batchUpdate", { batchInsert: true, batchUpdate: true }],
  ];

  describe.each(modes)("%s", (_name, options) => {
    it("gives a persisted child the key of the loaded parent it was added to", async () => {
      const buf = conn.em.buffer(options);
      const folder = await loadFolder(buf);
      const file = make(File, { name: "a" });
      buf.persist(file);
      folder.files.push(file);
      const events = recordEvents(buf);

      const result = await buf.flush();

      expect(await files()).toEqual([{ name: "a", version: 1, folder_id: folder.id }]);
      expect(result).toEqual({ inserts: 1, updates: 0, deletes: 0 });
      expect(events).toEqual(["preInsert a", "postInsert a"]);
      expect(await buf.flush()).toEqual({ inserts: 0, updates: 0, deletes: 0 });
    });

    it("writes it once when the parent has changes of its own", async () => {
      const buf = conn.em.buffer(options);
      const folder = await loadFolder(buf);
      const file = make(File, { name: "a" });
      folder.name = "renamed";
      folder.files.push(file);
      buf.persist(file);

      const result = await buf.flush();

      expect(await files()).toEqual([{ name: "a", version: 1, folder_id: folder.id }]);
      expect(result).toEqual({ inserts: 1, updates: 1, deletes: 0 });
      expect(file.version).toBe(1);
    });

    it("writes a child persisted next to its new parent once", async () => {
      const buf = conn.em.buffer(options);
      const file = make(File, { name: "a" });
      const folder = make(Folder, { name: "docs", files: [file] });
      buf.persist(file);
      buf.persist(folder);
      const events = recordEvents(buf);

      const result = await buf.flush();

      expect(await files()).toEqual([{ name: "a", version: 1, folder_id: folder.id }]);
      expect(result).toEqual({ inserts: 2, updates: 0, deletes: 0 });
      expect(events.filter((e) => e.endsWith(" a"))).toEqual(["preInsert a", "postInsert a"]);
      expect(file.version).toBe(1);
    });

    it("inserts a persisted child whose key is required", async () => {
      const buf = conn.em.buffer(options);
      const { id } = (await conn.em.save(File, { name: "a" })) as any;
      const file: any = await buf.findOne(File, { where: { id }, relations: ["notes"] } as any);
      const added = make(Note, { body: "added" });
      buf.persist(added);
      file.notes.push(added);
      const withNew = make(Note, { body: "with a new file" });
      buf.persist(withNew);
      const newFile = make(File, { name: "b", notes: [withNew] });
      buf.persist(newFile);

      await buf.flush();

      expect(await notes()).toEqual([
        { body: "added", file_id: file.id },
        { body: "with a new file", file_id: newFile.id },
      ]);
    });

    it("links a child queued before its own new parent", async () => {
      const buf = conn.em.buffer(options);
      const leaf = make(Tree, { name: "leaf" });
      const branch = make(Tree, { name: "branch", children: [leaf] });
      const root = make(Tree, { name: "root", children: [branch] });
      buf.persist(leaf);
      buf.persist(branch);
      buf.persist(root);

      const result = await buf.flush();

      const rows: any[] = (await conn.em.query(
        `SELECT "name", "parent_id" FROM "${tables.tree}" ORDER BY "name"`,
      )) as any;
      expect(rows).toEqual([
        { name: "branch", parent_id: root.id },
        { name: "leaf", parent_id: branch.id },
        { name: "root", parent_id: null },
      ]);
      expect(result.inserts).toBe(3);
      expect(await buf.flush()).toEqual({ inserts: 0, updates: 0, deletes: 0 });
    });

    it("cascades the relations of a new child added to a loaded parent", async () => {
      const buf = conn.em.buffer(options);
      const folder = await loadFolder(buf);
      const note = make(Note, { body: "n" });
      const file = make(File, { name: "a", notes: [note] });
      folder.files.push(file);

      const result = await buf.flush();

      expect(await files()).toEqual([{ name: "a", version: 1, folder_id: folder.id }]);
      expect(await notes()).toEqual([{ body: "n", file_id: file.id }]);
      expect(result.inserts).toBe(2);
      note.body = "edited";
      await buf.flush();
      expect(await notes()).toEqual([{ body: "edited", file_id: file.id }]);
    });

    it("inserts a persisted child that a cascade reaches through another new row", async () => {
      const buf = conn.em.buffer(options);
      const folder = await loadFolder(buf);
      const note = make(Note, { body: "n" });
      const file = make(File, { name: "a", notes: [note] });
      folder.name = "renamed";
      folder.files.push(file);
      buf.persist(note);

      const result = await buf.flush();

      expect(await notes()).toEqual([{ body: "n", file_id: file.id }]);
      expect(result).toEqual({ inserts: 2, updates: 1, deletes: 0 });
    });
  });

  it("points the child's relation at its parent, not at a raw key", async () => {
    const buf = conn.em.buffer();
    const loaded = await loadFolder(buf);
    const inserted = make(File, { name: "a" });
    loaded.files.push(inserted);
    const nested = make(File, { name: "b" });
    const fresh = make(Folder, { name: "new", files: [nested] });
    buf.persist(fresh);

    await buf.flush();

    expect(inserted.folder).toBe(loaded);
    expect(nested.folder).toBe(fresh);
    // The back-reference stays out of a serialized graph.
    expect(JSON.parse(JSON.stringify(fresh)).files).toEqual([
      expect.not.objectContaining({ folder: expect.anything() }),
    ]);
  });

  it("takes a relation or a key set on the child after the flush", async () => {
    const buf = conn.em.buffer();
    const a = make(Folder, { name: "a", files: [make(File, { name: "x" }), make(File, { name: "y" })] });
    const b = make(Folder, { name: "b", files: [] });
    buf.persist(a).persist(b);
    await buf.flush();

    const [x, y] = a.files;
    x.folder = b;
    y.folderId = b.id;
    a.files = [];
    // An assigned relation is an ordinary property again.
    expect(Object.keys(x)).toContain("folder");
    await buf.flush();

    expect(await files()).toEqual([
      expect.objectContaining({ name: "x", folder_id: b.id }),
      expect.objectContaining({ name: "y", folder_id: b.id }),
    ]);
  });

  it.each(modes)("updates a child moved on both sides of the relation once (%s)", async (_name, options) => {
    const buf = conn.em.buffer(options);
    const from = make(Folder, { name: "from", files: [make(File, { name: "a" })] });
    const to = make(Folder, { name: "to", files: [] });
    buf.persist(from).persist(to);
    await buf.flush();
    const [file] = from.files;
    const updates: unknown[] = [];
    buf.onFlushEvent("postUpdate", (event) => {
      updates.push(event.instance);
    });

    from.files = [];
    to.files.push(file);
    file.folder = to;

    expect(await buf.flush()).toEqual({ inserts: 0, updates: 1, deletes: 0 });
    expect(updates).toEqual([file]);
    expect(await files()).toEqual([expect.objectContaining({ name: "a", folder_id: to.id })]);
  });

  it("points a moved child's relation at the parent it moved to", async () => {
    const seed = conn.em.buffer();
    const from = make(Folder, { name: "from", files: [make(File, { name: "a" })] });
    const to = make(Folder, { name: "to", files: [] });
    seed.persist(from).persist(to);
    await seed.flush();

    const buf = conn.em.buffer();
    const a: any = await buf.findOne(Folder, { where: { id: from.id }, relations: ["files"] } as any);
    const b: any = await buf.findOne(Folder, { where: { id: to.id }, relations: ["files"] } as any);
    const [file] = a.files.splice(0, 1);
    b.files.push(file);
    await buf.flush();

    expect(await file.folder).toBe(b);
    file.name = "edited";
    await buf.flush();
    expect(await files()).toEqual([
      expect.objectContaining({ name: "edited", folder_id: to.id }),
    ]);
  });

  it("leaves the child as it was when the flush fails, and writes it on the retry", async () => {
    const buf = conn.em.buffer();
    const folder = await loadFolder(buf);
    const file = make(File, { name: "a" });
    buf.persist(file);
    folder.files.push(file);
    let fail = true;
    buf.onFlushEvent("postInsert", () => {
      if (fail) throw new Error("injected");
    });

    await expect(buf.flush()).rejects.toThrow("injected");
    expect(Object.getOwnPropertyDescriptor(file, "folder")?.value).toBeUndefined();
    expect(file.id).toBeUndefined();
    expect(await files()).toEqual([]);

    fail = false;
    await buf.flush();
    expect(await files()).toEqual([{ name: "a", version: 1, folder_id: folder.id }]);
  });

  it("previews a persisted child once, with the key of its loaded parent", async () => {
    const buf = conn.em.buffer();
    const folder = await loadFolder(buf);
    const file = make(File, { name: "a" });
    buf.persist(file);
    folder.files.push(file);
    const other = make(File, { name: "b" });
    buf.persist(make(Folder, { name: "new", files: [other] }));
    buf.persist(other);

    const entries = buf.preview();

    expect(entries.filter((e) => e.entity === File.name)).toEqual([
      { action: "insert", entity: File.name, data: { name: "a", folderId: folder.id } },
      { action: "insert", entity: File.name, data: { name: "b" } },
    ]);
    // Reading the preview changes nothing on the instance.
    expect(Object.keys(file)).toEqual(["name"]);
  });
});
