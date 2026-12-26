/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * SQLite In-Memory: a relation whose foreign key holds the tenant column
 * never moves a row to another tenant, nor clears its tenant.
 *
 * The tenant column can belong to a relation as well: a `tenant` relation on
 * `tenant_id`, or a key over `(tenant_id, user_id)`. `save()` wrote the
 * related row's key there after the ORM had filled in the active tenant.
 */
import "reflect-metadata";
import { Entity } from "../../../src/decorators/Entity";
import { Column } from "../../../src/decorators/Column";
import { PrimaryColumn } from "../../../src/decorators/PrimaryColumn";
import { PrimaryGeneratedColumn } from "../../../src/decorators/PrimaryGeneratedColumn";
import { ManyToOne } from "../../../src/decorators/ManyToOne";
import { RelationColumn } from "../../../src/decorators/RelationColumn";
import { NonTenantEntity, TenantColumn } from "../../../src/decorators/TenantColumn";
import { bufferPlugin } from "../../../src/core/plugin/buffer/bufferPlugin";
import { EntityManager } from "../../../src/core/EntityManager";
import { OrmErrorCode } from "../../../src/errors/OrmErrorCode";
import { MetadataContext } from "../../../src/metadata/MetadataContext";

@NonTenantEntity()
@Entity({ name: "trk_tenants" })
class Tenant {
  @PrimaryColumn({ type: "varchar", length: 64 }) id!: string;
  @Column({ type: "varchar", length: 40 }) name!: string;
}

/** The tenant column is the key of `tenant`. */
@Entity({ name: "trk_docs" })
class Doc {
  @PrimaryGeneratedColumn() id!: number;
  @Column({ type: "varchar", length: 40 }) title!: string;
  @TenantColumn({ name: "tenant_id" }) tenantId!: string;
  @ManyToOne(() => Tenant, () => undefined as any)
  @RelationColumn({ name: "tenant_id" })
  tenant?: Tenant | null;
}

@Entity({ name: "trk_users" })
class User {
  @PrimaryColumn({ type: "varchar", length: 64 }) tenant_id!: string;
  @PrimaryColumn({ type: "int" }) id!: number;
  @Column({ type: "varchar", length: 40 }) name!: string;
}

/** The tenant column is one of the two columns of the key of `user`. */
@Entity({ name: "trk_notes" })
class Note {
  @PrimaryGeneratedColumn() id!: number;
  @Column({ type: "varchar", length: 40 }) title!: string;
  @TenantColumn({ name: "tenant_id" }) tenantId!: string;
  @ManyToOne(() => User, () => undefined as any)
  @RelationColumn([
    { name: "tenant_id", referencedColumn: "tenant_id" },
    { name: "user_id", referencedColumn: "id", nullable: true },
  ])
  user?: User | null;
}

/** The two shapes again, with the tenant column declared as a plain `@Column`. */
@Entity({ name: "trk_plain_docs" })
class PlainDoc {
  @PrimaryGeneratedColumn() id!: number;
  @Column({ type: "varchar", length: 40 }) title!: string;
  @Column({ type: "varchar", length: 64, name: "tenant_id" }) tenantId!: string;
  @ManyToOne(() => Tenant, () => undefined as any)
  @RelationColumn({ name: "tenant_id" })
  tenant?: Tenant | null;
}

@Entity({ name: "trk_plain_notes" })
class PlainNote {
  @PrimaryGeneratedColumn() id!: number;
  @Column({ type: "varchar", length: 40 }) title!: string;
  @Column({ type: "varchar", length: 64, name: "tenant_id" }) tenantId!: string;
  @ManyToOne(() => User, () => undefined as any)
  @RelationColumn([
    { name: "tenant_id", referencedColumn: "tenant_id" },
    { name: "user_id", referencedColumn: "id", nullable: true },
  ])
  user?: User | null;
}

