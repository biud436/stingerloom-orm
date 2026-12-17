/**
 * SQLite In-Memory: a buffered updateMany() and the tracked instances it syncs.
 *
 * The criteria UPDATE behind updateMany() bumps @Version and stamps
 * @UpdateTimestamp on every row it matches. The buffer synced only the SET
 * values onto the matching tracked instances, so an instance kept its old
 * version. The next flush of that instance then failed its own version check
 * with ORM_OPTIMISTIC_LOCK_FAILED, and the user's change never reached the
 * row. These tests pin that the instance follows the row it was synced to.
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
  UpdateTimestamp,
} from "../../../src";
import { SnakeNamingStrategy } from "../../../src/core/generators/SnakeNamingStrategy";
import { bufferPlugin } from "../../../src/core/plugin/buffer/bufferPlugin";
import type { WriteBuffer } from "../../../src/core/plugin/buffer/WriteBuffer";
import { getScannerInstance } from "../../../src/scanner/ScannerContainer";
import { ColumnScanner } from "../../../src/scanner";

function shortTableName(prefix: string): string {
  return `${prefix}_${Date.now().toString().slice(-7)}`;
}

describe("[Integration] SQLite: buffer updateMany() keeps tracked @Version in step", () => {
  let conn: TestConnectionResult;
  let Doc: any;
  const tableName = shortTableName("bufbulkver");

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

        @Entity({ name: tableName })
        class DocEntity {
          @PrimaryGeneratedColumn() id!: number;
          @Column() title!: string;
          @Column({ type: "boolean", nullable: true }) flag!: boolean | null;
          @Version() version!: number;
          @UpdateTimestamp() updatedAt!: Date;
        }

        Doc = DocEntity;
        return { entities: [DocEntity] };
      },
    );
  });

  afterAll(async () => {
    if (conn) await conn.cleanup();
  });

  const buffer = (): WriteBuffer => (conn.em as any).buffer();

  it("lets the next flush write a tracked instance after updateMany() matched its row", async () => {
    const seeded: any = await conn.em.save(Doc, { title: "draft" });
    const buf = buffer();
    const doc: any = await buf.findOne(Doc, { where: { id: seeded.id } });

    buf.updateMany(Doc, { where: { id: seeded.id }, set: { title: "bulk" } });
    await buf.flush();
    expect(doc.title).toBe("bulk");
    expect(doc.version).toBe(2);

    doc.title = "edited";
    await expect(buf.flush()).resolves.toEqual({ updates: 1, inserts: 0, deletes: 0 });

    const row: any = await conn.em.findOne(Doc, { where: { id: seeded.id } });
    expect(row.title).toBe("edited");
    expect(row.version).toBe(3);
    expect(doc.version).toBe(3);
  });

  it("keeps the version in step when the same flush also wrote the instance", async () => {
    const seeded: any = await conn.em.save(Doc, { title: "draft" });
    const buf = buffer();
    const doc: any = await buf.findOne(Doc, { where: { id: seeded.id } });

    doc.flag = true;
    buf.updateMany(Doc, { where: { id: seeded.id }, set: { title: "bulk" } });
    await buf.flush();
    expect(doc.version).toBe(3);

    doc.title = "edited";
    await buf.flush();

    const row: any = await conn.em.findOne(Doc, { where: { id: seeded.id } });
    expect(row).toMatchObject({ title: "edited", flag: true, version: 4 });
  });

  it("copies the stamped @UpdateTimestamp onto the instance", async () => {
    const seeded: any = await conn.em.save(Doc, { title: "draft" });
    // Move the stored stamp into the past, keeping the format the ORM wrote.
    const [raw]: any[] = await conn.em.query(
      `SELECT "updatedAt" FROM "${tableName}" WHERE "id" = ${seeded.id}`,
    );
    const past = String(raw.updatedAt).replace(/^\d{4}/, "2000");
    await conn.em.query(
      `UPDATE "${tableName}" SET "updatedAt" = '${past}' WHERE "id" = ${seeded.id}`,
    );

    const buf = buffer();
    const doc: any = await buf.findOne(Doc, { where: { id: seeded.id } });
    expect(new Date(doc.updatedAt).getUTCFullYear()).toBe(2000);

    buf.updateMany(Doc, { where: { id: seeded.id }, set: { title: "bulk" } });
    await buf.flush();

    const row: any = await conn.em.findOne(Doc, { where: { id: seeded.id } });
    expect(new Date(doc.updatedAt).getTime()).toBe(new Date(row.updatedAt).getTime());
    expect(new Date(doc.updatedAt).getUTCFullYear()).not.toBe(2000);
  });

  it("leaves tracked instances of rows the update did not match alone", async () => {
    const hit: any = await conn.em.save(Doc, { title: "hit" });
    const miss: any = await conn.em.save(Doc, { title: "miss" });
    const buf = buffer();
    const other: any = await buf.findOne(Doc, { where: { id: miss.id } });

    buf.updateMany(Doc, { where: { id: hit.id }, set: { title: "bulk" } });
    await buf.flush();
    expect(other).toMatchObject({ title: "miss", version: 1 });

    other.title = "edited";
    await buf.flush();
    const row: any = await conn.em.findOne(Doc, { where: { id: miss.id } });
    expect(row).toMatchObject({ title: "edited", version: 2 });
  });
});

describe("[Integration] SQLite: buffer updateMany() @Version under SnakeNamingStrategy", () => {
  let conn: TestConnectionResult;
  let Ticket: any;

  beforeAll(async () => {
    const tableName = shortTableName("bufbulkversnake");
    conn = await createTestConnection(
      {
        type: "sqlite",
        database: ":memory:",
        synchronize: true,
        logging: false,
        namingStrategy: new SnakeNamingStrategy(),
        plugins: [bufferPlugin()],
      },
      () => {
        getScannerInstance(ColumnScanner).clear();

        @Entity({ name: tableName })
        class TicketEntity {
          @PrimaryGeneratedColumn() ticketId!: number;
          @Column() statusText!: string;
          @Version() rowVersion!: number;
          @UpdateTimestamp() modifiedAt!: Date;
        }

        Ticket = TicketEntity;
        return { entities: [TicketEntity] };
      },
    );
  });

  afterAll(async () => {
    if (conn) await conn.cleanup();
  });

  it("reads the bumped version back through the property names", async () => {
    const seeded: any = await conn.em.save(Ticket, { statusText: "open" });
    const buf: WriteBuffer = (conn.em as any).buffer();
    const ticket: any = await buf.findOne(Ticket, { where: { ticketId: seeded.ticketId } });

    buf.updateMany(Ticket, { where: { ticketId: seeded.ticketId }, set: { statusText: "triaged" } });
    await buf.flush();
    expect(ticket.rowVersion).toBe(2);
    expect(ticket).not.toHaveProperty("row_version");

    ticket.statusText = "closed";
    await buf.flush();

    const row: any = await conn.em.findOne(Ticket, { where: { ticketId: seeded.ticketId } });
    expect(row).toMatchObject({ statusText: "closed", rowVersion: 3 });
  });
});
