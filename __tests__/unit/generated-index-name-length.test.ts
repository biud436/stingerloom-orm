/**
 * MySQL / MariaDB reject an identifier longer than 64 characters, so an index
 * name the ORM generated from a long table and column name failed there from
 * the first boot ("Identifier name ... is too long"). Such a name is now cut
 * to 55 characters and ended with `_` and 8 hex characters of its SHA-1.
 *
 * PostgreSQL keeps a long name cut to 63 bytes by itself, and existing
 * indexes carry that name, so it is left alone there, as on SQLite. A name
 * the entity gives is used as written everywhere.
 */
import "reflect-metadata";
import { createHash } from "crypto";
import {
  Column,
  Entity,
  FullTextIndex,
  Index,
  PrimaryGeneratedColumn,
  UniqueIndex,
} from "../../src";
import { fitGeneratedIndexName } from "../../src/core/generators/catalogName";
import { SchemaGenerator } from "../../src/core/generators/SchemaGenerator";

const TABLE = "customer_subscription_billing_events";

@Entity({ name: TABLE })
@Index(["externalPaymentProviderReference", "amountInMinorUnits"])
@UniqueIndex(["externalPaymentProviderReference", "amountInMinorUnits"])
@FullTextIndex(["descriptionOfTheBillingEvent"])
class Event {
  @PrimaryGeneratedColumn() id!: number;
  @Index() @Column({ type: "varchar", length: 40 }) externalPaymentProviderReference!: string;
  @Column({ type: "int" }) amountInMinorUnits!: number;
  @Column({ type: "text" }) descriptionOfTheBillingEvent!: string;
}

@Entity({ name: TABLE })
@Index(["externalPaymentProviderReference", "amountInMinorUnits"], {
  name: "idx_named_by_the_entity_and_longer_than_sixty_four_characters_in_total",
})
@UniqueIndex(
  ["externalPaymentProviderReference"],
  "uq_named_by_the_entity_and_longer_than_sixty_four_characters_in_total",
)
class Named {
  @PrimaryGeneratedColumn() id!: number;
  @Column({ type: "varchar", length: 40 }) externalPaymentProviderReference!: string;
  @Column({ type: "int" }) amountInMinorUnits!: number;
}

const sha8 = (name: string) => createHash("sha1").update(name).digest("hex").slice(0, 8);

describe("fitGeneratedIndexName", () => {
  const long = `INDEX_${TABLE}_externalPaymentProviderReference`;

  it("cuts a MySQL name past 64 characters to 55, then _ and a hash of the whole", () => {
    expect(fitGeneratedIndexName(long, "mysql")).toBe(`${long.slice(0, 55)}_${sha8(long)}`);
    expect(fitGeneratedIndexName(long, "mysql")).toHaveLength(64);
  });

  it("keeps a name of 64 characters or fewer", () => {
    const exact = "i".repeat(64);
    expect(fitGeneratedIndexName(exact, "mysql")).toBe(exact);
    expect(fitGeneratedIndexName("INDEX_t_c", "mysql")).toBe("INDEX_t_c");
  });

  it("keeps two long names that share their first 55 characters apart", () => {
    const a = `${long}_a`;
    const b = `${long}_b`;
    expect(fitGeneratedIndexName(a, "mysql")).not.toBe(fitGeneratedIndexName(b, "mysql"));
  });

  it("counts characters, not bytes", () => {
    const korean = `idx_${"설명".repeat(30)}`;
    const fitted = fitGeneratedIndexName(korean, "mysql");
    expect(Array.from(fitted)).toHaveLength(64);
    expect(fitted.startsWith(Array.from(korean).slice(0, 55).join(""))).toBe(true);
  });

  it("leaves PostgreSQL and SQLite names alone", () => {
    expect(fitGeneratedIndexName(long, "postgres")).toBe(long);
    expect(fitGeneratedIndexName(long, "sqlite")).toBe(long);
  });
});

describe("SchemaGenerator: generated index names on MySQL", () => {
  const names = (dialect: "mysql" | "postgres", entity: Function) =>
    new SchemaGenerator({ dialect }).generateIndexDefs(entity as any).map((def) => def.name);

  it("fits every kind it names itself", () => {
    const generated = [
      `INDEX_${TABLE}_externalPaymentProviderReference`,
      `idx_${TABLE}_externalPaymentProviderReference_amountInMinorUnits`,
      `fts_${TABLE}_descriptionOfTheBillingEvent`,
      `uq_${TABLE}_externalPaymentProviderReference_amountInMinorUnits`,
    ];

    expect(names("mysql", Event)).toEqual(
      generated.map((name) => `${name.slice(0, 55)}_${sha8(name)}`),
    );
  });

  it("puts the fitted name in the statements", () => {
    const [single] = new SchemaGenerator({ dialect: "mysql" }).generateIndexDefs(Event);
    expect(single.ddl).toBe(
      `CREATE INDEX \`${single.name}\` ON \`${TABLE}\` (\`externalPaymentProviderReference\`)`,
    );
    expect(single.drop).toBe(`DROP INDEX \`${single.name}\` ON \`${TABLE}\``);
  });

  it("keeps the names on PostgreSQL", () => {
    expect(names("postgres", Event)[0]).toBe(`INDEX_${TABLE}_externalPaymentProviderReference`);
  });

  it("uses a name the entity gives as written", () => {
    expect(names("mysql", Named)).toEqual([
      "idx_named_by_the_entity_and_longer_than_sixty_four_characters_in_total",
      "uq_named_by_the_entity_and_longer_than_sixty_four_characters_in_total",
    ]);
  });
});
