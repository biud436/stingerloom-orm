/**
 * Which `@OneToOne` join columns get a unique index, and where the index
 * shows up: the CREATE TABLE a generated migration writes, and the unique
 * keys the MySQL upsert warning checks. synchronize is pinned against real
 * databases by `__tests__/integration/one-to-one-unique-index.test.ts` and
 * its SQLite counterpart.
 */
import "reflect-metadata";
import { oneToOneUniqueKeys } from "../../src/core/oneToOneUniqueKeys";
import { declaredUniqueKeys } from "../../src/core/entity-manager/upsertUniqueKeys";
import { SchemaGenerator } from "../../src/core/generators/SchemaGenerator";
import { Entity } from "../../src/decorators/Entity";
import { Column } from "../../src/decorators/Column";
import { PrimaryGeneratedColumn } from "../../src/decorators/PrimaryGeneratedColumn";
import { OneToOne } from "../../src/decorators/OneToOne";
import { RelationColumn } from "../../src/decorators/RelationColumn";
import { UniqueIndex } from "../../src/decorators/UniqueIndex";
import type { ColumnMetadata } from "../../src/scanner/ColumnScanner";

describe("oneToOneUniqueKeys", () => {
  it("lists the join column of each owning side", () => {
    expect(
      oneToOneUniqueKeys([{ joinColumn: "profile_id" }, { joinColumn: "badge_id" }], [["id"]]),
    ).toEqual([["profile_id"], ["badge_id"]]);
  });

  it("leaves out the inverse side, which has no join column", () => {
    expect(oneToOneUniqueKeys([{ joinColumn: undefined }], [["id"]])).toEqual([]);
  });

  it("leaves out a relation with unique: false", () => {
    expect(
      oneToOneUniqueKeys([{ joinColumn: "card_id", option: { unique: false } }], [["id"]]),
    ).toEqual([]);
  });

  it("leaves out a column already unique by itself, but not one in a composite key", () => {
    expect(
      oneToOneUniqueKeys(
        [{ joinColumn: "user_id" }, { joinColumn: "profile_id" }, { joinColumn: "team_id" }],
        [["user_id"], ["profile_id"], ["team_id", "slot"]],
      ),
    ).toEqual([["team_id"]]);
  });

  it("lists a column two relations share once", () => {
    expect(
      oneToOneUniqueKeys([{ joinColumn: "profile_id" }, { joinColumn: "profile_id" }], []),
    ).toEqual([["profile_id"]]);
  });

  it("lists every column of a key over several columns as one key", () => {
    expect(
      oneToOneUniqueKeys(
        [
          {
            joinColumn: "order_region",
            joinColumns: [
              { name: "order_region", referencedColumn: "region" },
              { name: "order_no", referencedColumn: "no" },
            ],
          },
        ],
        [["id"]],
      ),
    ).toEqual([["order_region", "order_no"]]);
  });

  it("leaves out a key over several columns that an existing unique key lies within", () => {
    const joinColumns = [
      { name: "order_region", referencedColumn: "region" },
      { name: "order_no", referencedColumn: "no" },
    ];
    expect(
      oneToOneUniqueKeys([{ joinColumn: "order_region", joinColumns }], [["order_no"]]),
    ).toEqual([]);
    expect(
      oneToOneUniqueKeys(
        [{ joinColumn: "order_region", joinColumns }],
        [["order_no", "order_region"]],
      ),
    ).toEqual([]);
    expect(
      oneToOneUniqueKeys(
        [{ joinColumn: "order_region", joinColumns }],
        [["order_no", "line_no"]],
      ),
    ).toEqual([["order_region", "order_no"]]);
  });
});

@Entity({ name: "otu_profile" })
class OtuProfile {
  @PrimaryGeneratedColumn() id!: number;
  @Column({ type: "varchar", length: 40 }) bio!: string;
}

@Entity({ name: "otu_badge" })
class OtuBadge {
  @PrimaryGeneratedColumn() id!: number;
}

@Entity({ name: "otu_user" })
@UniqueIndex(["badgeId"])
class OtuUser {
  @PrimaryGeneratedColumn() id!: number;
  @OneToOne(() => OtuProfile)
  @RelationColumn({ name: "profile_id", nullable: true })
  profile!: OtuProfile | null;
  @Column({ type: "int", name: "badge_id", nullable: true }) badgeId!: number | null;
  @OneToOne(() => OtuBadge)
  @RelationColumn({ name: "badge_id", nullable: true })
  badge!: OtuBadge | null;
}

@Entity({ name: "otu_holder" })
class OtuHolder {
  @PrimaryGeneratedColumn() id!: number;
  @OneToOne(() => OtuProfile, { unique: false })
  @RelationColumn({ name: "profile_id", nullable: true })
  profile!: OtuProfile | null;
}

describe("the CREATE TABLE of a generated migration", () => {
  it.each(["postgres", "mysql", "sqlite"] as const)(
    "creates the join column's unique index on %s, once per column",
    (dialect) => {
      const ddl = new SchemaGenerator({ dialect }).generateUniqueIndexDDL(OtuUser);
      expect(ddl).toHaveLength(2);
      expect(ddl.filter((s) => s.includes("uq_otu_user_profile_id"))).toHaveLength(1);
      expect(ddl.filter((s) => s.includes("uq_otu_user_badge_id"))).toHaveLength(1);
    },
  );

  it("creates none for unique: false", () => {
    expect(new SchemaGenerator({ dialect: "postgres" }).generateUniqueIndexDDL(OtuHolder)).toEqual([]);
  });
});

describe("declaredUniqueKeys with @OneToOne relations", () => {
  const column = (name: string, primary = false): ColumnMetadata =>
    ({ name, propertyKey: name, options: { primary } }) as unknown as ColumnMetadata;

  it("counts the owning side's join column as a unique key", () => {
    class Plain {}
    expect(
      declaredUniqueKeys(Plain, [column("id", true)], new Map(), [
        { joinColumn: "profile_id" },
        { joinColumn: "card_id", option: { unique: false } },
      ]),
    ).toEqual([["id"], ["profile_id"]]);
  });
});
