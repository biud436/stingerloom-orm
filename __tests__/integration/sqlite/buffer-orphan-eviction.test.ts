/**
 * SQLite In-Memory: rows a buffer flush deletes leave the identity map.
 *
 * Orphan removal deleted a child's row but kept the child tracked, so a PK
 * findOne kept serving the deleted row and an edit to the child made the
 * next flush fail with ORM_ENTITY_NOT_FOUND. And when a flush failed after a
 * DELETE had evicted a tracked entity, the rollback brought the row back but
 * the entity stayed untracked.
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
} from "../../../src";
import { bufferPlugin } from "../../../src/core/plugin/buffer/bufferPlugin";
import type { WriteBuffer } from "../../../src/core/plugin/buffer/WriteBuffer";
import { getScannerInstance } from "../../../src/scanner/ScannerContainer";
import { ColumnScanner } from "../../../src/scanner";

function shortTableName(prefix: string): string {
  return `${prefix}_${Date.now().toString().slice(-7)}`;
}

describe("[Integration] SQLite: buffer eviction of deleted rows", () => {
  let conn: TestConnectionResult;
  let Folder: any;
  let File: any;
  let Label: any;

  beforeAll(async () => {
    const folderTable = shortTableName("bufevfolder");
    const fileTable = shortTableName("bufevfile");
    const labelTable = shortTableName("bufevlabel");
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
          @ManyToOne(() => FolderEntity, (f) => f.files)
          @RelationColumn({ name: "folder_id", type: "int", nullable: true })
          folder!: FolderEntity;
        }

        @Entity({ name: labelTable })
        class LabelEntity {
          @PrimaryGeneratedColumn() id!: number;
          @Column() text!: string;
        }

        Folder = FolderEntity;
        File = FileEntity;
        Label = LabelEntity;
        return { entities: [FolderEntity, FileEntity, LabelEntity] };
      },
    );
  });

  afterAll(async () => {
    if (conn) await conn.cleanup();
  });

  async function seedFolder(): Promise<{ folderId: number; fileId: number }> {
    const folder: any = await conn.em.save(Folder, { name: "docs" });
    const file: any = await conn.em.save(File, { name: "a.txt", folder });
    return { folderId: folder.id, fileId: file.id };
  }

  it("stops serving and tracking a child orphan removal deleted", async () => {
    const { folderId, fileId } = await seedFolder();
    const buf: WriteBuffer = (conn.em as any).buffer({ orphanRemoval: true });
    const folder: any = await buf.findOne(Folder, { where: { id: folderId }, relations: ["files"] });
    const file = folder.files[0];

    folder.files.splice(0, 1);
    const result = await buf.flush();

    expect(result.deletes).toBe(1);
    expect(await conn.em.findOne(File, { where: { id: fileId } })).toBeNull();
    expect(buf.tracked()).not.toContain(file);
    expect(await buf.findOne(File, { where: { id: fileId } })).toBeNull();
  });

  it("writes nothing for an edit to a child orphan removal deleted", async () => {
    const { folderId, fileId } = await seedFolder();
    const buf: WriteBuffer = (conn.em as any).buffer({ orphanRemoval: true });
    const folder: any = await buf.findOne(Folder, { where: { id: folderId }, relations: ["files"] });
    const file = folder.files[0];
    folder.files.splice(0, 1);
    await buf.flush();

    file.name = "b.txt";

    await expect(buf.flush()).resolves.toEqual({ updates: 0, inserts: 0, deletes: 0 });
    expect(await conn.em.findOne(File, { where: { id: fileId } })).toBeNull();
  });

  it("tracks an entity again when the flush that deleted it fails", async () => {
    const label: any = await conn.em.save(Label, { text: "red" });
    const buf: WriteBuffer = (conn.em as any).buffer();
    const loaded: any = await buf.findOne(Label, { where: { id: label.id } });
    buf.delete(Label, { id: label.id });
    let failing = true;
    buf.onFlushEvent("postDelete", () => {
      if (failing) throw new Error("listener failed");
    });

    await expect(buf.flush()).rejects.toThrow("listener failed");

    expect(buf.tracked()).toContain(loaded);
    expect(await buf.findOne(Label, { where: { id: label.id } })).toBe(loaded);

    failing = false;
    await buf.flush();
    expect(await conn.em.findOne(Label, { where: { id: label.id } })).toBeNull();
    expect(buf.tracked()).not.toContain(loaded);
  });

  it("deletes an orphan on the retry after a failed flush", async () => {
    const { folderId, fileId } = await seedFolder();
    const other: any = await conn.em.save(Label, { text: "blue" });
    const buf: WriteBuffer = (conn.em as any).buffer({ orphanRemoval: true });
    const folder: any = await buf.findOne(Folder, { where: { id: folderId }, relations: ["files"] });
    const file = folder.files[0];
    folder.files.splice(0, 1);
    buf.delete(Label, { id: other.id });
    let failing = true;
    buf.onFlushEvent("preDelete", () => {
      if (failing) throw new Error("listener failed");
    });

    await expect(buf.flush()).rejects.toThrow("listener failed");

    expect(await conn.em.findOne(File, { where: { id: fileId } })).not.toBeNull();
    expect(buf.tracked()).toContain(file);
    expect(await buf.findOne(File, { where: { id: fileId } })).toBe(file);

    failing = false;
    await buf.flush();
    expect(await conn.em.findOne(File, { where: { id: fileId } })).toBeNull();
    expect(await conn.em.findOne(Label, { where: { id: other.id } })).toBeNull();
    expect(buf.tracked()).not.toContain(file);
  });
});
