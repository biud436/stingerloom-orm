/**
 * The definition MODIFY COLUMN gives a MySQL / MariaDB column: what the entity
 * declares, and what the column has beyond that. The statement removes every
 * part it leaves out. column-change-keeps-definition.test.ts runs it on real
 * servers.
 */
import "reflect-metadata";
import {
  mySqlModifyDefinition,
  readMySqlColumnExtras,
} from "../../src/core/generators/mySqlModifyColumn";
import { alterSequenceSql, type ColumnChange } from "../../src/core/generators/SchemaDiff";

const change = (more: Partial<ColumnChange>): ColumnChange => ({
  tableName: "t",
  columnName: "c",
  nullable: false,
  currentNullable: true,
  ...more,
});

describe("readMySqlColumnExtras", () => {
  it("reads what an entity does not declare", () => {
    expect(
      readMySqlColumnExtras(
        {
          collation_name: "utf8mb4_bin",
          column_comment: "note",
          extra: "DEFAULT_GENERATED on update CURRENT_TIMESTAMP(3)",
        },
        "utf8mb4_general_ci",
      ),
    ).toEqual({ collation: "utf8mb4_bin", comment: "note", onUpdate: true });
    expect(readMySqlColumnExtras({ extra: "auto_increment" }, undefined)).toEqual({
      autoIncrement: true,
    });
  });

  it("leaves out the table's own collation, and one it cannot compare", () => {
    const column = { collation_name: "utf8mb4_bin", column_comment: "", extra: "" };
    expect(readMySqlColumnExtras(column, "utf8mb4_bin")).toEqual({});
    expect(readMySqlColumnExtras(column, undefined)).toEqual({});
  });
});

describe("mySqlModifyDefinition", () => {
  it("keeps the database's type for a nullability change", () => {
    const col = change({ typeChanged: false, currentColumnType: "decimal(20,6)" });
    expect(mySqlModifyDefinition(col, "DECIMAL(10, 2)", "up")).toBe("decimal(20,6) NOT NULL");
    expect(mySqlModifyDefinition(col, "DECIMAL(10, 2)", "down")).toBe("decimal(20,6) NULL");
  });

  it("writes the declared type for a type change, and the database's in down()", () => {
    const col = change({ currentColumnType: "varchar(20)", currentNullable: false });
    expect(mySqlModifyDefinition(col, "VARCHAR(40)", "up")).toBe("VARCHAR(40) NOT NULL");
    expect(mySqlModifyDefinition(col, "VARCHAR(40)", "down")).toBe("varchar(20) NOT NULL");
  });

  it("repeats collation, default and comment, in the order the server takes them", () => {
    const col = change({
      currentColumnType: "varchar(20)",
      currentDefault: "'x'",
      currentExtras: { collation: "utf8mb4_bin", comment: "it's" },
    });
    expect(mySqlModifyDefinition(col, "VARCHAR(40)", "up")).toBe(
      "VARCHAR(40) COLLATE utf8mb4_bin NOT NULL DEFAULT 'x' COMMENT 'it''s'",
    );
  });

  it("gives a collation to a text type only", () => {
    const col = change({
      currentColumnType: "varchar(20)",
      currentExtras: { collation: "utf8mb4_bin" },
    });
    expect(mySqlModifyDefinition(col, "INT", "up")).toBe("INT NOT NULL");
    expect(mySqlModifyDefinition(col, "INT", "down")).toBe(
      "varchar(20) COLLATE utf8mb4_bin NULL",
    );
  });

  it("writes the current time without parentheses, with the precision of the type", () => {
    const col = change({
      typeChanged: false,
      currentColumnType: "datetime(3)",
      currentDefault: "(CURRENT_TIMESTAMP(3))",
      currentExtras: { onUpdate: true },
    });
    expect(mySqlModifyDefinition(col, "DATETIME", "up")).toBe(
      "datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)",
    );
  });

  it("gives the current time the precision of a new type", () => {
    const col = change({
      currentColumnType: "datetime(6)",
      currentDefault: "(CURRENT_TIMESTAMP(6))",
      currentExtras: { onUpdate: true },
    });
    expect(mySqlModifyDefinition(col, "TIMESTAMP", "up")).toBe(
      "TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP",
    );
    expect(mySqlModifyDefinition(col, "TIMESTAMP", "down")).toBe(
      "datetime(6) NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6)",
    );
  });

  it("keeps a column invisible", () => {
    const extras = readMySqlColumnExtras({ extra: "INVISIBLE" }, undefined);
    const col = change({ typeChanged: false, currentColumnType: "int(11)", currentExtras: extras });
    expect(mySqlModifyDefinition(col, "INT", "up")).toBe("int(11) NOT NULL INVISIBLE");
  });

  it("keeps AUTO_INCREMENT on a key whose type changes, both ways", () => {
    const col = change({
      currentNullable: false,
      currentColumnType: "int(11)",
      autoIncrement: true,
      currentExtras: { autoIncrement: true },
    });
    expect(mySqlModifyDefinition(col, "BIGINT", "up")).toBe("BIGINT NOT NULL AUTO_INCREMENT");
    expect(mySqlModifyDefinition(col, "BIGINT", "down")).toBe("int(11) NOT NULL AUTO_INCREMENT");
  });

  it("keeps AUTO_INCREMENT the entity does not declare, on an integer type only", () => {
    const col = change({
      currentNullable: false,
      currentColumnType: "int(11)",
      currentExtras: { autoIncrement: true },
    });
    expect(mySqlModifyDefinition(col, "BIGINT", "up")).toBe("BIGINT NOT NULL AUTO_INCREMENT");
    expect(mySqlModifyDefinition(col, "CHAR(36)", "up")).toBe("CHAR(36) NOT NULL");
  });

  it("repeats a CHECK that belongs to the column", () => {
    const col = change({
      typeChanged: false,
      currentColumnType: "int(11)",
      currentExtras: { check: "`c` > 0", comment: "n" },
    });
    expect(mySqlModifyDefinition(col, "INT", "up")).toBe(
      "int(11) NOT NULL COMMENT 'n' CHECK (`c` > 0)",
    );
  });

  it("states a hand-built change as before", () => {
    const col: ColumnChange = {
      tableName: "t",
      columnName: "c",
      currentType: "int",
      defaultValue: 0,
    };
    expect(mySqlModifyDefinition(col, "BIGINT", "up")).toBe("BIGINT NULL DEFAULT 0");
    expect(mySqlModifyDefinition(col, "BIGINT", "down")).toBe("int DEFAULT 0");
  });
});