/** No property for the tenant column but the one the relation's key goes under. */
@Entity({ name: "trk_bare_docs" })
class BareDoc {
  @PrimaryGeneratedColumn() id!: number;
  @Column({ type: "varchar", length: 40 }) title!: string;
  @ManyToOne(() => Tenant, () => undefined as any)
  @RelationColumn({ name: "tenant_id" })
  tenant?: Tenant | null;
}

/** The relation property itself carries the column. */
@Entity({ name: "trk_self_docs" })
class SelfDoc {
  @PrimaryGeneratedColumn() id!: number;
  @Column({ type: "varchar", length: 40 }) title!: string;
  @Column({ type: "varchar", length: 64, name: "tenant_id" })
  @ManyToOne(() => Tenant, () => undefined as any)
  @RelationColumn({ name: "tenant_id" })
  tenant?: any;
}

/** A tenant column that may be empty. */
@Entity({ name: "trk_loose_docs" })
class LooseDoc {
  @PrimaryGeneratedColumn() id!: number;
  @Column({ type: "varchar", length: 40 }) title!: string;
  @Column({ type: "varchar", length: 64, name: "tenant_id", nullable: true }) tenantId!: string | null;
  @ManyToOne(() => Tenant, () => undefined as any)
  @RelationColumn({ name: "tenant_id", nullable: true })
  tenant?: Tenant | null;
}

