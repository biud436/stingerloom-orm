/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * SchemaGenerator names every index and foreign key constraint it creates
 * and pairs it with the statement that drops it. `migrate:generate` matches
 * those names against the database to find what an existing table lacks, so
 * a name here must be exactly the one the DDL creates, and the one
 * `synchronize` checks for.
 *
 * Also pins which index declarations belong on a table in an inheritance
 * hierarchy: a JOINED child's table holds only its own columns, so the
 * indexes its parent declares are not created on it.
 */
import "reflect-metadata";
import {
  Column,
  DiscriminatorColumn,
  Entity,
  FullTextIndex,
  Index,
  Inheritance,
  JsonIndex,
  ManyToOne,
  OneToOne,
  PrimaryGeneratedColumn,
  RelationColumn,
  UniqueIndex,
} from "../../src";
import {
  SchemaDialect,
  SchemaGenerator,
} from "../../src/core/generators/SchemaGenerator";
import { JSON_INDEX_TOKEN } from "../../src/decorators/JsonIndex";
import { SnakeNamingStrategy } from "../../src/core/generators/SnakeNamingStrategy";

@Entity({ name: "tod_owner" })
class Owner {
  @PrimaryGeneratedColumn() id!: number;
}

@Entity({ name: "tod_item" })
@Index(["code", "qty"])
@UniqueIndex(["code"])
@FullTextIndex(["body"])
class Item {
  @PrimaryGeneratedColumn() id!: number;
  @Index() @Column({ type: "varchar", length: 20 }) code!: string;
  @Column({ type: "int" }) qty!: number;
  @Column({ type: "text" }) body!: string;
  @JsonIndex({ path: "tags" })
  @Column({ type: "jsonb", nullable: true })
  data!: unknown;
  @ManyToOne(() => Owner, () => undefined, { onDelete: "CASCADE" })
  @RelationColumn({ name: "owner_id" })
  owner!: Owner;
  @OneToOne(() => Owner)
  @RelationColumn({ name: "main_owner_id" })
  mainOwner!: Owner;
}

@Entity({ name: "tod_pinned", schema: "tod_app" })
class Pinned {
  @PrimaryGeneratedColumn() id!: number;
  @Index() @Column({ type: "varchar", length: 20 }) code!: string;
  @ManyToOne(() => Owner, () => undefined)
  @RelationColumn({ name: "owner_id" })
  owner!: Owner;
}

const DIALECTS: SchemaDialect[] = ["sqlite", "postgres", "mysql"];