describe("alterSequenceSql", () => {
  const col = change({ currentSequence: `billing."Item_id_seq"` });

  it("gives the sequence an integer type", () => {
    expect(alterSequenceSql(col, "BIGINT")).toEqual([
      `ALTER SEQUENCE billing."Item_id_seq" AS BIGINT`,
    ]);
    expect(alterSequenceSql(col, "integer")).toHaveLength(1);
  });

  it("writes nothing for another type, or without a sequence", () => {
    expect(alterSequenceSql(col, "TEXT")).toEqual([]);
    expect(alterSequenceSql(change({}), "BIGINT")).toEqual([]);
  });
});

describe("mySqlModifyDefinition: the default a column had", () => {
  const declared = { defaultValue: "x", currentColumnType: "varchar(20)", currentNullable: false };

  it("is none in down() when the column had none", () => {
    const col = change({ ...declared, currentDefault: null });
    expect(mySqlModifyDefinition(col, "VARCHAR(40)", "down")).toBe("varchar(20) NOT NULL");
    expect(mySqlModifyDefinition(col, "VARCHAR(40)", "up")).toBe("VARCHAR(40) NOT NULL DEFAULT 'x'");
  });

  it("comes back from previousDefault, which up() leaves out", () => {
    const col = change({ currentColumnType: "int(11)", currentNullable: false, previousDefault: "7" });
    expect(mySqlModifyDefinition(col, "VARCHAR(40)", "up")).toBe("VARCHAR(40) NOT NULL");
    expect(mySqlModifyDefinition(col, "VARCHAR(40)", "down")).toBe("int(11) NOT NULL DEFAULT 7");
    expect(mySqlModifyDefinition({ ...col, previousDefault: null }, "VARCHAR(40)", "down")).toBe(
      "int(11) NOT NULL",
    );
  });
});
