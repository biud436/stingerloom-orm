/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * synchronize skips an index the table already has when the catalog stores
 * its name differently from the declaration, and creates `@JsonIndex`.
 *
 * - PostgreSQL keeps a name longer than 63 bytes cut short. The index passes
 *   compared the declared name as written, missed it, and created the index
 *   again on the next boot: "already exists" for `@Index()`, which has no
 *   IF NOT EXISTS, so a boot with `continueOnError: false` failed.
 * - MySQL / MariaDB and SQLite compare index names without regard to case.
 * - `@JsonIndex` was written by migrate:generate but never by synchronize.
 */
import "reflect-metadata";

jest.mock("../../src/scanner/ScannerContainer", () => ({
  getScannerInstance: jest.fn(() => ({
    scan: () => undefined,
    getByTarget: () => [],
  })),
}));

import { ENTITY_TOKEN } from "../../src/decorators/Entity";
import { INDEX_TOKEN, IndexMetadata } from "../../src/decorators/Indexer";
import {
  FULLTEXT_INDEX_TOKEN,
  FullTextIndexMetadata,
} from "../../src/decorators/FullTextIndex";
import { JsonIndex } from "../../src/decorators/JsonIndex";
import { COLUMN_TOKEN } from "../../src/decorators/Column";
import { ColumnMetadata } from "../../src/scanner";
import { SchemaRegistrar } from "../../src/core/SchemaRegistrar";
import { Logger } from "../../src/utils/Logger";
import { DefaultNamingStrategy } from "../../src/core/generators/NamingStrategy";
import { fitGeneratedIndexName } from "../../src/core/generators/catalogName";
import type { RelationMetadataResolver } from "../../src/core/RelationMetadataResolver";
import type { EntityManagerInternals } from "../../src/core/EntityManagerInternals";

type Dialect = "mysql" | "postgres" | "sqlite";

const TABLE = "customer_subscription_billing_events";
const COLUMN = "external_payment_provider_reference";
/** 78 characters: PostgreSQL stores the first 63. */
const SINGLE = `INDEX_${TABLE}_${COLUMN}`;
const FULL_TEXT = `fts_${TABLE}_${COLUMN}`;
/** jsonIndexName() keeps its names within 63 bytes itself. */
const JSON_INDEX = new DefaultNamingStrategy().jsonIndexName(
  TABLE,
  "payload_of_the_provider_webhook_call",
  ["tags"],
  "gin",
);

class Event {}

beforeAll(() => {
  Reflect.defineMetadata(ENTITY_TOKEN, { name: TABLE }, Event);
  Reflect.defineMetadata(
    COLUMN_TOKEN,
    [
      { propertyKey: COLUMN, name: COLUMN },
      { propertyKey: "payload_of_the_provider_webhook_call", name: "payload_of_the_provider_webhook_call" },
    ] as ColumnMetadata[],
    Event.prototype,
  );
  Reflect.defineMetadata(
    INDEX_TOKEN,
    [{ target: Event, name: COLUMN, type: undefined }] as IndexMetadata[],
    Event.prototype,
  );
  Reflect.defineMetadata(
    FULLTEXT_INDEX_TOKEN,
    [{ columns: [COLUMN] }] as FullTextIndexMetadata[],
    Event,
  );
  JsonIndex({ path: "tags" })(Event.prototype, "payload_of_the_provider_webhook_call");
});

function setup(dialect: Dialect, existing: string[]) {
  const rows = existing.map((name) =>
    dialect === "mysql" ? { Key_name: name } : dialect === "postgres" ? { Field: name } : { name },
  );
  const driver = {
    getIndexes: jest.fn(async () => rows),
    addIndex: jest.fn(async () => undefined),
    executeRaw: jest.fn(async () => undefined),
  } as any;
  const ctx = {
    wrap: (c: string) => (dialect === "mysql" ? `\`${c}\`` : `"${c}"`),
    wrapTable: (t: string) => (dialect === "mysql" ? `\`${t}\`` : `"${t}"`),
    isMySqlFamily: () => dialect === "mysql",
    isPostgres: () => dialect === "postgres",
    isSqlite: () => dialect === "sqlite",
    getDriver: () => driver,
    getSynchronize: () => true,
    getDialect: () => dialect,
    getSchema: () => undefined,
    getConnection: () => undefined,
    getEntities: () => [],
    getNameStrategy: (e: any) => e.name,
  } as unknown as EntityManagerInternals;
  const resolver = {
    resolveManyToOneMetadata: () => [],
    resolveOneToOneMetadata: () => [],
  } as unknown as RelationMetadataResolver;
  return { driver, registrar: new SchemaRegistrar(resolver, ctx) };
}

