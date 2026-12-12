/**
 * The notices `synchronize` and `migrate:generate` log about what they do not
 * compare on an existing table list only the kinds the entities can run into.
 * The SQLite integration test covers the logging itself; this pins the
 * dialect-specific kinds and the code-first entry point.
 */
import "reflect-metadata";
import {
  Column,
  Entity,
  ManyToOne,
  OneToOne,
  PrimaryGeneratedColumn,
  RelationColumn,
  defineEntity,
  t,
} from "../../src";
import {
  describeGenerateGaps,
  describeSynchronizeGaps,
} from "../../src/core/generators/uncomparedSchemaChanges";

@Entity({ name: "ucsc_ticket" })
class Ticket {
  @PrimaryGeneratedColumn() id!: number;
  @Column({ type: "enum", enumValues: ["open", "closed"] }) status!: string;
}

@Entity({ name: "ucsc_owner" })
class Owner {
  @PrimaryGeneratedColumn() id!: number;
}

@Entity({ name: "ucsc_pet" })
class Pet {
  @PrimaryGeneratedColumn() id!: number;
  @ManyToOne(() => Owner, () => undefined)
  @RelationColumn({ name: "owner_id" })
  owner!: Owner;
}

@Entity({ name: "ucsc_profile" })
class Profile {
  @PrimaryGeneratedColumn() id!: number;
  @OneToOne(() => Owner, { onDelete: "SET NULL" })
  @RelationColumn({ name: "owner_id" })
  owner!: Owner;
}

const kindsOf = (notice: string) =>
  notice.slice(notice.indexOf(": ") + 2, notice.indexOf(". "));

/**
 * migrate:generate compares an index's key columns and uniqueness, and drops
 * an index its naming strategy named that no entity declares; synchronize
 * drops no index.
 */
const GENERATE_INDEXES =
  "removed or redefined expression indexes, changed index where/using/include";

describe("uncompared schema change notices", () => {
  it("does not list ENUM value lists, which the diff compares on every dialect", () => {
    expect(kindsOf(describeSynchronizeGaps([Ticket], "mysql"))).toBe(
      "removed or redefined indexes",
    );
    expect(kindsOf(describeSynchronizeGaps([Ticket], "postgres"))).toBe(
      "removed or redefined indexes",
    );
  });

  it("lists missing foreign key constraints on SQLite only, for synchronize and migrate:generate alike", () => {
    const sqliteGap = "foreign key constraints for relations added to an existing table";
    expect(kindsOf(describeSynchronizeGaps([Owner, Pet], "sqlite"))).toBe(
      `removed or redefined indexes, ${sqliteGap}`,
    );
    expect(kindsOf(describeGenerateGaps([Owner, Pet], "sqlite"))).toBe(
      `${GENERATE_INDEXES}, ${sqliteGap}`,
    );
    expect(kindsOf(describeSynchronizeGaps([Owner, Pet], "postgres"))).toBe(
      "removed or redefined indexes",
    );
    expect(kindsOf(describeGenerateGaps([Owner, Pet], "mysql"))).toBe(GENERATE_INDEXES);
  });

  it("does not list foreign key constraints on SQLite when no entity declares a relation", () => {
    expect(kindsOf(describeGenerateGaps([Ticket], "sqlite"))).toBe(GENERATE_INDEXES);
  });

  it("starts each notice with the command it describes", () => {
    expect(describeSynchronizeGaps([Ticket], "mysql")).toMatch(
      /^synchronize does not apply these to existing tables: /,
    );
    expect(describeGenerateGaps([Ticket], "mysql")).toMatch(
      /^migrate:generate does not write these for existing tables: /,
    );
  });

  it("counts an owning @OneToOne's onDelete", () => {
    expect(kindsOf(describeSynchronizeGaps([Owner, Profile], "mysql"))).toBe(
      "changed foreign key onDelete/onUpdate, removed or redefined indexes",
    );
  });

  it("lists changed onDelete/onUpdate for migrate:generate on SQLite only, which cannot change a constraint", () => {
    expect(kindsOf(describeGenerateGaps([Owner, Profile], "postgres"))).toBe(GENERATE_INDEXES);
    expect(kindsOf(describeGenerateGaps([Owner, Profile], "mysql"))).toBe(GENERATE_INDEXES);
    expect(kindsOf(describeGenerateGaps([Owner, Profile], "sqlite"))).toBe(
      `changed foreign key onDelete/onUpdate, ${GENERATE_INDEXES}, ` +
        "foreign key constraints for relations added to an existing table",
    );
  });

  it("reads defineEntity() declarations", () => {
    const Order = defineEntity("ucsc_order", {
      id: t.int().primary().generated(),
      state: t.varchar(20).default("new"),
    });

    expect(kindsOf(describeSynchronizeGaps([Order], "postgres"))).toBe(
      "changed column defaults, removed or redefined indexes",
    );
  });

  it("lists for migrate:generate only the defaults it leaves out: removed ones, or every change on SQLite", () => {
    const Order = defineEntity("ucsc_order_generate", {
      id: t.int().primary().generated(),
      state: t.varchar(20).default("new"),
    });

    expect(kindsOf(describeGenerateGaps([Order], "postgres"))).toBe(
      `removed column defaults, ${GENERATE_INDEXES}`,
    );
    expect(kindsOf(describeGenerateGaps([Order], "mysql"))).toBe(
      `removed column defaults, ${GENERATE_INDEXES}`,
    );
    expect(kindsOf(describeGenerateGaps([Order], "sqlite"))).toBe(
      `changed column defaults, ${GENERATE_INDEXES}`,
    );
  });
});
