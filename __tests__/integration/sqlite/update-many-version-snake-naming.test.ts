/**
 * SQLite In-Memory: updateMany() and @Version under a transforming
 * NamingStrategy.
 *
 * Regression: the version bump compared the payload's property keys with
 * VERSION_TOKEN, which register() rewrites to the DB column name. With a
 * multi-word property (rowVersion -> row_version) an explicit version in the
 * payload never matched, so the SET list carried the column twice. SQLite
 * keeps the rightmost assignment (the bump) and drops the caller's value;
 * PostgreSQL rejects the statement ("multiple assignments to same column").
 */
import "reflect-metadata";
import {
  createTestConnection,
  type TestConnectionResult,
} from "../helpers/test-connection";
import { Entity, Column, PrimaryGeneratedColumn, Version } from "../../../src";
import { SnakeNamingStrategy } from "../../../src/core/generators/SnakeNamingStrategy";
import { getScannerInstance } from "../../../src/scanner/ScannerContainer";
import { ColumnScanner } from "../../../src/scanner";
import { MetadataLayerRegistry } from "../../../src/scanner/MetadataScanner";
import { DatabaseClient } from "../../../src/DatabaseClient";

describe("[Integration] SQLite: updateMany() @Version under SnakeNamingStrategy", () => {
  let conn: TestConnectionResult;
  let Doc: any;
  let tableName: string;

  beforeAll(async () => {
    tableName = `upd_ver_snake_${String(Date.now()).slice(-6)}`;

    conn = await createTestConnection(
      {
        type: "sqlite",
        database: ":memory:",
        synchronize: true,
        logging: false,
        namingStrategy: new SnakeNamingStrategy(),
      },
      () => {
        MetadataLayerRegistry.reset();
        getScannerInstance(ColumnScanner).clear();

        @Entity({ name: tableName })
        class DocEntity {
          @PrimaryGeneratedColumn() id!: number;
          @Column() title!: string;
          @Version() rowVersion!: number;
        }

        Doc = DocEntity;
        return { entities: [DocEntity] };
      },
    );
  });

  afterAll(async () => {
    await conn.cleanup();
  });

  async function readVersion(id: number): Promise<unknown> {
    const connector = DatabaseClient.getInstance().getConnection();
    const rows = (await connector.query(
      `SELECT "row_version" FROM "${tableName}" WHERE "id" = ${id}`,
    )) as any[];
    return rows[0]?.row_version;
  }

  it("bumps the version when the payload does not set it", async () => {
    const doc: any = await conn.em.save(Doc, { title: "a" } as any);
    await conn.em.updateMany(Doc, { title: "b" } as any, {
      where: { id: doc.id },
    } as any);
    expect(await readVersion(doc.id)).toBe(2);
  });

  it("writes the caller's version instead of bumping it", async () => {
    const doc: any = await conn.em.save(Doc, { title: "c" } as any);
    const result = await conn.em.updateMany(Doc, { rowVersion: 7 } as any, {
      where: { id: doc.id },
    } as any);
    expect(result.affected).toBe(1);
    expect(await readVersion(doc.id)).toBe(7);
  });
});