describe("SchemaGenerator index and foreign key definitions", () => {
  describe.each(DIALECTS)("%s", (dialect) => {
    const sg = new SchemaGenerator({ dialect });

    it("lists every index kind, in the order a new table creates them", () => {
      const defs = sg.generateIndexDefs(Item);

      expect(defs.map((def) => def.ddl)).toEqual([
        ...sg.generateCreateIndexDDL(Item),
        ...sg.generateCompositeIndexDDL(Item),
        ...sg.generateFullTextIndexDDL(Item),
        ...sg.generateJsonIndexDDL(Item),
        ...sg.generateUniqueIndexDDL(Item),
      ]);
      expect(defs.every((def) => def.table === "tod_item")).toBe(true);
    });

    it("names each index as its DDL creates it", () => {
      const quote = dialect === "mysql" ? "`" : '"';
      const defs = sg.generateIndexDefs(Item);
      expect(defs.length).toBeGreaterThan(0);
      for (const def of defs) {
        expect(def.ddl).toContain(`INDEX `);
        expect(def.ddl).toContain(`${quote}${def.name}${quote} ON `);
      }
    });

    it("lists the foreign key constraints generateForeignKeyDDL adds", () => {
      const defs = sg.generateForeignKeyDefs(Item);

      expect(defs.map((def) => def.ddl)).toEqual(sg.generateForeignKeyDDL(Item));
      expect(defs.map((def) => def.name)).toEqual(
        dialect === "sqlite" ? [] : sg.foreignKeyNames(Item),
      );
      if (dialect !== "sqlite") expect(defs).toHaveLength(2);
    });
  });

  it("names the indexes of each kind", () => {
    const names = new SchemaGenerator({ dialect: "postgres" })
      .generateIndexDefs(Item)
      .map((def) => def.name);

    expect(names).toEqual([
      "INDEX_tod_item_code",
      "idx_tod_item_code_qty",
      "fts_tod_item_body",
      "idx_tod_item_data_tags_gin",
      "uq_tod_item_code",
      "uq_tod_item_main_owner_id",
    ]);
  });

  it("names the indexes with the naming strategy it is given", () => {
    @Entity({ name: "tod_snake" })
    class Snake {
      @PrimaryGeneratedColumn() id!: number;
      @Index() @Column({ type: "varchar", length: 20 }) code!: string;
    }
    const strategy = new SnakeNamingStrategy();
    strategy.indexName = (table, column) => `ix__${table}__${column}`;

    const [def] = new SchemaGenerator({
      dialect: "sqlite",
      namingStrategy: strategy,
    }).generateIndexDefs(Snake);

    expect(def.name).toBe("ix__tod_snake__code");
    expect(def.ddl).toContain('"ix__tod_snake__code"');
  });

  describe("DROP statements", () => {
    it("drops a MySQL index on its table and a constraint with DROP FOREIGN KEY", () => {
      const sg = new SchemaGenerator({ dialect: "mysql" });
      const [index] = sg.generateIndexDefs(Item);
      const [fk] = sg.generateForeignKeyDefs(Item);

      expect(index.drop).toBe("DROP INDEX `INDEX_tod_item_code` ON `tod_item`");
      expect(fk.drop).toBe(`ALTER TABLE \`tod_item\` DROP FOREIGN KEY \`${fk.name}\``);
    });

    it("drops a PostgreSQL index in its table's schema", () => {
      const sg = new SchemaGenerator({ dialect: "postgres" });

      expect(sg.generateIndexDefs(Item)[0].drop).toBe(
        'DROP INDEX IF EXISTS "public"."INDEX_tod_item_code"',
      );
      expect(sg.generateIndexDefs(Pinned)[0].drop).toBe(
        'DROP INDEX IF EXISTS "tod_app"."INDEX_tod_pinned_code"',
      );
      const [fk] = sg.generateForeignKeyDefs(Pinned);
      expect(fk.ddl).toContain('ALTER TABLE "tod_app"."tod_pinned" ADD CONSTRAINT');
      expect(fk.drop).toBe(
        `ALTER TABLE "tod_app"."tod_pinned" DROP CONSTRAINT IF EXISTS "${fk.name}"`,
      );
    });

    it("drops a SQLite index by name", () => {
      const [index] = new SchemaGenerator({ dialect: "sqlite" }).generateIndexDefs(Item);

      expect(index.drop).toBe('DROP INDEX IF EXISTS "INDEX_tod_item_code"');
    });

    it("has no foreign key constraint to add on SQLite", () => {
      expect(
        new SchemaGenerator({ dialect: "sqlite" }).generateForeignKeyDefs(Item),
      ).toEqual([]);
    });

    it("keeps the onDelete action in the constraint it adds", () => {
      const [fk] = new SchemaGenerator({ dialect: "postgres" }).generateForeignKeyDefs(Item);

      expect(fk.ddl).toContain("ON DELETE CASCADE");
    });
  });
});