describe("[Integration] SQLite: a relation that holds the tenant column", () => {
  let em: EntityManager;
  const as = <T>(tenant: string, work: () => T): T => MetadataContext.run(tenant, work) as T;

  beforeEach(async () => {
    em = new EntityManager();
    await em.register({
      type: "sqlite",
      database: ":memory:",
      synchronize: true,
      entities: [Tenant, Doc, User, Note, PlainDoc, PlainNote, BareDoc, SelfDoc, LooseDoc],
      tenantStrategy: "tenant_column",
      logging: false,
    } as any);
    em.extend(bufferPlugin());
    await em.insertMany(Tenant, [{ id: "a", name: "A" }, { id: "b", name: "B" }]);
    for (const tenant of ["a", "b"]) {
      await as(tenant, () => em.insertMany(User, [{ tenant_id: tenant, id: 5, name: `${tenant}5` }]));
    }
  });

  afterEach(() => em.propagateShutdown({ closeConnections: true } as any));

  const stored = (table: string): Promise<any[]> => em.query(`SELECT * FROM ${table} ORDER BY id`);

  const cases: Array<[string, any, string, (tenant: string) => object]> = [
    ["a relation on the tenant column", Doc, "trk_docs", (tenant) => ({ tenant: { id: tenant } })],
    ["a bare key of that relation", Doc, "trk_docs", (tenant) => ({ tenant })],
    ["a key over the tenant column and another", Note, "trk_notes", (tenant) => ({ user: { tenant_id: tenant, id: 5 } })],
    ["a relation on a plain @Column", PlainDoc, "trk_plain_docs", (tenant) => ({ tenant: { id: tenant } })],
    ["a key over a plain @Column and another", PlainNote, "trk_plain_notes", (tenant) => ({ user: { tenant_id: tenant, id: 5 } })],
    ["a relation on the column the ORM adds", BareDoc, "trk_bare_docs", (tenant) => ({ tenant: { id: tenant } })],
  ];

  const writes: Array<[string, (Target: any, row: any) => Promise<unknown>]> = [
    ["save()", (T, row) => em.save(T, row) as Promise<unknown>],
    ["saveMany()", (T, row) => em.saveMany(T, [row, { ...row }]) as Promise<unknown>],
    ["insertMany()", (T, row) => em.insertMany(T, [row])],
    ["insertManyAndReturn()", (T, row) => em.insertManyAndReturn(T, [row])],
    ["upsert()", (T, row) => em.upsert(T, { id: 90, ...row })],
    ["insertIgnore()", (T, row) => em.insertIgnore(T, { id: 90, ...row })],
    ["batchUpsert()", (T, row) => em.batchUpsert(T, [{ id: 90, ...row }]) as Promise<unknown>],
    ["createInsertBuilder()", (T, row) => em.createInsertBuilder(T).values([row]).execute() as Promise<unknown>],
    ["a write buffer", async (T, row) => {
      const buffer = (em as any).buffer();
      buffer.persist(Object.assign(new T(), row));
      await buffer.flush();
    }],
  ];

  describe.each(cases)("%s", (_name, Target, table, related) => {
    it.each(writes)("%s refuses a new row related to another tenant", async (_write, write) => {
      await expect(as("a", () => write(Target, { title: "x", ...related("b") }))).rejects.toMatchObject({
        code: OrmErrorCode.TENANT_MISMATCH,
      });
      // The stated tenant does not hide the related one.
      const stated = Target === BareDoc ? { tenant_id: "a" } : { tenantId: "a" };
      await expect(as("a", () => write(Target, { title: "x", ...stated, ...related("b") }))).rejects.toMatchObject({
        code: OrmErrorCode.TENANT_MISMATCH,
      });
      expect(await stored(table)).toEqual([]);
    });

    it.each(writes)("%s writes a row related to its own tenant", async (_write, write) => {
      await as("a", () => write(Target, { title: "x", ...related("a") }));
      const rows = await stored(table);
      expect(rows.length).toBeGreaterThan(0);
      for (const row of rows) expect(row).toMatchObject({ title: "x", tenant_id: "a" });
      if (Target === Note || Target === PlainNote) for (const row of rows) expect(row.user_id).toBe(5);
    });

    it.each(writes)("%s without a tenant reports the missing context", async (_write, write) => {
      const row = { title: "x", ...related("b") };
      await expect(as("public", () => write(Target, row))).rejects.toMatchObject({
        code: OrmErrorCode.MISSING_TENANT_CONTEXT,
      });
    });

    it("save() and saveMany() do not move a stored row", async () => {
      const [first, second] = (await as("a", () => em.saveMany(Target, [{ title: "1" }, { title: "2" }]))) as any[];
      const moves = [
        () => em.save(Target, { id: first.id, ...related("b") } as any),
        () => em.saveMany(Target, [first, second].map((row) => ({ id: row.id, ...related("b") })) as any),
      ];
      for (const move of moves) {
        await expect(as("a", move) as Promise<unknown>).rejects.toMatchObject({ code: OrmErrorCode.TENANT_MISMATCH });
      }
      expect((await stored(table)).map((row) => row.tenant_id)).toEqual(["a", "a"]);

      await as("a", () => em.save(Target, { id: first.id, title: "3", ...related("a") } as any));
      expect((await stored(table))[0]).toMatchObject({ title: "3", tenant_id: "a" });
    });

    it("moves a row deliberately outside the tenant scope", async () => {
      const row: any = await as("a", () => em.save(Target, { title: "x" } as any));
      await as("public", () => em.save(Target, { id: row.id, ...related("b") } as any));
      expect((await stored(table))[0].tenant_id).toBe("b");
    });
  });

  it.each<[string, any, string]>([
    ["@TenantColumn", Doc, "trk_docs"],
    ["a plain @Column", PlainDoc, "trk_plain_docs"],
  ])("fills in and checks a tenant column declared with %s", async (_name, Target, table) => {
    await as("a", () => em.save(Target, { title: "1" } as any));
    await as("a", () => em.insertMany(Target, [{ title: "2" } as any]));
    const wrong = { title: "3", tenantId: "b" } as any;
    for (const write of [() => em.save(Target, wrong), () => em.insertMany(Target, [wrong]), () => em.save(Target, { id: 1, ...wrong })]) {
      await expect(as("a", write) as Promise<unknown>).rejects.toMatchObject({ code: OrmErrorCode.TENANT_MISMATCH });
    }
    expect((await stored(table)).map((row) => row.tenant_id)).toEqual(["a", "a"]);
  });

  it("stores a number given for a text tenant column as the tenant's text", async () => {
    await em.insertMany(Tenant, [{ id: "1", name: "One" }]);
    await as("1", () => em.insertMany(Doc, [{ title: "many", tenantId: 1 } as any]));
    await as("1", () => em.save(PlainDoc, { title: "one", tenantId: 1 } as any));
    expect([...(await stored("trk_docs")), ...(await stored("trk_plain_docs"))].map((row) => row.tenant_id)).toEqual(["1", "1"]);
  });

  it("saves a stored row whose relation property carries the tenant column itself", async () => {
    await as("a", () => em.insertMany(SelfDoc, [{ title: "x" } as any]));
    await as("a", () => em.save(SelfDoc, { id: 1, title: "y", tenant: { id: "a" } } as any));
    await expect(as("a", () => em.save(SelfDoc, { id: 1, tenant: { id: "b" } } as any)) as Promise<unknown>).rejects.toMatchObject({
      code: OrmErrorCode.TENANT_MISMATCH,
    });
    const update = (tenant: string) =>
      as("a", () => em.updateMany(SelfDoc, { title: "z", tenant: { id: tenant } } as any, { where: { id: 1 } } as any)) as Promise<any>;
    await expect(update("b")).rejects.toMatchObject({ code: OrmErrorCode.TENANT_MISMATCH });
    expect(await update("a")).toMatchObject({ affected: 1 });
    expect(await stored("trk_self_docs")).toMatchObject([{ title: "z", tenant_id: "a" }]);
  });

  it("refuses a value that is no tenant on an update", async () => {
    await as("a", () => em.save(Doc, { title: "x" } as any));
    for (const tenantId of [["b"], {}]) {
      await expect(as("a", () => em.save(Doc, { id: 1, title: "y", tenantId } as any)) as Promise<unknown>).rejects.toMatchObject({
        code: OrmErrorCode.TENANT_MISMATCH,
      });
    }
    expect(await stored("trk_docs")).toMatchObject([{ title: "x", tenant_id: "a" }]);
  });

  it("a write buffer clears a relation on the tenant column as save() does", async () => {
    await as("a", () => em.save(LooseDoc, { title: "x", tenant: { id: "a" } } as any));
    const clear = (work: () => Promise<void>) => as("a", () => MetadataContext.runUnscoped(work)) as Promise<void>;
    const flushCleared = async () => {
      const buffer = (em as any).buffer();
      const doc = await buffer.findOne(LooseDoc, { where: { title: "x" }, relations: ["tenant"] });
      doc.tenant = null;
      await buffer.flush();
    };
    await (as("a", flushCleared) as Promise<void>);
    expect(await stored("trk_loose_docs")).toMatchObject([{ tenant_id: "a" }]);
    await clear(flushCleared);
    expect(await stored("trk_loose_docs")).toMatchObject([{ tenant_id: null }]);
  });

  it("updateMany() refuses another tenant under the property of the relation's key", async () => {
    await as("a", () => em.save(BareDoc, { title: "x" } as any));
    const update = (tenantId: string) =>
      as("a", () => em.updateMany(BareDoc, { title: "y", tenantId } as any, { where: { title: "x" } } as any)) as Promise<any>;
    await expect(update("b")).rejects.toMatchObject({ code: OrmErrorCode.TENANT_MISMATCH });
    expect(await update("a")).toMatchObject({ affected: 1 });
    expect(await stored("trk_bare_docs")).toMatchObject([{ title: "y", tenant_id: "a" }]);
  });

  it.each<[string, any, string]>([
    ["@TenantColumn", Note, "trk_notes"],
    ["a plain @Column", PlainNote, "trk_plain_notes"],
  ])("a write buffer leaves a row with an empty relation alone, %s", async (_name, Target, table) => {
    await as("a", () => em.save(Target, { title: "x" } as any));
    await as("a", async () => {
      const buffer = (em as any).buffer();
      const managed = await buffer.findOne(Target, { where: { title: "x" }, relations: ["user"] });
      expect(managed.user).toBeNull();
      expect(buffer.dirty()).toEqual([]);
      const updates = jest.fn();
      em.on("afterUpdate", updates);
      await buffer.flush();
      await buffer.flush();
      expect(updates).not.toHaveBeenCalled();
      expect(managed.tenantId).toBe("a");
    });
    expect(await stored(table)).toMatchObject([{ tenant_id: "a", user_id: null }]);
  });

  it("clearing a relation outside the tenant scope keeps the tenant", async () => {
    const note: any = await as("a", () => em.save(Note, { title: "x", user: { tenant_id: "a", id: 5 } } as any));
    await as("public", () => em.save(Note, { id: note.id, user: null } as any));
    expect(await stored("trk_notes")).toMatchObject([{ tenant_id: "a", user_id: null }]);
  });

  it("clearing a relation keeps the tenant and clears the rest of its key", async () => {
    const user = { tenant_id: "a", id: 5 };
    const note: any = await as("a", () => em.save(Note, { title: "x", user } as any));
    await as("a", () => em.save(Note, { id: note.id, user: null } as any));
    await as("a", () => em.save(Note, { title: "new", user: null } as any));
    await as("a", () => em.insertMany(Note, [{ title: "many", user: null } as any]));
    await as("a", () => em.upsert(Note, { id: 90, title: "upsert", user: null } as any));

    const buffered: any = await as("a", () => em.save(Note, { title: "buffered", user } as any));
    await as("a", async () => {
      const buffer = (em as any).buffer();
      const managed = await buffer.findOne(Note, { where: { id: buffered.id }, relations: ["user"] });
      expect(managed.user.name).toBe("a5");
      managed.user = null;
      await buffer.flush();
    });

    const rows = await stored("trk_notes");
    expect(rows).toHaveLength(5);
    for (const row of rows) expect(row).toMatchObject({ tenant_id: "a", user_id: null });
  });
});

