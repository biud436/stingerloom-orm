/**
 * A `blob` column reads back as the `Buffer` that was saved, with either
 * SQLite module. `node:sqlite` returns a BLOB as a `Uint8Array`, which entity
 * hydration turned into an empty array.
 *
 * STINGERLOOM_TEST_SQLITE_MODULE=node:sqlite runs it on the module built into
 * Node.js.
 */
import "reflect-metadata";
import { Expose } from "class-transformer";
import { Column, Entity, PrimaryGeneratedColumn } from "../../../src";
import { createTestConnection, type TestConnectionResult } from "../helpers/test-connection";

const BYTES = Buffer.from([0, 1, 127, 128, 255]);

describe("[Integration] SQLite: blob columns", () => {
  let conn: TestConnectionResult;
  let File: any;
  let ExposedFile: any;

  beforeAll(async () => {
    conn = await createTestConnection(
      { type: "sqlite", database: ":memory:", synchronize: true, logging: false },
      () => {
        @Entity({ name: "blob_file" })
        class FileRow {
          @PrimaryGeneratedColumn() id!: number;
          @Column({ type: "varchar", length: 20 }) name!: string;
          @Column({ type: "blob", nullable: true }) data!: Buffer | null;
        }
        // class-transformer metadata sends its rows through plainToClass().
        @Entity({ name: "blob_exposed_file" })
        class ExposedFileRow {
          @PrimaryGeneratedColumn() id!: number;
          @Expose() @Column({ type: "blob" }) data!: Buffer;
        }
        File = FileRow;
        ExposedFile = ExposedFileRow;
        return { entities: [FileRow, ExposedFileRow] };
      },
    );
    await conn.em.save(File, { name: "bytes", data: BYTES });
    await conn.em.save(File, { name: "empty", data: Buffer.alloc(0) });
    await conn.em.save(File, { name: "none", data: null });
  });

  afterAll(() => conn.cleanup());

  it.each<[string, () => Promise<any[]>]>([
    ["find()", () => conn.em.find(File, { orderBy: { id: "ASC" } })],
    ["getMany()", () => conn.em.createQueryBuilder(File, "f").orderBy({ id: "ASC" }).getMany()],
    ["getRawMany()", () => conn.em.createQueryBuilder(File, "f").orderBy({ id: "ASC" }).getRawMany()],
    ["query()", () => conn.em.query(`SELECT * FROM "blob_file" ORDER BY "id"`)],
  ])("%s returns the bytes in a Buffer", async (_label, read) => {
    const data = (await read()).map((row) => row.data);
    expect(data).toEqual([BYTES, Buffer.alloc(0), null]);
    expect(data.slice(0, 2).every(Buffer.isBuffer)).toBe(true);
  });

  it("an entity with class-transformer decorators reads them too", async () => {
    await conn.em.save(ExposedFile, { data: BYTES });
    const [row] = await conn.em.find<any>(ExposedFile);
    expect(row.data).toEqual(BYTES);
  });

  it("saving a loaded entity keeps the bytes", async () => {
    const file = await conn.em.findOneOrFail<any>(File, { where: { name: "bytes" } });
    file.name = "renamed";
    await conn.em.save(File, file);

    const [row] = (await conn.em.query(
      `SELECT "name", hex("data") AS "hex" FROM "blob_file" WHERE "id" = ${file.id}`,
    )) as any[];
    expect(row).toEqual({ name: "renamed", hex: "00017F80FF" });
  });
});
