/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * The failures on the way of a MySQL type change with its foreign keys off,
 * on a driver that fails on demand. foreign-key-column-type-change.test.ts
 * runs the change on real servers.
 */
import "reflect-metadata";
import { Logger } from "../../src/utils/Logger";
import { SchemaRegistrar } from "../../src/core/SchemaRegistrar";
import type { SchemaDiffResult } from "../../src/core/generators/SchemaDiff";

const POLICY = {
  mode: true,
  continueOnError: true,
  failOnDestructiveChange: false,
  logDDL: false,
} as const;

const DROP = "ALTER TABLE `c` DROP FOREIGN KEY `fk`";
const ADD = "ALTER TABLE `c` ADD CONSTRAINT `fk` FOREIGN KEY (`p`) REFERENCES `p` (`id`)";
const parent = (type: string) => `ALTER TABLE p MODIFY COLUMN id ${type} NOT NULL`;
const child = (type: string) => `ALTER TABLE c MODIFY COLUMN p ${type} NOT NULL`;
const CHECKS_OFF =
  "SET @stg_foreign_key_checks = @@SESSION.foreign_key_checks, SESSION foreign_key_checks = 0";
const CHECKS_BACK = "SET SESSION foreign_key_checks = @stg_foreign_key_checks";

function diff(more: Partial<SchemaDiffResult> = {}): SchemaDiffResult {
  const column = {
    columnType: "BIGINT",
    currentType: "int",
    currentColumnType: "int(11)",
    currentDefault: null,
    nullable: false,
    currentNullable: false,
  };
  const columns = [
    { ...column, tableName: "p", columnName: "id" },
    { ...column, tableName: "c", columnName: "p" },
  ];
  return {
    addTables: [],
    dropTables: [],
    addColumns: [],
    dropColumns: [],
    alterColumns: columns,
    linkedColumns: [
      {
        columns,
        foreignKeys: [
          {
            tableName: "c",
            constraintName: "fk",
            definition: "FOREIGN KEY (`p`) REFERENCES `p` (`id`)",
          },
        ],
      },
    ],
    ...more,
  };
}

describe("SchemaRegistrar: MySQL columns that foreign keys join", () => {
  let lines: string[];
  let pooled: string[];
  let session: string[];

  beforeEach(() => {
    lines = [];
    pooled = [];
    session = [];
    Logger.reset();
    Logger.setOutput((line) => lines.push(line));
  });
  afterEach(() => Logger.reset());

  async function apply(
    result: SchemaDiffResult,
    fails: (statement: string) => boolean,
    openSession = true,
  ): Promise<void> {
    const executeOn = (log: string[]) => async (statement: string) => {
      log.push(statement);
      if (log === pooled && fails(statement)) throw new Error("refused");
    };
    const driver = {
      executeRaw: executeOn(pooled),
      runInTransaction: async (work: any) => {
        if (!openSession) throw new Error("no connection");
        return work({ driver: { executeRaw: executeOn(session) } });
      },
    };
    const ctx = {
      wrap: (name: string) => name,
      wrapTable: (name: string) => name,
      isPostgres: () => false,
      getDriver: () => driver,
      getSchema: () => undefined,
      getConnection: () => undefined,
    };
    const registrar = new SchemaRegistrar({} as any, ctx as any);
    await (registrar as any).applySchemaDiff(result, new Map(), POLICY, "mysql");
  }
  const byHand = () =>
    lines.filter((line) => /by hand/.test(line)).map((line) => line.replace(/^.*by hand: /, ""));

  it("changes the columns between dropping and adding the constraint", async () => {
    await apply(diff(), () => false);
    expect(pooled).toEqual([DROP, parent("BIGINT"), child("BIGINT"), ADD]);
    expect(session).toEqual([]);
  });

  it("undoes what ran in one session that does not check foreign keys", async () => {
    await apply(diff(), (statement) => statement === child("BIGINT"));
    expect(session).toEqual([CHECKS_OFF, parent("int(11)"), ADD, CHECKS_BACK]);
    expect(lines.join("\n")).toContain("Failed to alter column c.p: refused");
    expect(byHand()).toEqual([]);
  });

  it("undoes the columns when the constraint cannot be added again", async () => {
    await apply(diff(), (statement) => statement === ADD);
    expect(session).toEqual([CHECKS_OFF, child("int(11)"), parent("int(11)"), ADD, CHECKS_BACK]);
    expect(lines.join("\n")).toContain("Failed to add foreign key c.fk again: refused");
  });

  it("logs what to run by hand, and the failure, when no session opens", async () => {
    await apply(diff(), (statement) => statement === child("BIGINT"), false);
    expect(byHand()).toEqual([parent("int(11)"), ADD]);
    expect(lines.join("\n")).toContain("Failed to alter column c.p: refused");
  });

  it("leaves the constraint on after a rename that failed", async () => {
    const renamedColumns = [
      { tableName: "c", oldColumnName: "p_old", newColumnName: "p", columnType: "BIGINT" },
    ];
    await apply(diff({ renamedColumns }), (statement) => /RENAME/.test(statement));
    expect(pooled.slice(1)).toEqual([parent("BIGINT"), child("BIGINT")]);
  });

  it("tries a change of length with the constraint on first", async () => {
    const result = diff();
    result.linkedColumns![0].lengthsOnly = true;
    await apply(result, () => false);
    expect(pooled).toEqual([parent("BIGINT"), child("BIGINT")]);

    pooled = [];
    let refusals = 0;
    await apply(result, (statement) => statement === child("BIGINT") && refusals++ === 0);
    // Only the refused one runs again.
    expect(pooled).toEqual([parent("BIGINT"), child("BIGINT"), DROP, child("BIGINT"), ADD]);
  });
});