describe("index declarations in an inheritance hierarchy", () => {
  @Entity({ name: "tod_vehicle" })
  @Inheritance({ strategy: "JOINED" })
  @UniqueIndex(["vin"])
  @Index(["make", "vin"])
  @FullTextIndex(["notes"])
  class Vehicle {
    @PrimaryGeneratedColumn() id!: number;
    @Index() @Column({ type: "varchar", length: 20 }) make!: string;
    @Column({ type: "varchar", length: 20 }) vin!: string;
    @Column({ type: "text" }) notes!: string;
    @JsonIndex() @Column({ type: "jsonb", nullable: true }) specs!: unknown;
  }

  @Entity({ name: "tod_car" })
  class Car extends Vehicle {
    @Column({ type: "int" }) doors!: number;
  }

  @Entity({ name: "tod_truck" })
  @UniqueIndex(["plate"])
  @Index(["axles", "plate"])
  @FullTextIndex(["cargo"])
  class Truck extends Vehicle {
    @Index() @Column({ type: "int" }) axles!: number;
    @Column({ type: "varchar", length: 20 }) plate!: string;
    @Column({ type: "text" }) cargo!: string;
    @JsonIndex() @Column({ type: "jsonb", nullable: true }) load!: unknown;
  }

  @Entity({ name: "tod_payment" })
  @Inheritance({ strategy: "SINGLE_TABLE" })
  @DiscriminatorColumn({ name: "kind", type: "varchar", length: 20 })
  class Payment {
    @PrimaryGeneratedColumn() id!: number;
    @Index() @Column({ type: "int" }) amount!: number;
  }

  @Entity()
  class CardPayment extends Payment {
    @Index() @Column({ type: "varchar", length: 4, nullable: true }) last4!: string;
  }

  @Entity({ name: "tod_doc" })
  @Inheritance({ strategy: "TABLE_PER_CLASS" })
  class Doc {
    @PrimaryGeneratedColumn() id!: number;
    @Index() @Column({ type: "varchar", length: 20 }) code!: string;
  }

  @Entity({ name: "tod_invoice" })
  class Invoice extends Doc {
    @Column({ type: "int" }) total!: number;
  }

  const sg = new SchemaGenerator({ dialect: "postgres" });
  const names = (entity: any) => sg.generateIndexDefs(entity).map((def) => def.name);

  it("creates a JOINED root's indexes on the root's table", () => {
    expect(names(Vehicle)).toEqual([
      "INDEX_tod_vehicle_make",
      "idx_tod_vehicle_make_vin",
      "fts_tod_vehicle_notes",
      "idx_tod_vehicle_specs_gin",
      "uq_tod_vehicle_vin",
    ]);
  });

  it("does not repeat a JOINED parent's indexes on a child that declares none", () => {
    expect(names(Car)).toEqual([]);
    for (const dialect of ["sqlite", "mysql"] as const) {
      expect(new SchemaGenerator({ dialect }).generateIndexDefs(Car)).toEqual([]);
    }
  });

  it("keeps only a JOINED child's own indexes when it declares some", () => {
    expect(names(Truck)).toEqual([
      "INDEX_tod_truck_axles",
      "idx_tod_truck_axles_plate",
      "fts_tod_truck_cargo",
      "idx_tod_truck_load_gin",
      "uq_tod_truck_plate",
    ]);
    // The parent keeps its own list.
    expect(names(Vehicle)).toHaveLength(5);
  });

  it("creates a SINGLE_TABLE child's indexes on the root's table", () => {
    expect(names(CardPayment)).toEqual([
      "INDEX_tod_payment_amount",
      "INDEX_tod_payment_last4",
    ]);
  });

  it("repeats a TABLE_PER_CLASS parent's indexes on the child's table, which has the columns", () => {
    expect(names(Invoice)).toEqual(["INDEX_tod_invoice_code"]);
  });
});

describe("@JsonIndex on a subclass", () => {
  it("does not add the subclass's index to its parent or a sibling", () => {
    @Entity({ name: "tod_json_base" })
    class Base {
      @PrimaryGeneratedColumn() id!: number;
      @JsonIndex() @Column({ type: "jsonb", nullable: true }) meta!: unknown;
    }

    @Entity({ name: "tod_json_a" })
    class A extends Base {
      @JsonIndex() @Column({ type: "jsonb", nullable: true }) extraA!: unknown;
    }

    @Entity({ name: "tod_json_b" })
    class B extends Base {
      @JsonIndex() @Column({ type: "jsonb", nullable: true }) extraB!: unknown;
    }

    const keys = (cls: any) =>
      (Reflect.getMetadata(JSON_INDEX_TOKEN, cls) as any[]).map((m) => m.propertyKey);

    expect(keys(Base)).toEqual(["meta"]);
    expect(keys(A)).toEqual(["meta", "extraA"]);
    expect(keys(B)).toEqual(["meta", "extraB"]);
  });
});
