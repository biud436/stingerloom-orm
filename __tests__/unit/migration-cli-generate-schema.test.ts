/**
 * `migrate:generate` diffs and writes against the PostgreSQL connection's
 * `schema` option, the schema its search_path names and synchronize uses.
 *
 * The CLI passed no schema to SchemaDiff, so the diff read the catalog of
 * `public`, and the generator qualified new tables with `public`.
 */
import "reflect-metadata";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { Entity, PrimaryGeneratedColumn } from "../../src";
import { MigrationCli } from "../../src/migration";
import { createSchemaDiffResult, SchemaDiff } from "../../src/core/generators/SchemaDiff";

let clientType = "postgres";
const mockQuery = jest.fn().mockResolvedValue([]);

jest.mock("../../src/DatabaseClient", () => ({
  DatabaseClient: {
    getInstance: () => ({
      connect: jest.fn().mockResolvedValue({ query: mockQuery }),
      close: jest.fn(),
      getConnection: async () => ({ query: mockQuery }),
      get type() {
        return clientType;
      },
    }),
  },
}));

@Entity({ name: "mcgs_thing" })
class Thing {
  @PrimaryGeneratedColumn() id!: number;
}

describe("MigrationCli.migrateGenerate(): the connection's schema", () => {
  let dir: string;
  let diffSpy: jest.SpyInstance;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "stg-mcgs-"));
    diffSpy = jest.spyOn(SchemaDiff.prototype, "diff").mockResolvedValue(
      createSchemaDiffResult({
        addTables: ["mcgs_thing"],
        addTableEntityMap: { mcgs_thing: Thing },
      }),
    );
  });

  afterEach(() => {
    diffSpy.mockRestore();
    fs.rmSync(dir, { recursive: true, force: true });
    clientType = "postgres";
  });

  async function generate(options: Record<string, unknown>) {
    clientType = String(options.type);
    const cli = new MigrationCli([], { ...options, entities: [Thing] } as any);
    await cli.connect();
    cli.setGenerateOptions({ outputDir: dir });
    return cli.migrateGenerate();
  }

  it("diffs against the schema and creates new tables in it", async () => {
    const { sql } = await generate({ type: "postgres", schema: "app" });

    expect(diffSpy.mock.calls[0][3]).toBe("app");
    expect(sql.up).toEqual([
      `CREATE TABLE IF NOT EXISTS "app"."mcgs_thing" ("id" SERIAL NOT NULL PRIMARY KEY)`,
    ]);
  });

  it("stays on public without the option", async () => {
    const { sql } = await generate({ type: "postgres" });

    expect(diffSpy.mock.calls[0][3]).toBeUndefined();
    expect(sql.up[0]).toContain(`"public"."mcgs_thing"`);
  });

  it("passes no schema for MySQL, which has none", async () => {
    await generate({ type: "mysql", schema: "app" });

    expect(diffSpy.mock.calls[0][3]).toBeUndefined();
  });
});
