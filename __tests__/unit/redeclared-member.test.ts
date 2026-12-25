/* eslint-disable @typescript-eslint/no-explicit-any */
import "reflect-metadata";
import {
  Column, DiscriminatorValue, Entity, EntitySchema, Index, Inheritance, PrimaryColumn, PrimaryGeneratedColumn, SnakeNamingStrategy, TenantColumn,
} from "../../src";
import { COLUMN_TOKEN } from "../../src/decorators/Column";
import { ENTITY_TOKEN } from "../../src/decorators/Entity";
import { TENANT_COLUMN_TOKEN } from "../../src/decorators/TenantColumn";
import { applyNamingStrategyToEntities } from "../../src/core/entity-manager/applyNamingStrategy";
import { collectTableColumns } from "../../src/core/generators/entityColumns";
import { tableSingleIndexes } from "../../src/core/generators/tableIndexes";

const columnsOf = (entity: any, property: string) =>
  Reflect.getMetadata(ENTITY_TOKEN, entity).columns.filter((c: any) => c.propertyKey === property);

describe("an index on a property that a subclass declares again", () => {
  function declare(strategy: "SINGLE_TABLE" | "JOINED" | "TABLE_PER_CLASS") {
    const table = (name: string) => (strategy === "SINGLE_TABLE" ? undefined : { name });
    @Entity({ name: "ri_root" })
    @Inheritance({ strategy })
    class Root {
      @PrimaryColumn({ type: "int" }) id!: number;
      @Index() @Column({ type: "varchar", length: 20 }) name!: string;
    }
    @Entity(table("ri_child"))
    @DiscriminatorValue("child")
    class Child extends Root {
      @Index() @Column({ type: "varchar", length: 50 }) declare name: string;
      @Index() @Column({ type: "int", nullable: true }) score!: number;
    }
    @Entity(table("ri_grandchild"))
    @DiscriminatorValue("grandchild")
    class Grandchild extends Child {
      @Index() @Column({ type: "bigint", nullable: true }) declare score: number;
    }
    return { Root, Child, Grandchild };
  }

  const names = (entity: any) => tableSingleIndexes(entity).map((index) => index.name);

  it.each(["SINGLE_TABLE", "TABLE_PER_CLASS"] as const)("is listed once, %s", (strategy) => {
    const { Root, Child, Grandchild } = declare(strategy);
    expect(names(Root)).toEqual(["name"]);
    expect(names(Child)).toEqual(["name", "score"]);
    expect(names(Grandchild)).toEqual(["name", "score"]);
  });

  it("stays on the table that has the column, JOINED", () => {
    const { Root, Child, Grandchild } = declare("JOINED");
    expect(names(Root)).toEqual(["name"]);
    expect(names(Child)).toEqual(["score"]);
    expect(names(Grandchild)).toEqual(["score"]);
  });
});