describe("SchemaRegistrar: index names as the catalog stores them", () => {
  it("skips an @Index() PostgreSQL stored cut to 63 bytes", async () => {
    const { driver, registrar } = setup("postgres", [SINGLE.slice(0, 63)]);

    await registrar.registerIndex(Event, TABLE);

    expect(driver.addIndex).not.toHaveBeenCalled();
  });

  it("still creates it when the table has none", async () => {
    const { driver, registrar } = setup("postgres", []);

    await registrar.registerIndex(Event, TABLE);

    expect(driver.addIndex).toHaveBeenCalledWith(TABLE, COLUMN, SINGLE);
  });

  it("does not take a different name that shares the first 63 bytes for it", async () => {
    const { driver, registrar } = setup("postgres", [`${SINGLE.slice(0, 62)}x`]);

    await registrar.registerIndex(Event, TABLE);

    expect(driver.addIndex).toHaveBeenCalledTimes(1);
  });

  it("skips a full-text index PostgreSQL stored cut to 63 bytes", async () => {
    const { driver, registrar } = setup("postgres", [FULL_TEXT.slice(0, 63)]);

    await registrar.registerFullTextIndexes(Event, TABLE);

    expect(driver.executeRaw).not.toHaveBeenCalled();
  });

  it("compares names without regard to case on MySQL", async () => {
    const { driver, registrar } = setup("mysql", [
      fitGeneratedIndexName(SINGLE, "mysql").toLowerCase(),
    ]);

    await registrar.registerIndex(Event, TABLE);

    expect(driver.addIndex).not.toHaveBeenCalled();
  });

  it("fits a generated name past 64 characters on MySQL", async () => {
    const { driver, registrar } = setup("mysql", []);

    await registrar.registerIndex(Event, TABLE);

    const fitted = fitGeneratedIndexName(SINGLE, "mysql");
    expect(fitted).toHaveLength(64);
    expect(driver.addIndex).toHaveBeenCalledWith(TABLE, COLUMN, fitted);
  });

  it("keeps case on PostgreSQL, where a quoted name is case-sensitive", async () => {
    const { driver, registrar } = setup("postgres", [SINGLE.slice(0, 63).toLowerCase()]);

    await registrar.registerIndex(Event, TABLE);

    expect(driver.addIndex).toHaveBeenCalledTimes(1);
  });
});

describe("SchemaRegistrar.registerJsonIndexes", () => {
  let lines: string[];

  beforeEach(() => {
    lines = [];
    Logger.setOutput((message) => lines.push(message));
  });

  afterEach(() => Logger.reset());

  it("creates the index on PostgreSQL", async () => {
    const { driver, registrar } = setup("postgres", []);

    await registrar.registerJsonIndexes(Event, TABLE);

    expect(driver.executeRaw).toHaveBeenCalledWith(
      `CREATE INDEX IF NOT EXISTS "${JSON_INDEX}" ON "public"."${TABLE}" USING gin (("payload_of_the_provider_webhook_call" -> 'tags'))`,
    );
  });

  it("skips it once the table has it", async () => {
    const { driver, registrar } = setup("postgres", [JSON_INDEX]);

    await registrar.registerJsonIndexes(Event, TABLE);

    expect(driver.executeRaw).not.toHaveBeenCalled();
  });

  it("creates nothing on MySQL and warns once per index", async () => {
    const { driver, registrar } = setup("mysql", []);

    await registrar.registerJsonIndexes(Event, TABLE);
    await registrar.registerJsonIndexes(Event, TABLE);

    expect(driver.executeRaw).not.toHaveBeenCalled();
    expect(driver.getIndexes).not.toHaveBeenCalled();
    const warnings = lines.filter((line) => line.includes("@JsonIndex"));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(
      "@JsonIndex on Event.payload_of_the_provider_webhook_call creates no index on MySQL / MariaDB",
    );
  });

  it("creates nothing on SQLite, without a warning", async () => {
    const { driver, registrar } = setup("sqlite", []);

    await registrar.registerJsonIndexes(Event, TABLE);

    expect(driver.executeRaw).not.toHaveBeenCalled();
    expect(lines.filter((line) => line.includes("@JsonIndex"))).toEqual([]);
  });
});
