/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * A plain string in a `json` / `jsonb` column: every write stores it as a JSON
 * string, reads return it, and conditions find it. A string that is JSON text
 * already is stored as that JSON.
 */
import "reflect-metadata";
import { Column, Entity, PrimaryColumn, rawPipelinePlugin } from "../../../src";
import type { DatabaseClientOptions } from "../../../src/core/DatabaseClientOptions";
import { bufferPlugin } from "../../../src/core/plugin/buffer/bufferPlugin";
import { createTestConnection, dropTestTable, type TestConnectionResult } from "./test-connection";

export function defineJsonPlainStringsSuite(
  label: string,
  connection: () => Partial<DatabaseClientOptions>,
): void {
  describe(`[Integration] ${label}: plain strings in JSON columns`, () => {
    let conn: TestConnectionResult;
    let em: any;
    let Doc: any;

    const stored = async (id: number) => {
      const text = { mysql: "CAST(body AS CHAR)", postgres: "body::text" }[connection().type as string] ?? "body";
      return (await em.query(`SELECT ${text} AS body FROM jps_doc WHERE id = ${id}`))[0].body;
    };
    const read = async (id: number) => (await em.findOne(Doc, { where: { id } })).body;
    const ids = async (where: any) =>
      (await em.find(Doc, { where, orderBy: { id: "ASC" } })).map((doc: any) => doc.id);

    beforeAll(async () => {
      conn = await createTestConnection({ ...connection(), synchronize: true, logging: false }, () => {
        @Entity({ name: "jps_doc" })
        class Document {
          @PrimaryColumn({ type: "int" }) id!: number;
          @Column({ type: "jsonb", nullable: true }) body!: any;
        }
        Doc = Document;
        return { entities: [Document] };
      });
      em = conn.em;
      em.extend(bufferPlugin());
      em.extend(rawPipelinePlugin());
    }, 30000);

    afterAll(async () => {
      await dropTestTable("jps_doc").catch(() => undefined);
      await conn?.cleanup();
    }, 15000);

    beforeEach(() => em.query("DELETE FROM jps_doc"));

    it.each(["hello", "", "it's", "{draft", "[draft] title", "2027-01-01", "a\nb"])(
      "save() stores %j and a read returns it",
      async (body) => {
        await em.save(Doc, { id: 1, body });
        expect(JSON.parse(await stored(1))).toBe(body);
        expect(await read(1)).toBe(body);

        const doc = await em.findOne(Doc, { where: { id: 1 } });
        await em.save(Doc, doc);
        expect(await read(1)).toBe(body);
      },
    );

    it("stores a string that is JSON text as that JSON", async () => {
      await em.save(Doc, { id: 1, body: JSON.stringify({ a: 1 }) });
      await em.save(Doc, { id: 2, body: JSON.stringify("hello") });
      await em.save(Doc, { id: 3, body: "123" });
      expect([await read(1), await read(2), await read(3)]).toEqual([{ a: 1 }, "hello", 123]);
    });

    it("keeps null as SQL NULL", async () => {
      await em.save(Doc, { id: 1, body: null });
      expect(await stored(1)).toBeNull();
      expect(await ids({ body: null })).toEqual([1]);
    });

    it("the other writes store it the same way", async () => {
      await em.insertMany(Doc, [{ id: 1, body: "one" }, { id: 2, body: "two" }]);
      await em.saveMany(Doc, [{ id: 3, body: "three" }]);
      await em.upsert(Doc, { id: 1, body: "one again" }, ["id"]);
      await em.updateMany(Doc, { body: "two again" }, { where: { body: "two" } });
      const buf = em.buffer();
      const third = await buf.findOne(Doc, { where: { id: 3 } });
      third.body = "three again";
      await buf.flush();
      expect([await read(1), await read(2), await read(3)]).toEqual(["one again", "two again", "three again"]);
    });

    it("conditions find it", async () => {
      await em.insertMany(Doc, [{ id: 1, body: "hello" }, { id: 2, body: "world" }, { id: 3, body: { a: 1 } }]);
      expect(await ids({ body: "hello" })).toEqual([1]);
      expect(await ids({ body: { in: ["hello", "other"] } })).toEqual([1]);
      expect(await ids({ body: { ne: "hello" } })).toEqual([2, 3]);
      expect(await em.count(Doc, { body: "world" })).toBe(1);
      expect((await em.createQueryBuilder(Doc, "d").where("d.body", "world").getMany()).map((d: any) => d.id)).toEqual([2]);
      expect((await em.pipe(Doc, { where: { body: "world" } }).collect()).map((d: any) => d.id)).toEqual([2]);
    });
  });
}