describe("a column that a subclass declares again", () => {
  it.each(["SINGLE_TABLE", "JOINED", "TABLE_PER_CLASS"] as const)("has the name the root gives it, %s", (strategy) => {
    @Entity({ name: "rn_root" })
    @Inheritance({ strategy })
    class Root {
      @PrimaryColumn({ type: "int" }) id!: number;
      @Column({ type: "varchar", length: 20, name: "full_name" }) name!: string;
    }
    @Entity(strategy === "SINGLE_TABLE" ? undefined : { name: "rn_child" })
    @DiscriminatorValue("child")
    class Child extends Root {
      @Column({ type: "varchar", length: 50 }) declare name: string;
    }
    expect(columnsOf(Child, "name")).toMatchObject([{ name: "full_name", nameExplicit: true, options: { length: 50 } }]);
    const [held] = Reflect.getMetadata(COLUMN_TOKEN, Child.prototype).filter((c: any) => c.propertyKey === "name");
    expect(held.name).toBe("full_name");
    expect(columnsOf(Root, "name")).toMatchObject([{ options: { length: 20 } }]);
  });

  it("follows the naming strategy like the root's column", () => {
    @Entity({ name: "rf_root" })
    @Inheritance({ strategy: "JOINED" })
    class Root {
      @PrimaryColumn({ type: "int" }) id!: number;
      @Column({ type: "varchar", length: 20, name: "fullName" }) fullName!: string;
      @Column({ type: "varchar", length: 20 }) nickName!: string;
    }
    @Entity({ name: "rf_child" })
    @DiscriminatorValue("child")
    class Child extends Root {
      @Column({ type: "varchar", length: 50 }) declare fullName: string;
      @Column({ type: "varchar", length: 50, name: "nickName" }) declare nickName: string;
    }
    applyNamingStrategyToEntities([Root, Child], new SnakeNamingStrategy());
    for (const entity of [Root, Child]) {
      expect(columnsOf(entity, "fullName")).toMatchObject([{ name: "fullName" }]);
      expect(columnsOf(entity, "nickName")).toMatchObject([{ name: "nick_name" }]);
    }
  });

  it("has the name that a class between it and the root gives it", () => {
    @Entity({ name: "rm_root" })
    @Inheritance({ strategy: "JOINED" })
    class Root {
      @PrimaryColumn({ type: "int" }) id!: number;
    }
    @Entity({ name: "rm_child" })
    @DiscriminatorValue("child")
    class Child extends Root {
      @Column({ type: "int" }) level!: number;
    }
    @Entity({ name: "rm_grandchild" })
    @DiscriminatorValue("grandchild")
    class Grandchild extends Child {
      @Column({ type: "bigint", name: "lvl" }) declare level: number;
    }
    expect(columnsOf(Child, "level")).toMatchObject([{ name: "level" }]);
    expect(columnsOf(Grandchild, "level")).toMatchObject([{ name: "level", options: { type: "bigint" } }]);
  });

  it("leaves the columns of the root alone", () => {
    @Entity({ name: "rl_root" })
    @Inheritance({ strategy: "JOINED" })
    class Root {
      @Column({ type: "int", name: "user_id" }) @PrimaryGeneratedColumn() id!: number;
    }
    const before = columnsOf(Root, "id")[0].name;
    @Entity({ name: "rl_child" })
    @DiscriminatorValue("child")
    class Child extends Root {
      @Column({ type: "int" }) score!: number;
    }
    expect(columnsOf(Root, "id")[0].name).toBe(before);
    expect(columnsOf(Child, "id")[0].name).toBe(before);
  });

  it("names the tenant column of the subclass too", () => {
    @Entity({ name: "rt_root" })
    @Inheritance({ strategy: "TABLE_PER_CLASS" })
    class Root {
      @PrimaryColumn({ type: "int" }) id!: number;
      @TenantColumn() tenantId!: string;
    }
    @Entity({ name: "rt_child" })
    @DiscriminatorValue("child")
    class Child extends Root {
      @TenantColumn({ name: "org_id" }) declare tenantId: string;
    }
    expect(columnsOf(Child, "tenantId")).toMatchObject([{ name: "tenantId" }]);
    expect(Reflect.getMetadata(TENANT_COLUMN_TOKEN, Child).name).toBeUndefined();
    expect(columnsOf(Root, "tenantId")).toMatchObject([{ name: "tenantId" }]);
  });

  it("stays the primary key when one property has two decorators", () => {
    @Entity({ name: "rp_above" })
    class Above {
      @Column({ type: "int" }) @PrimaryGeneratedColumn() id!: number;
    }
    @Entity({ name: "rp_below" })
    class Below {
      @PrimaryGeneratedColumn() @Column({ type: "int" }) id!: number;
    }
    for (const entity of [Above, Below]) expect(columnsOf(entity, "id")).toMatchObject([{ options: { primary: true } }]);
  });

  it("replaces the inherited one in an EntitySchema", () => {
    class Base {
      @PrimaryColumn({ type: "int" }) id!: number;
      @Index() @Column({ type: "varchar", length: 20 }) name!: string;
    }
    class Player extends Base {}
    new EntitySchema({
      target: Player,
      tableName: "rs_player",
      columns: { name: { type: "varchar", length: 50, index: true } } as any,
    });
    expect(columnsOf(Player, "name")).toMatchObject([{ options: { length: 50 } }]);
    expect(collectTableColumns(Player).filter((c) => c.name === "name")).toMatchObject([{ options: { length: 50 } }]);
    expect(tableSingleIndexes(Player)).toHaveLength(1);
  });
});
