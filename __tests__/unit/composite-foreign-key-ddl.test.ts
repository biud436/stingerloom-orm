/**
 * A foreign key over several columns, as the schema builders read it: the
 * relation resolves every column, the DDL generators type each column after
 * the target column it holds and declare one constraint over all of them,
 * an owning `@OneToOne` gets one unique index over its columns, and the
 * relation graph check holds the key to the target's whole primary key.
 *
 * The option type does not offer a list yet, so the declarations pass one
 * through a cast.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import "reflect-metadata";
import {
  Entity,
  Column,
  PrimaryColumn,
  PrimaryGeneratedColumn,
  ManyToOne,
  OneToOne,
  RelationColumn,
} from "../../src";
import type { RelationColumnOption } from "../../src";
import { SchemaGenerator } from "../../src/core/generators/SchemaGenerator";
import { collectTableColumns } from "../../src/core/generators/entityColumns";
import { RelationMetadataResolver } from "../../src/core/RelationMetadataResolver";
import { validateRelationGraph } from "../../src/core/RelationGraphValidator";
import { MySqlDriver } from "../../src/dialects/mysql/MySqlDriver";
import { PostgresDriver } from "../../src/dialects/postgres/PostgresDriver";
import { buildInlineForeignKeyClause } from "../../src/dialects/createTableDefinitions";
import { OrmErrorCode } from "../../src/errors/OrmErrorCode";

const columns = (list: RelationColumnOption[]) => list as unknown as RelationColumnOption;

@Entity({ name: "cfk_order" })
class CfkOrder {
  @PrimaryColumn({ type: "varchar", length: 8 }) region!: string;
  @PrimaryColumn({ type: "bigint", name: "order_no" }) orderNo!: number;
  @Column({ type: "varchar", length: 40, nullable: true }) note!: string | null;
}

@Entity({ name: "cfk_line" })
class CfkLine {
  @PrimaryGeneratedColumn() id!: number;
  @ManyToOne(() => CfkOrder, (o: any) => o.lines, { onDelete: "CASCADE" })
  @RelationColumn(
    columns([
      { name: "order_region", referencedColumn: "region", nullable: false },
      // Named by property: resolved to the order_no column.
      { name: "order_no", referencedColumn: "orderNo", nullable: false },
    ]),
  )
  order!: CfkOrder;
}

@Entity({ name: "cfk_receipt" })
class CfkReceipt {
  @PrimaryGeneratedColumn() id!: number;
  @OneToOne(() => CfkOrder)
  @RelationColumn(
    columns([
      { name: "receipt_region", referencedColumn: "region" },
      { name: "receipt_order_no", referencedColumn: "order_no" },
    ]),
  )
  order!: CfkOrder | null;
}

const resolver = new RelationMetadataResolver();

describe("composite foreign key: metadata", () => {
  it("resolves every column of the key, naming the referenced columns by DB column", () => {
    const [rel] = resolver.resolveManyToOneMetadata(CfkLine);
    expect(rel.joinColumn).toBe("order_region");
    expect(rel.references).toBeUndefined();
    expect(rel.joinColumns).toEqual([
      { name: "order_region", referencedColumn: "region" },
      { name: "order_no", referencedColumn: "order_no" },
    ]);
  });

  it("pairs each column with the target column it holds", () => {
    const [rel] = resolver.resolveManyToOneMetadata(CfkLine);
    const pairs = resolver.resolveJoinColumnPairs(rel, CfkOrder);
    expect(pairs?.map((p) => [p.joinColumn, p.referenced.name])).toEqual([
      ["order_region", "region"],
      ["order_no", "order_no"],
    ]);
  });

  it("resolves the owning side of a OneToOne the same way", () => {
    const [rel] = resolver.resolveOneToOneMetadata(CfkReceipt);
    expect(rel.joinColumns).toEqual([
      { name: "receipt_region", referencedColumn: "region" },
      { name: "receipt_order_no", referencedColumn: "order_no" },
    ]);
  });

  it("gives a key over several columns no FK property but its column names", () => {
    expect([...resolver.collectFkPropertyMappings(CfkLine)]).toEqual([
      ["order_region", "order_region"],
      ["order_no", "order_no"],
    ]);
    expect([...resolver.collectRelationJoinColumns(CfkLine).keys()]).toEqual([]);
  });

  it("writes every column into the foreign key relations the writers read", () => {
    const [fk] = resolver.resolveForeignKeyRelations(CfkLine);
    expect(fk.joinColumns.map((c) => c.name)).toEqual(["order_region", "order_no"]);
  });

  it("reads a one-entry list as the single-column form", () => {
    @Entity({ name: "cfk_single" })
    class CfkSingle {
      @PrimaryGeneratedColumn() id!: number;
      @ManyToOne(() => CfkOrder, (o: any) => o.singles)
      @RelationColumn(columns([{ name: "order_region", referencedColumn: "region" }]))
      order!: CfkOrder;
    }
    const [rel] = resolver.resolveManyToOneMetadata(CfkSingle);
    expect(rel.joinColumn).toBe("order_region");
    expect(rel.references).toBe("region");
    expect(rel.joinColumns).toBeUndefined();
  });

  it.each([
    [[], /received an empty list of columns/],
    [[{ name: "a", referencedColumn: "region" }, { referencedColumn: "order_no" }], /entry 1 has no name/],
    [[{ name: "a", referencedColumn: "region" }, { name: "b" }], /entry 1 has no referencedColumn/],
    [
      [
        { name: "a", referencedColumn: "region" },
        { name: "a", referencedColumn: "order_no" },
      ],
      /column "a" is listed twice/,
    ],
    [
      [
        { name: "a", referencedColumn: "region" },
        { name: "b", referencedColumn: "region" },
      ],
      /referencedColumn "region" is listed twice/,
    ],
  ] as const)("rejects the list %j when it is declared", (list, message) => {
    expect(() => {
      class Bad {
        @RelationColumn(columns(list as any))
        order!: CfkOrder;
      }
      return Bad;
    }).toThrow(expect.objectContaining({ code: OrmErrorCode.SCHEMA_ERROR, message: expect.stringMatching(message) }));
  });
});

describe("composite foreign key: DDL", () => {
  it("types each FK column after the column it references", () => {
    const byName = new Map(collectTableColumns(CfkLine).map((c) => [c.name, c.options]));
    expect(byName.get("order_region")).toMatchObject({ type: "varchar", length: 8, nullable: false });
    expect(byName.get("order_no")).toMatchObject({ type: "bigint", nullable: false });
  });

  it.each([
    ["postgres", `ALTER TABLE "public"."cfk_line" ADD CONSTRAINT "NAME" FOREIGN KEY ("order_region", "order_no") REFERENCES "public"."cfk_order"("region", "order_no") ON DELETE CASCADE ON UPDATE NO ACTION`],
    ["mysql", "ALTER TABLE `cfk_line` ADD CONSTRAINT `NAME` FOREIGN KEY (`order_region`, `order_no`) REFERENCES `cfk_order`(`region`, `order_no`) ON DELETE CASCADE ON UPDATE NO ACTION"],
  ] as const)("declares one constraint over every column on %s", (dialect, expected) => {
    const generator = new SchemaGenerator({ dialect });
    const [def] = generator.generateForeignKeyDefs(CfkLine);
    expect(def.columns).toEqual(["order_region", "order_no"]);
    expect(def.ddl).toBe(expected.replace("NAME", def.name));
  });

  it("declares the constraint inline on SQLite", () => {
    const ddl = new SchemaGenerator({ dialect: "sqlite" }).generateCreateTableDDL(CfkLine);
    expect(ddl).toContain(
      `FOREIGN KEY ("order_region", "order_no") REFERENCES "cfk_order" ("region", "order_no") ON DELETE CASCADE`,
    );
    expect(ddl).toContain(`"order_region" TEXT(8) NOT NULL, "order_no" BIGINT NOT NULL`);
  });

  it("names the constraint after the columns joined", () => {
    const generator = new SchemaGenerator({ dialect: "postgres" });
    const [fk] = generator.declaredForeignKeys(CfkLine);
    expect(fk.columns).toEqual(["order_region", "order_no"]);
    expect(fk.referencedColumns).toEqual(["region", "order_no"]);
    const single = new SchemaGenerator({ dialect: "postgres" });
    expect(fk.name).not.toBe(
      single.declaredForeignKeys(CfkReceipt)[0].name,
    );
  });

  it("gives an owning OneToOne one unique index over its columns", () => {
    const ddl = new SchemaGenerator({ dialect: "postgres" }).generateUniqueIndexDDL(CfkReceipt);
    expect(ddl).toHaveLength(1);
    expect(ddl[0]).toContain(`("receipt_region", "receipt_order_no")`);
  });

  it("renders an inline clause over several columns", () => {
    expect(
      buildInlineForeignKeyClause((id) => `"${id}"`, {
        columnName: "a",
        referencedTable: "t",
        referencedColumn: "x",
        columnNames: ["a", "b"],
        referencedColumns: ["x", "y"],
      }),
    ).toBe(`FOREIGN KEY ("a", "b") REFERENCES "t" ("x", "y")`);
  });

  it.each([
    ["PostgreSQL", (c: any) => new PostgresDriver(c), `ALTER TABLE "public"."child" ADD CONSTRAINT "fk" FOREIGN KEY ("a", "b") REFERENCES "public"."parent"("x", "y") ON DELETE NO ACTION ON UPDATE NO ACTION`],
    ["MySQL", (c: any) => new MySqlDriver(c), "ALTER TABLE `child` ADD CONSTRAINT `fk` FOREIGN KEY (`a`, `b`) REFERENCES `parent`(`x`, `y`) ON DELETE NO ACTION ON UPDATE NO ACTION"],
  ] as const)("%s adds a constraint over several columns", async (_label, makeDriver, expected) => {
    const connector = { query: jest.fn(async () => ({})), getVersion: () => undefined } as any;
    await makeDriver(connector).addForeignKeyColumns("child", ["a", "b"], "parent", ["x", "y"], "fk");
    expect(connector.query.mock.calls[0][0]).toBe(expected);
  });
});

describe("composite foreign key: relation graph check", () => {
  function problemsOf(scope: any[]): string | null {
    try {
      validateRelationGraph(scope, resolver, undefined, { createsForeignKeys: true });
      return null;
    } catch (e: any) {
      expect(e.code).toBe(OrmErrorCode.SCHEMA_ERROR);
      return e.message as string;
    }
  }

  it("accepts a key over the target's whole primary key", () => {
    expect(problemsOf([CfkOrder, CfkLine, CfkReceipt])).toBeNull();
  });

  it("rejects a key over columns that are not the primary key", () => {
    @Entity({ name: "cfk_partial" })
    class CfkPartial {
      @PrimaryGeneratedColumn() id!: number;
      @ManyToOne(() => CfkOrder, (o: any) => o.partials)
      @RelationColumn(
        columns([
          { name: "order_region", referencedColumn: "region" },
          { name: "order_note", referencedColumn: "note" },
        ]),
      )
      order!: CfkOrder;
    }
    expect(problemsOf([CfkOrder, CfkPartial])).toMatch(
      /CfkPartial\.order: @ManyToOne lists a foreign key over \(region, note\) of CfkOrder, whose primary key is \(region, order_no\)/,
    );
  });

  it("names a column the target does not have", () => {
    @Entity({ name: "cfk_typo" })
    class CfkTypo {
      @PrimaryGeneratedColumn() id!: number;
      @ManyToOne(() => CfkOrder, (o: any) => o.typos)
      @RelationColumn(
        columns([
          { name: "order_region", referencedColumn: "regoin" },
          { name: "order_no", referencedColumn: "order_no" },
        ]),
      )
      order!: CfkOrder;
    }
    expect(problemsOf([CfkOrder, CfkTypo])).toMatch(
      /references "regoin", which is not a column of CfkOrder\. Did you mean "region"\?/,
    );
  });

  it("rejects fkProperty and references, which name one column", () => {
    @Entity({ name: "cfk_options" })
    class CfkOptions {
      @PrimaryGeneratedColumn() id!: number;
      @ManyToOne(() => CfkOrder, (o: any) => o.options, { fkProperty: "orderKey", references: "region" })
      @RelationColumn(
        columns([
          { name: "order_region", referencedColumn: "region" },
          { name: "order_no", referencedColumn: "order_no" },
        ]),
      )
      order!: CfkOrder;
    }
    const message = problemsOf([CfkOrder, CfkOptions]);
    expect(message).toMatch(/sets the references option/);
    expect(message).toMatch(/sets fkProperty "orderKey"/);
  });
});
