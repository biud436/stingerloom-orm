/**
 * SQLite In-Memory: persist() of an instance remove() queued for deletion.
 *
 * persist() before the flush cancels the queued DELETE and manages the
 * instance again. It did so with a fresh track(), which took the instance's
 * current values as the clean state: every edit made before (or after)
 * remove() was dropped, while the instance kept showing the edited values.
 * With a key the application assigns, the DELETE was not cancelled at all,
 * so the flush upserted the row and then deleted it.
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
  PrimaryColumn,
  Version,
} from "../../../src";
import { bufferPlugin } from "../../../src/core/plugin/buffer/bufferPlugin";
import type { WriteBuffer } from "../../../src/core/plugin/buffer/WriteBuffer";
import { getScannerInstance } from "../../../src/scanner/ScannerContainer";
import { ColumnScanner } from "../../../src/scanner";

function shortTableName(prefix: string): string {
  return `${prefix}_${Date.now().toString().slice(-7)}`;
}

describe("[Integration] SQLite: buffer persist() after remove()", () => {
  let conn: TestConnectionResult;
  let Note: any;
  let Code: any;

  beforeAll(async () => {
    const noteTable = shortTableName("bufrmnote");
    const codeTable = shortTableName("bufrmcode");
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

        @Entity({ name: noteTable })
        class NoteEntity {
          @PrimaryGeneratedColumn() id!: number;
          @Column() body!: string;
          @Version() version!: number;
        }

        @Entity({ name: codeTable })
        class CodeEntity {
          @PrimaryColumn() code!: string;
          @Column() label!: string;
        }

        Note = NoteEntity;
        Code = CodeEntity;
        return { entities: [NoteEntity, CodeEntity] };
      },
    );
  });

  afterAll(async () => {
    if (conn) await conn.cleanup();
  });

  const buffer = (): WriteBuffer => (conn.em as any).buffer();

  it("writes an edit made before remove() once persist() takes the removal back", async () => {
    const seeded: any = await conn.em.save(Note, { body: "first" });
    const buf = buffer();
    const note: any = await buf.findOne(Note, { where: { id: seeded.id } });

    note.body = "edited";
    buf.remove(note);
    buf.persist(note);

    await expect(buf.flush()).resolves.toEqual({ updates: 1, inserts: 0, deletes: 0 });
    const row: any = await conn.em.findOne(Note, { where: { id: seeded.id } });
    expect(row).toMatchObject({ body: "edited", version: 2 });
    expect(note.version).toBe(2);
    expect(buf.dirty()).toEqual([]);
  });

  it("writes an edit made between remove() and persist()", async () => {
    const seeded: any = await conn.em.save(Note, { body: "first" });
    const buf = buffer();
    const note: any = await buf.findOne(Note, { where: { id: seeded.id } });

    buf.remove(note);
    note.body = "edited";
    buf.persist(note);
    await buf.flush();

    const row: any = await conn.em.findOne(Note, { where: { id: seeded.id } });
    expect(row).toMatchObject({ body: "edited", version: 2 });
  });

  it("issues no write when the instance was not edited", async () => {
    const seeded: any = await conn.em.save(Note, { body: "first" });
    const buf = buffer();
    const note: any = await buf.findOne(Note, { where: { id: seeded.id } });

    buf.remove(note);
    buf.persist(note);

    await expect(buf.flush()).resolves.toEqual({ updates: 0, inserts: 0, deletes: 0 });
    const row: any = await conn.em.findOne(Note, { where: { id: seeded.id } });
    expect(row).toMatchObject({ body: "first", version: 1 });
  });

  it("keeps a row with an assigned key and writes its edit", async () => {
    await conn.em.save(Code, { code: "KR", label: "Korea" });
    const buf = buffer();
    const code: any = await buf.findOne(Code, { where: { code: "KR" } });

    code.label = "Republic of Korea";
    buf.remove(code);
    buf.persist(code);
    await buf.flush();

    const row: any = await conn.em.findOne(Code, { where: { code: "KR" } });
    expect(row).toMatchObject({ code: "KR", label: "Republic of Korea" });
  });

  it("keeps a row with an assigned key the buffer never loaded", async () => {
    await conn.em.save(Code, { code: "JP", label: "Japan" });
    const buf = buffer();
    const code = Object.assign(new Code(), { code: "JP", label: "Nippon" });

    buf.remove(code);
    buf.persist(code);
    await buf.flush();

    const row: any = await conn.em.findOne(Code, { where: { code: "JP" } });
    expect(row).toMatchObject({ code: "JP", label: "Nippon" });
  });

  it("still deletes the row when the instance is removed again", async () => {
    const seeded: any = await conn.em.save(Note, { body: "first" });
    const buf = buffer();
    const note: any = await buf.findOne(Note, { where: { id: seeded.id } });

    buf.remove(note);
    buf.persist(note);
    buf.remove(note);
    await buf.flush();

    expect(await conn.em.findOne(Note, { where: { id: seeded.id } })).toBeNull();
  });
});
