/* eslint-disable @typescript-eslint/no-explicit-any */
import "reflect-metadata";
import { SchemaGenerator } from "../../src/core/generators/SchemaGenerator";
import { SchemaDiff } from "../../src/core/generators/SchemaDiff";
import { inferJoinColumnShape, joinColumnShape } from "../../src/core/generators/RelatedPkTypeResolver";
import { Entity } from "../../src/decorators/Entity";
import { Column } from "../../src/decorators/Column";
import { PrimaryGeneratedColumn } from "../../src/decorators/PrimaryGeneratedColumn";
import { PrimaryColumn } from "../../src/decorators/PrimaryColumn";
import { ManyToOne } from "../../src/decorators/ManyToOne";
import { RelationColumn } from "../../src/decorators/RelationColumn";

// SchemaGenerator (CREATE TABLE) and SchemaDiff (migrations) share one source
// for the type of a join column. If they disagreed, every diff would alter
// the column again.

@Entity()
class RpkAccount {
  @PrimaryGeneratedColumn({ type: "bigint" })
  id!: number;

  @Column({ type: "varchar", length: 50 })
  handle!: string;

  @Column({ type: "enum", enumValues: ["a", "b"] })
  plan!: string;
}

@Entity()
class RpkCompositeParent {
  @PrimaryColumn({ type: "uuid" })
  regionId!: string;

  @PrimaryColumn({ type: "int" })
  seq!: number;
}

@Entity()
class RpkSession {
  @PrimaryGeneratedColumn()
  id!: number;

  @ManyToOne(() => RpkAccount, (a: any) => a.sessions)
  @RelationColumn({ name: "account_id" })
  account!: RpkAccount;

  @ManyToOne(() => RpkAccount, (a: any) => a.sessions, { createForeignKeyConstraints: false })
  @RelationColumn({ name: "handle_a", referencedColumn: "handle" })
  byHandle!: RpkAccount;

  @ManyToOne(() => RpkAccount, (a: any) => a.sessions, { references: "handle", createForeignKeyConstraints: false })
  @RelationColumn({ name: "handle_b" })
  byReferences!: RpkAccount;

  @ManyToOne(() => RpkAccount, (a: any) => a.sessions, {
    joinColumn: "handle_c",
    references: "handle",
    createForeignKeyConstraints: false,
  })
  byJoinColumn!: RpkAccount;

  @ManyToOne(() => RpkAccount, (a: any) => a.sessions, { createForeignKeyConstraints: false })
  @RelationColumn({ name: "plan", referencedColumn: "plan" })
  byPlan!: RpkAccount;

  @ManyToOne(() => RpkAccount, (a: any) => a.sessions, { createForeignKeyConstraints: false })
  @RelationColumn({ name: "handle_typed", type: "varchar", referencedColumn: "handle" })
  byTyped!: RpkAccount;

  @ManyToOne(() => RpkCompositeParent, (p: any) => p.sessions, { createForeignKeyConstraints: false })
  @RelationColumn({ name: "region_id" })
  region!: RpkCompositeParent;
}

const varchar = (length: number): any => ({ options: { type: "varchar", length } });

describe("the type and length of a join column", () => {
  const shape = (propertyKey: string, options: object = {}) =>
    inferJoinColumnShape(RpkSession, { propertyKey, ...options });

  it("is that of the primary key, the first one of several", () => {
    expect(shape("account").type).toBe("bigint");
    expect(shape("region").type).toBe("uuid");
  });

  it("is that of the column the relation references", () => {
    expect(shape("byHandle", { referencedColumn: "handle" })).toMatchObject({ type: "varchar", length: 50 });
    expect(shape("byReferences")).toMatchObject({ type: "varchar", length: 50 });
  });

  it("does not follow an enum, whose type is its own", () => {
    expect(shape("byPlan", { referencedColumn: "plan" }).type).toBe("bigint");
  });

  it("is that of a decimal with its digits", () => {
    const decimal: any = { options: { type: "decimal", precision: 20, scale: 4 } };
    expect(joinColumnShape(varchar(36), decimal)).toEqual({ type: "decimal", precision: 20, scale: 4 });
    expect(joinColumnShape(varchar(36), decimal, "decimal")).toEqual({ type: "decimal", precision: 20, scale: 4 });
  });

  it("is int for a relation without a target", () => {
    expect(joinColumnShape(undefined, undefined).type).toBe("int");
  });

  it("leaves a declared text one, as long as the column it references", () => {
    expect(shape("byTyped", { type: "varchar", referencedColumn: "handle" })).toMatchObject({
      type: "varchar",
      length: 50,
    });
    const key: any = { options: { type: "int", length: 11 } };
    const lengthFor = (options: object) => joinColumnShape(key, { options }, "varchar").length;
    expect(lengthFor({ type: "uuid" })).toBe(36);
    expect(lengthFor({ type: "text", length: 0 })).toBe(255);
    expect(lengthFor({ type: "char", length: 3 })).toBe(3);
    // Without a limit on PostgreSQL, so the join column has none either.
    expect(lengthFor({ type: "varchar" })).toBeUndefined();
    expect(joinColumnShape(key, key, "varchar").length).toBe(11);
  });

  it("has no length for another declared type", () => {
    expect(joinColumnShape(varchar(36), varchar(50), "bigint")).toEqual({ type: "bigint" });
  });

  it("is the same in CREATE TABLE and in the ADD COLUMN of a diff", async () => {
    const ddl = new SchemaGenerator({ dialect: "postgres" }).generateCreateTableDDL(RpkSession);
    expect(ddl).toContain('"account_id" BIGINT');
    for (const column of ["handle_a", "handle_b", "handle_c", "handle_typed"]) {
      expect(ddl).toContain(`"${column}" VARCHAR(50)`);
    }

    // The database reports a table without the join columns.
    const runner = {
      query: jest.fn(() =>
        Promise.resolve([{ column_name: "id", data_type: "integer", is_nullable: "NO" }]),
      ),
    };
    const diff = await new SchemaDiff().diff([RpkSession], runner, "postgres");
    const added = Object.fromEntries(diff.addColumns.map((c) => [c.columnName, c.columnType]));
    expect(added).toMatchObject({
      account_id: "BIGINT",
      handle_a: "VARCHAR(50)",
      handle_b: "VARCHAR(50)",
      handle_c: "VARCHAR(50)",
      handle_typed: "VARCHAR(50)",
    });
  });
});
