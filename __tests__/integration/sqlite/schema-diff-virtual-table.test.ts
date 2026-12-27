/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * An entity on a SQLite virtual table (FTS5).
 *
 * `PRAGMA table_xinfo` lists columns the module adds by itself, and the module
 * keeps its data in tables of its own. Neither is part of the schema the
 * entities are compared with.
 *
 * Runs only under INTEGRATION_TEST=true (see jest.config.js).
 */
import "reflect-metadata";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { Column, Entity, EntityManager, PrimaryColumn } from "../../../src";
import { SchemaDiff } from "../../../src/core/generators/SchemaDiff";
import { DatabaseClient } from "../../../src/DatabaseClient";
import { Logger } from "../../../src/utils/Logger";
import { resetMetadata } from "../helpers/test-connection";

describe("[Integration] SQLite: an entity on a virtual table", () => {
  let dir: string;
  let database: string;
  let em: EntityManager;

  beforeEach(async () => {
    resetMetadata();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "stg-virtual-"));
    database = path.join(dir, "search.sqlite");
    const connector = await DatabaseClient.getInstance().connect({ type: "sqlite", database, logging: false } as any);
    await connector.query("CREATE VIRTUAL TABLE search USING fts5(title, body)");
    await connector.query("CREATE TABLE sqlitejobs (id INTEGER PRIMARY KEY)");
    await DatabaseClient.getInstance().close();
  });

  afterEach(async () => {
    Logger.reset();
    await em.propagateShutdown({ closeConnections: true });
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** Registers an entity for `search`, and returns it with what was logged. */
  async function register(synchronize: any): Promise<{ Search: any; lines: string[] }> {
    @Entity({ name: "search" })
    class Search {
      @PrimaryColumn({ type: "text" }) title!: string;
      @Column({ type: "text", nullable: true }) body!: string | null;
    }
    return { Search, lines: await start(Search, synchronize) };
  }

  async function start(entity: any, synchronize: any): Promise<string[]> {
    const lines: string[] = [];
    Logger.setOutput((message) => lines.push(message));
    em = new EntityManager();
    await em.register({ type: "sqlite", database, entities: [entity], synchronize, logging: false } as any);
    return lines;
  }

  it("does not try to drop the columns the module adds", async () => {
    const { Search, lines } = await register(true);

    expect(lines.filter((line) => /drop|safe mode/i.test(line))).toEqual([]);
    await em.save(Search, { title: "a", body: "b" });
    expect(await em.find(Search)).toEqual([expect.objectContaining({ title: "a", body: "b" })]);
  });

  it("takes a declared column of the module for what it is", async () => {
    @Entity({ name: "search" })
    class Ranked {
      @PrimaryColumn({ type: "text" }) title!: string;
      @Column({ type: "text", nullable: true }) body!: string | null;
      @Column({ type: "float", nullable: true }) rank!: number | null;
    }
    const lines = await start(Ranked, true);

    expect(lines.filter((line) => /drop|add|alter|safe mode/i.test(line))).toEqual([]);
    const connector = await DatabaseClient.getInstance().getConnection();
    await connector.query("INSERT INTO search (title, body) VALUES ('a', 'one two'), ('b', 'two')");
    const rows = await em.find(Ranked, { orderBy: { title: "ASC" } });
    expect(rows.map((row) => [row.title, row.rank])).toEqual([["a", null], ["b", null]]);
  });

  it("starts with failOnDestructiveChange", async () => {
    await expect(register({ mode: true, failOnDestructiveChange: true })).resolves.toBeDefined();
  });

  it("lists the tables no entity declares, without those the module keeps its data in", async () => {
    const { Search } = await register(false);
    const connector = await DatabaseClient.getInstance().getConnection();

    const diff = await new SchemaDiff().diff(
      [Search],
      { query: (statement: any) => connector.query(statement) },
      "sqlite",
      undefined,
      { detectDroppedTables: true, detectTableRebuilds: true },
    );

    expect(diff.dropTables).toEqual(["sqlitejobs"]);
    expect(diff.dropColumns).toEqual([]);
    expect(diff.alterColumns).toEqual([]);
    expect(diff.rebuildTables).toEqual([]);
  });
});