describe("[Integration] SQLite: an integer tenant column", () => {
  @NonTenantEntity()
  @Entity({ name: "tri_orgs" })
  class Org {
    @PrimaryColumn({ type: "int" }) id!: number;
  }

  @Entity({ name: "tri_tagged" })
  class Tagged {
    @PrimaryGeneratedColumn() id!: number;
    @Column({ type: "varchar", length: 40 }) title!: string;
    @TenantColumn({ type: "int" } as any) tenant_id!: number;
  }

  @Entity({ name: "tri_plain" })
  class Plain {
    @PrimaryGeneratedColumn() id!: number;
    @Column({ type: "varchar", length: 40 }) title!: string;
    @Column({ type: "int", name: "tenant_id" }) orgId!: number;
    @ManyToOne(() => Org, () => undefined as any)
    @RelationColumn({ name: "tenant_id" })
    org?: Org | null;
  }

  it("takes a number for the tenant the context names", async () => {
    const em: any = new EntityManager();
    await em.register({
      type: "sqlite",
      database: ":memory:",
      synchronize: true,
      entities: [Org, Tagged, Plain],
      tenantStrategy: "tenant_column",
      tenantColumnType: "int",
      logging: false,
    });
    await em.insertMany(Org, [{ id: 1 }, { id: 2 }]);
    await MetadataContext.run("1", async () => {
      const tagged = await em.save(Tagged, { title: "x" });
      expect((await em.save(Tagged, { ...tagged, title: "y" })).tenant_id).toBe(1);
      const plain = await em.save(Plain, { title: "x", orgId: 1 });
      expect(plain.orgId).toBe(1);
      expect((await em.save(Plain, { ...plain, title: "y", org: { id: 1 } })).title).toBe("y");
      await expect(em.save(Plain, { title: "z", orgId: 2 })).rejects.toMatchObject({ code: OrmErrorCode.TENANT_MISMATCH });
      await expect(em.save(Plain, { title: "z", org: { id: 2 } })).rejects.toMatchObject({ code: OrmErrorCode.TENANT_MISMATCH });
    });
    await em.propagateShutdown({ closeConnections: true });
  });
});
