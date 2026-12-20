/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * `migrate:check` on a real PostgreSQL / MySQL (MariaDB): every migration is
 * applied to an empty database created for the test, compared with the
 * entities, and reverted, which leaves the database empty again.
 */
import "reflect-metadata";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { Column, Entity, ManyToOne, PrimaryGeneratedColumn } from "../../src";
import { DatabaseClient } from "../../src/DatabaseClient";
import { Migration, MigrationContext } from "../../src/migration";
import { MigrationCli } from "../../src/migration/MigrationCli";
import { getTestDrivers, type TestDriverConfig } from "./helpers/driver-config";
import { resetMetadata } from "./helpers/test-connection";

function entities(sfx: string): any[] {
  @Entity({ name: `chk_author_${sfx}` })
  class Author {
    @PrimaryGeneratedColumn() id!: number;
    @Column({ type: "varchar", length: 40 }) name!: string;
  }

  @Entity({ name: `chk_book_${sfx}` })
  class Book {
    @PrimaryGeneratedColumn() id!: number;
    @Column({ type: "varchar", length: 80 }) title!: string;
    @ManyToOne(() => Author, (a: Author) => a.id, { joinColumn: "author_id" }) author!: Author;
  }
  return [Author, Book];
}

function migration(name: string, up: string[], down: string[]): Migration {
  return new (class extends Migration {
    get name() {
      return name;
    }
    async up(ctx: MigrationContext) {
      for (const statement of up) await ctx.query(statement);
    }
    async down(ctx: MigrationContext) {
      for (const statement of down) await ctx.query(statement);
    }
  })();
}

describe.each(getTestDrivers())("[Integration] $label: migrate:check", ({ type, options }: TestDriverConfig) => {
  const sfx = String(Date.now()).slice(-6);
  const shadow = `stl_check_${sfx}`;
  const shadowOptions = { ...options, database: shadow, entities: entities(sfx), logging: false } as any;
  let dir: string;

  /** Runs a statement on the configured database, outside the ORM's singleton client. */
  async function admin(statement: string): Promise<void> {
    if (type === "postgres") {
      const { Client } = require("pg");
      const client = new Client({
        host: options.host,
        port: options.port,
        user: options.username,
        password: options.password,
        database: options.database,
      });
      await client.connect();
      try {
        await client.query(statement);
      } finally {
        await client.end();
      }
    } else {
      const mysql = require("mysql2/promise");
      const client = await mysql.createConnection({
        host: options.host,
        port: options.port,
        user: options.username,
        password: options.password,
        database: options.database,
        allowPublicKeyRetrieval: true,
      } as any);
      try {
        await client.query(statement);
      } finally {
        await client.end();
      }
    }
  }

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "stg-mcheck-"));
    await admin(`CREATE DATABASE ${shadow}`);
  }, 60000);

  afterAll(async () => {
    resetMetadata();
    await admin(`DROP DATABASE IF EXISTS ${shadow}`);
    fs.rmSync(dir, { recursive: true, force: true });
  }, 60000);

  async function generated(): Promise<{ up: string[]; down: string[] }> {
    const cli = new MigrationCli([], shadowOptions);
    await cli.connect();
    cli.setGenerateOptions({ outputDir: path.join(dir, `generated-${type}`) });
    try {
      return ((await cli.execute("migrate:generate")) as any).sql;
    } finally {
      await cli.close();
    }
  }

  async function check(migrations: Migration[]) {
    const cli = new MigrationCli(migrations, shadowOptions);
    await cli.connect();
    try {
      const result = (await cli.execute("migrate:check")) as any;
      const conn = await DatabaseClient.getInstance().getConnection();
      const listed: any = await conn.query(
        type === "postgres"
          ? `SELECT table_name AS name FROM information_schema.tables WHERE table_schema = current_schema()`
          : `SELECT table_name AS name FROM information_schema.tables WHERE table_schema = DATABASE()`,
      );
      const rows: any[] = Array.isArray(listed) ? listed : (listed?.results ?? listed?.rows ?? []);
      return { result, tables: rows.map((row) => row.name) };
    } finally {
      await cli.close();
    }
  }

  it("applies the generated history, finds no difference and leaves the database empty", async () => {
    const { up, down } = await generated();
    expect(up.length).toBeGreaterThan(0);

    const { result, tables } = await check([migration(`create_${sfx}`, up, down)]);

    expect(result.applied.map((r: any) => r.success)).toEqual([true]);
    expect(result.differences).toEqual([]);
    expect(result.reverted.map((r: any) => r.success)).toEqual([true]);
    expect(result.ok).toBe(true);
    expect(tables).toEqual([]);
  }, 60000);

  it("reports a column the history never adds", async () => {
    const { up, down } = await generated();
    const withoutTitle = up.map((statement) =>
      statement.includes(`chk_book_${sfx}`) && statement.startsWith("CREATE TABLE")
        ? statement.replace(type === "postgres" ? /"title" [^,]+, / : /`title` [^,]+, /, "")
        : statement,
    );
    expect(withoutTitle).not.toEqual(up);

    const { result, tables } = await check([migration(`create_${sfx}`, withoutTitle, down)]);

    expect(result.ok).toBe(false);
    expect(result.differences).toEqual([expect.stringContaining("title")]);
    expect(tables).toEqual([]);
  }, 60000);
});
