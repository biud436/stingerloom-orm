/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * SQLite In-Memory: the write buffer's @ManyToMany join-table rows under
 * `tenantStrategy: "tenant_column"`.
 *
 * The buffer inserted and deleted join-table rows with statements it built
 * itself and sent through `em.query()`:
 *
 *   - nothing checked that both rows belong to the active tenant, so a flush
 *     linked a parent to another tenant's row, where `attachRelation()`
 *     refuses. The active tenant is that of the parent, whichever one
 *     `flush()` is called in;
 *   - the ORM told the user that their `em.query()` call bypassed tenant
 *     scoping, at a call site inside the ORM. The read of a lazy collection
 *     raised the same warning.
 */
import "reflect-metadata";
import { Entity } from "../../../src/decorators/Entity";
import { Column } from "../../../src/decorators/Column";
import { PrimaryGeneratedColumn } from "../../../src/decorators/PrimaryGeneratedColumn";
import { ManyToMany } from "../../../src/decorators/ManyToMany";
import { EntityManager } from "../../../src/core/EntityManager";
import { MetadataContext } from "../../../src/metadata/MetadataContext";
import { EntityNotFoundError } from "../../../src/errors/EntityNotFoundError";
import { bufferPlugin } from "../../../src/core/plugin/buffer/bufferPlugin";
import type { WriteBuffer } from "../../../src/core/plugin/buffer/WriteBuffer";

@Entity({ name: "tbp_tag" })
class TbpTag {
  @PrimaryGeneratedColumn() id!: number;
  @Column() label!: string;
}

@Entity({ name: "tbp_post" })
class TbpPost {
  @PrimaryGeneratedColumn() id!: number;
  @Column() title!: string;
  @ManyToMany(() => TbpTag, {
    joinTable: { name: "tbp_post_tags", joinColumn: "post_id", inverseJoinColumn: "tag_id" },
  })
  tags!: TbpTag[];
}

describe("[Integration] SQLite: tenant_column buffer @ManyToMany", () => {
  let em: EntityManager;
  let warn: jest.SpyInstance;

  function rawQueryWarnings(): string[] {
    return warn.mock.calls
      .map((call) => String(call[0]))
      .filter((message) => message.includes("em.query() called under tenant"));
  }

  async function pivotRows(): Promise<any[]> {
    const raw: any = await em
      .getDriver()!
      .executeRaw('SELECT post_id, tag_id FROM "tbp_post_tags" ORDER BY tag_id');
    return Array.isArray(raw) ? raw : (raw.results ?? raw.rows ?? []);
  }

  beforeEach(async () => {
    MetadataContext.reset();
    em = new EntityManager();
    await em.register(
      {
        type: "sqlite",
        database: ":memory:",
        entities: [TbpTag, TbpPost],
        synchronize: true,
        tenantStrategy: "tenant_column",
        logging: false,
        plugins: [bufferPlugin()],
      },
      `tbp_${Math.random().toString(36).slice(2, 10)}`,
    );
    warn = jest.spyOn((em as any).logger, "warn").mockImplementation(() => undefined);
  });

  afterEach(async () => {
    warn.mockRestore();
    await em.propagateShutdown();
  });

  it("links and unlinks a collection without the raw-query warning", async () => {
    await MetadataContext.run("acme", async () => {
      const red = await em.save(TbpTag, { label: "red" } as any);
      const blue = await em.save(TbpTag, { label: "blue" } as any);
      const buf: WriteBuffer = (em as any).buffer();

      const post = new TbpPost();
      post.title = "hello";
      post.tags = [red, blue];
      buf.persist(post);
      await buf.flush();
      expect(await pivotRows()).toHaveLength(2);

      post.tags = [blue];
      await buf.flush();
      expect(await pivotRows()).toEqual([{ post_id: post.id, tag_id: blue.id }]);
    });

    expect(rawQueryWarnings()).toEqual([]);
  });

  it("loads a lazy collection without the raw-query warning", async () => {
    await MetadataContext.run("acme", async () => {
      const red = await em.save(TbpTag, { label: "red" } as any);
      const buf: WriteBuffer = (em as any).buffer();
      const post = new TbpPost();
      post.title = "hello";
      post.tags = [red];
      buf.persist(post);
      await buf.flush();
      buf.clear();

      const loaded = await buf.findOne(TbpPost, { where: { id: post.id } } as any);
      const tags = await (loaded as any).tags;

      expect(tags.map((t: TbpTag) => t.label)).toEqual(["red"]);
    });

    expect(rawQueryWarnings()).toEqual([]);
  });

  it("still warns about the user's own em.query()", async () => {
    await MetadataContext.run("acme", () => em.query('SELECT * FROM "tbp_tag"'));

    expect(rawQueryWarnings()).toHaveLength(1);
  });

  it("refuses to link a new parent to another tenant's row and saves nothing", async () => {
    const theirs = await MetadataContext.run("globex", () =>
      em.save(TbpTag, { label: "theirs" } as any),
    );

    const error = await MetadataContext.run("acme", async () => {
      const buf: WriteBuffer = (em as any).buffer();
      const post = new TbpPost();
      post.title = "mine";
      post.tags = [{ id: theirs.id } as TbpTag];
      buf.persist(post);
      return buf.flush().catch((e: unknown) => e);
    });

    expect(error).toBeInstanceOf(EntityNotFoundError);
    expect((error as Error).message).toContain('"TbpPost.tags" was not linked');
    // The application called flush(), not attachRelation().
    expect((error as Error).message).toContain("flush() found no row");
    expect(await pivotRows()).toEqual([]);
    expect(await MetadataContext.runUnscoped(() => em.find(TbpPost, {}))).toEqual([]);
  });

  it("refuses to link a tracked parent to another tenant's row", async () => {
    const theirs = await MetadataContext.run("globex", () =>
      em.save(TbpTag, { label: "theirs" } as any),
    );

    await MetadataContext.run("acme", async () => {
      const red = await em.save(TbpTag, { label: "red" } as any);
      const buf: WriteBuffer = (em as any).buffer();
      const post = new TbpPost();
      post.title = "mine";
      post.tags = [red];
      buf.persist(post);
      await buf.flush();

      post.tags = [red, { id: theirs.id } as TbpTag];
      const error = await buf.flush().catch((e: unknown) => e);
      expect(error).toBeInstanceOf(EntityNotFoundError);
      expect((error as Error).message).toContain("flush() found no row");

      expect(await pivotRows()).toEqual([{ post_id: post.id, tag_id: red.id }]);
    });
  });

  it("unlinks the rows of a parent in the parent's own tenant", async () => {
    const buf: WriteBuffer = (em as any).buffer();
    const post = await MetadataContext.run("globex", async () => {
      const theirs = await em.save(TbpTag, { label: "theirs" } as any);
      const created = new TbpPost();
      created.title = "theirs";
      created.tags = [theirs];
      buf.persist(created);
      await buf.flush();
      return created;
    });
    expect(await pivotRows()).toHaveLength(1);

    const result = await MetadataContext.run("acme", async () => {
      post.tags = [];
      return buf.flush();
    });

    expect(result.deletes).toBe(1);
    expect(await pivotRows()).toEqual([]);
  });
});
