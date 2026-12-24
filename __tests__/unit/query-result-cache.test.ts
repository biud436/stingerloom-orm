/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * QueryResultCache unit tests
 *
 * Verifies the in-memory store (LRU/TTL/tag invalidation) and the cache manager
 * (policy normalization, SELECT guard, hit/miss, snapshot isolation, fail-open on
 * store failure, write-closure tags) without a database.
 */
import "reflect-metadata";
import {
  InMemoryQueryCacheStore,
  QueryResultCache,
} from "../../src/core/cache/QueryResultCache";
import { transactionStorage } from "../../src/decorators/Transactional";
import { parseRelationsOption } from "../../src/core/RelationTree";

describe("InMemoryQueryCacheStore", () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it("expires entries after their TTL", () => {
    jest.useFakeTimers({ now: 1_000_000 });
    const store = new InMemoryQueryCacheStore(10);
    store.set("k", { rows: 1 }, 100, ["t:a"]);
    expect(store.get("k")).toEqual({ rows: 1 });

    jest.advanceTimersByTime(101);
    expect(store.get("k")).toBeUndefined();
    expect(store.size()).toBe(0);
  });

  it("evicts the least recently used entry at capacity", () => {
    const store = new InMemoryQueryCacheStore(2);
    store.set("a", "A", 60_000, []);
    store.set("b", "B", 60_000, []);
    // Touch "a" so "b" becomes the LRU.
    expect(store.get("a")).toBe("A");
    store.set("c", "C", 60_000, []);

    expect(store.get("b")).toBeUndefined();
    expect(store.get("a")).toBe("A");
    expect(store.get("c")).toBe("C");
  });

  it("invalidates every entry sharing a tag and leaves others", () => {
    const store = new InMemoryQueryCacheStore(10);
    store.set("u1", 1, 60_000, ["t:users"]);
    store.set("u2", 2, 60_000, ["t:users", "t:posts"]);
    store.set("p1", 3, 60_000, ["t:posts"]);
    store.set("x", 4, 60_000, ["t:other"]);

    store.invalidateTags(["t:users"]);
    expect(store.get("u1")).toBeUndefined();
    expect(store.get("u2")).toBeUndefined();
    expect(store.get("p1")).toBe(3);
    expect(store.get("x")).toBe(4);

    store.invalidateTags(["t:posts"]);
    expect(store.get("p1")).toBeUndefined();
    expect(store.size()).toBe(1);
  });

  it("clear() drops everything including the tag index", () => {
    const store = new InMemoryQueryCacheStore(10);
    store.set("a", 1, 60_000, ["t:users"]);
    store.clear();
    expect(store.size()).toBe(0);
    // A stale tag index must not resurrect or throw.
    store.invalidateTags(["t:users"]);
    expect(store.size()).toBe(0);
  });
});

// ── Manager fixtures ───────────────────────────────────────

function makeResolver(overrides: Partial<Record<string, any>> = {}) {
  return {
    resolveEntityMetadata: (cls: any) => ({ name: cls.tableName ?? cls.name }),
    resolveManyToOneMetadata: () => [],
    resolveOneToManyMetadata: () => [],
    resolveOneToOneMetadata: () => [],
    resolveManyToManyMetadata: () => [],
    resolveManyToManyJoinTable: () => null,
    ...overrides,
  };
}

function makeCtx(resolver = makeResolver()) {
  const logger = { warn: jest.fn(), error: jest.fn(), info: jest.fn() };
  return {
    ctx: {
      getDbType: () => "sqlite",
      getConnectionName: () => "default",
      ambientSession: () => transactionStorage.getStore(),
      getSchema: () => undefined,
      getLogger: () => logger,
      getResolver: () => resolver,
      getInheritanceResolver: () => ({ getStrategy: () => undefined }),
    } as any,
    logger,
  };
}

class FakeUser {
  static tableName = "users";
}
class FakePost {
  static tableName = "posts";
}
class FakeTag {
  static tableName = "tags";
}

const SELECT_SQL = 'SELECT * FROM "users" WHERE "id" = ?';

describe("QueryResultCache", () => {
  it("normalizes the per-query option: true/number/object, zero TTL disables", () => {
    const { ctx } = makeCtx();
    const cache = new QueryResultCache(ctx, { ttl: 5_000 });

    expect(cache.policyForFind(FakeUser as any, { cache: true })?.ttl).toBe(5_000);
    expect(cache.policyForFind(FakeUser as any, { cache: 250 })?.ttl).toBe(250);
    expect(
      cache.policyForFind(FakeUser as any, { cache: { ttl: 42 } })?.ttl,
    ).toBe(42);
    expect(cache.policyForFind(FakeUser as any, { cache: 0 })).toBeUndefined();
    expect(
      cache.policyForFind(FakeUser as any, { cache: { ttl: 0 } }),
    ).toBeUndefined();
    expect(cache.policyForFind(FakeUser as any, {})).toBeUndefined();
  });

  it("refuses to build a policy inside an ambient transaction", () => {
    const { ctx } = makeCtx();
    const cache = new QueryResultCache(ctx);
    const inTx = transactionStorage.run({} as any, () =>
      cache.policyForFind(FakeUser as any, { cache: true }),
    );
    expect(inTx).toBeUndefined();
    expect(cache.policyForFind(FakeUser as any, { cache: true })).toBeDefined();
  });

  it("serves the second identical SELECT from the cache and isolates snapshots", async () => {
    const { ctx } = makeCtx();
    const cache = new QueryResultCache(ctx);
    const policy = cache.policyForFind(FakeUser as any, { cache: true })!;

    const exec = jest
      .fn()
      .mockImplementation(async () => ({ results: [{ id: 1, name: "kim" }] }));

    const first = await cache.runQuery(policy, SELECT_SQL, exec);
    // The caller may mutate its rows (boolean coercion etc.) — the stored
    // snapshot must not see it.
    first.results[0].name = "MUTATED";

    const second = await cache.runQuery(policy, SELECT_SQL, exec);
    expect(exec).toHaveBeenCalledTimes(1);
    expect(second.results[0].name).toBe("kim");
    // Each hit hands out its own clone.
    second.results[0].name = "ALSO MUTATED";
    const third = await cache.runQuery(policy, SELECT_SQL, exec);
    expect(third.results[0].name).toBe("kim");

    expect(cache.stats).toEqual({ hits: 2, misses: 1, entries: 1 });
  });

  it("passes non-SELECT statements straight through", async () => {
    const { ctx } = makeCtx();
    const cache = new QueryResultCache(ctx);
    const policy = cache.policyForFind(FakeUser as any, { cache: true })!;

    const exec = jest.fn().mockResolvedValue({ results: [] });
    await cache.runQuery(policy, "SET statement_timeout = 100", exec);
    await cache.runQuery(policy, "SET statement_timeout = 100", exec);
    expect(exec).toHaveBeenCalledTimes(2);
    expect(cache.stats.hits).toBe(0);
    expect(cache.stats.misses).toBe(0);
  });

  it("keys on bind values, not just SQL text", async () => {
    const { ctx } = makeCtx();
    const cache = new QueryResultCache(ctx);
    const policy = cache.policyForFind(FakeUser as any, { cache: true })!;

    const exec = jest.fn().mockResolvedValue({ results: [{ id: 1 }] });
    const asSql = (values: unknown[]) =>
      ({ sql: SELECT_SQL, values }) as any;

    await cache.runQuery(policy, asSql([1]), exec);
    await cache.runQuery(policy, asSql([2]), exec);
    expect(exec).toHaveBeenCalledTimes(2);
    await cache.runQuery(policy, asSql([1]), exec);
    expect(exec).toHaveBeenCalledTimes(2);
  });

  it("falls back to the database when the store throws, warning once", async () => {
    const { ctx, logger } = makeCtx();
    const store = {
      get: jest.fn(() => {
        throw new Error("redis down");
      }),
      set: jest.fn(() => {
        throw new Error("redis down");
      }),
      invalidateTags: jest.fn(),
      clear: jest.fn(),
    };
    const cache = new QueryResultCache(ctx, { store });
    const policy = cache.policyForFind(FakeUser as any, { cache: true })!;

    const exec = jest.fn().mockResolvedValue({ results: [{ id: 1 }] });
    await expect(cache.runQuery(policy, SELECT_SQL, exec)).resolves.toEqual({
      results: [{ id: 1 }],
    });
    await cache.runQuery(policy, SELECT_SQL, exec);
    expect(exec).toHaveBeenCalledTimes(2);
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it("skips caching results that cannot be snapshotted", async () => {
    const { ctx } = makeCtx();
    const cache = new QueryResultCache(ctx);
    const policy = cache.policyForFind(FakeUser as any, { cache: true })!;

    const exec = jest
      .fn()
      .mockImplementation(async () => ({ results: [{ fn: () => 1 }] }));
    await cache.runQuery(policy, SELECT_SQL, exec);
    await cache.runQuery(policy, SELECT_SQL, exec);
    expect(exec).toHaveBeenCalledTimes(2);
  });

  it("skips caching a row that holds an instance of a class", async () => {
    class Interval {
      constructor(readonly hours: number) {}
      text() {
        return `${this.hours}h`;
      }
    }
    const { ctx } = makeCtx();
    const cache = new QueryResultCache(ctx);
    const policy = cache.policyForFind(FakeUser as any, { cache: true })!;

    const exec = jest.fn().mockImplementation(async () => ({ results: [{ span: new Interval(2) }] }));
    await cache.runQuery(policy, SELECT_SQL, exec);
    const second = await cache.runQuery(policy, SELECT_SQL, exec);
    expect(second.results[0].span.text()).toBe("2h");
    expect(exec).toHaveBeenCalledTimes(2);
  });

  it("copies the values a driver parses into plain data", async () => {
    const { ctx } = makeCtx();
    const cache = new QueryResultCache(ctx);
    const policy = cache.policyForFind(FakeUser as any, { cache: true })!;
    const row = () => ({
      json: { list: [1, { at: null }], text: "a" },
      dates: [new Date(5), null],
      bytes: Buffer.from("ab"),
      floats: new Float32Array([1, 2]),
      bare: Object.assign(Object.create(null), { x: 1 }),
      big: 5n,
    });

    const exec = jest.fn().mockImplementation(async () => ({ results: [row()] }));
    const first = await cache.runQuery(policy, SELECT_SQL, exec);
    first.results[0].json.list[1].at = "changed";
    first.results[0].dates[0].setTime(0);
    first.results[0].bytes[0] = 0;
    const second = await cache.runQuery(policy, SELECT_SQL, exec);
    expect(exec).toHaveBeenCalledTimes(1);
    const { floats, ...rest } = second.results[0];
    const { floats: expectedFloats, ...expected } = row();
    expect(rest).toEqual({ ...expected, bare: { x: 1 } });
    // Compared by content: structuredClone builds it outside Jest's realm.
    expect(Array.from(floats)).toEqual(Array.from(expectedFloats));
  });

  it("copies a __proto__ key of a json value as a property", async () => {
    const { ctx } = makeCtx();
    const cache = new QueryResultCache(ctx);
    const policy = cache.policyForFind(FakeUser as any, { cache: true })!;
    const text = '{"__proto__":{"admin":true},"a":1}';

    const exec = jest.fn().mockImplementation(async () => ({ results: [{ doc: JSON.parse(text) }] }));
    await cache.runQuery(policy, SELECT_SQL, exec);
    const { doc } = (await cache.runQuery(policy, SELECT_SQL, exec)).results[0];
    expect(exec).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(doc)).toBe(text);
    expect(doc.admin).toBeUndefined();
  });

  it.each([
    ["a Date and its ISO string", new Date(0), new Date(0).toISOString()],
    ["Infinity and null", Infinity, null],
    ["NaN and Infinity", NaN, Infinity],
    ["a bigint and a string", 1n, "bi:1"],
    ["a bigint and an array", 1n, ["bigint", "1"]],
    ["an array of a Date and one of its ISO string", [new Date(0)], [new Date(0).toISOString()]],
  ])("keys %s apart", async (_name, a, b) => {
    const { ctx } = makeCtx();
    const cache = new QueryResultCache(ctx);
    const policy = cache.policyForFind(FakeUser as any, { cache: true })!;
    const exec = jest.fn().mockImplementation(async () => ({ results: [] }));
    const run = (value: unknown) =>
      cache.runQuery(policy, { sql: SELECT_SQL, values: [value] } as any, exec);
    await run(a);
    await run(b);
    expect(exec).toHaveBeenCalledTimes(2);
    await run(a);
    await run(b);
    expect(exec).toHaveBeenCalledTimes(2);
  });

  it("tags reads with the relation closure and invalidates by write closure", async () => {
    const resolver = makeResolver({
      resolveOneToManyMetadata: (cls: any) =>
        cls === FakeUser
          ? [{ propertyKey: "posts", getRelatedEntity: () => FakePost }]
          : [],
      resolveManyToManyMetadata: (cls: any) =>
        cls === FakePost
          ? [
              {
                propertyKey: "tags",
                getRelatedEntity: () => FakeTag,
                joinTable: {
                  name: "post_tags",
                  joinColumn: "postId",
                  inverseJoinColumn: "tagId",
                },
              },
            ]
          : [],
      resolveManyToManyJoinTable: (rel: any) => rel.joinTable ?? null,
    });
    const { ctx } = makeCtx(resolver);
    const cache = new QueryResultCache(ctx);

    // Read of users + posts relation → tagged with both tables.
    const policy = cache.policyForFind(FakeUser as any, {
      cache: true,
      relations: parseRelationsOption(["posts"]),
    })!;
    expect([...policy.tags].sort()).toEqual(["t:posts", "t:users"]);

    const exec = jest.fn().mockResolvedValue({ results: [{ id: 1 }] });
    await cache.runQuery(policy, SELECT_SQL, exec);

    // A write to FakePost reaches posts + its M2M join table + tags; the
    // cached users-with-posts entry must fall with it.
    await cache.invalidateEntity(FakePost as any);
    await cache.runQuery(policy, SELECT_SQL, exec);
    expect(exec).toHaveBeenCalledTimes(2);
  });

  it("tags the tables relation filters in where read, at any depth", async () => {
    const resolver = makeResolver({
      resolveOneToManyMetadata: (cls: any) =>
        cls === FakeUser
          ? [{ propertyKey: "posts", getRelatedEntity: () => FakePost }]
          : [],
      resolveManyToManyMetadata: (cls: any) =>
        cls === FakePost
          ? [
              {
                propertyKey: "tags",
                getRelatedEntity: () => FakeTag,
                joinTable: {
                  name: "post_tags",
                  joinColumn: "postId",
                  inverseJoinColumn: "tagId",
                },
              },
            ]
          : [],
      resolveManyToManyJoinTable: (rel: any) =>
        rel.joinTable
          ? {
              joinTableName: rel.joinTable.name,
              joinColumn: rel.joinTable.joinColumn,
              inverseJoinColumn: rel.joinTable.inverseJoinColumn,
            }
          : null,
    });
    const { ctx } = makeCtx(resolver);
    const cache = new QueryResultCache(ctx);

    // No relation loaded, but the where reads posts (and, nested, the
    // post_tags join table and tags) through correlated EXISTS.
    const policy = cache.policyForFind(FakeUser as any, {
      cache: true,
      where: {
        OR: [{ posts: { some: { tags: { none: { label: "spam" } } } } }, { name: "x" }],
      },
    })!;
    expect([...policy.tags].sort()).toEqual(["t:post_tags", "t:posts", "t:tags", "t:users"]);

    // A relation's own where under `relations` is walked the same way.
    const nested = cache.policyForFind(FakeUser as any, {
      cache: true,
      relations: parseRelationsOption({ posts: { where: { tags: { some: {} } } } }),
    })!;
    expect([...nested.tags].sort()).toEqual(["t:post_tags", "t:posts", "t:tags", "t:users"]);

    // A write to the filtered table drops the entry.
    const exec = jest.fn().mockResolvedValue({ results: [{ id: 1 }] });
    await cache.runQuery(policy, SELECT_SQL, exec);
    await cache.invalidateEntity(FakePost as any);
    await cache.runQuery(policy, SELECT_SQL, exec);
    expect(exec).toHaveBeenCalledTimes(2);
  });

  it("invalidate() accepts entity classes and string tags", async () => {
    const { ctx } = makeCtx();
    const cache = new QueryResultCache(ctx);
    const policy = cache.policyForFind(FakeUser as any, {
      cache: { tag: "dashboard" },
    })!;
    const exec = jest.fn().mockResolvedValue({ results: [{ id: 1 }] });

    await cache.runQuery(policy, SELECT_SQL, exec);
    await cache.invalidate("dashboard");
    await cache.runQuery(policy, SELECT_SQL, exec);
    expect(exec).toHaveBeenCalledTimes(2);

    await cache.invalidate(FakeUser as any);
    await cache.runQuery(policy, SELECT_SQL, exec);
    expect(exec).toHaveBeenCalledTimes(3);
  });

  it("namespaces keys by tenant so identical SQL never crosses tenants", async () => {
    const { ctx } = makeCtx();
    const cache = new QueryResultCache(ctx);
    const policy = cache.policyForFind(FakeUser as any, { cache: true })!;

    const { MetadataContext } = await import(
      "../../src/metadata/MetadataContext"
    );
    const execA = jest.fn().mockResolvedValue({ results: [{ tenant: "a" }] });
    const execB = jest.fn().mockResolvedValue({ results: [{ tenant: "b" }] });

    const a = await MetadataContext.run("tenant_a", () =>
      cache.runQuery(policy, SELECT_SQL, execA),
    );
    const b = await MetadataContext.run("tenant_b", () =>
      cache.runQuery(policy, SELECT_SQL, execB),
    );
    expect(a.results[0].tenant).toBe("a");
    expect(b.results[0].tenant).toBe("b");
    expect(execB).toHaveBeenCalledTimes(1);

    // Same tenant again → hit, still tenant-correct.
    const aAgain = await MetadataContext.run("tenant_a", () =>
      cache.runQuery(policy, SELECT_SQL, execA),
    );
    expect(aAgain.results[0].tenant).toBe("a");
    expect(execA).toHaveBeenCalledTimes(1);
  });

  it("wrapSession() intercepts query() and delegates everything else", async () => {
    const { ctx } = makeCtx();
    const cache = new QueryResultCache(ctx);
    const policy = cache.policyForFind(FakeUser as any, { cache: true })!;

    const inner = {
      query: jest.fn().mockResolvedValue({ results: [{ id: 7 }] }),
      close: jest.fn().mockResolvedValue(undefined),
    } as any;
    const wrapped = policy.wrapSession(inner);

    await wrapped.query(SELECT_SQL);
    await wrapped.query(SELECT_SQL);
    expect(inner.query).toHaveBeenCalledTimes(1);

    await wrapped.close();
    expect(inner.close).toHaveBeenCalledTimes(1);
  });
});

describe("QueryResultCache invalidation timing", () => {
  /** A session stand-in that records transaction-end callbacks for the test to fire. */
  function fakeTransaction(active = true) {
    const callbacks: Array<(committed: boolean) => void | Promise<void>> = [];
    const session = {
      isTransactionActive: active,
      onTransactionEnd: (cb: (committed: boolean) => void | Promise<void>) => {
        callbacks.push(cb);
      },
    } as any;
    const end = async (committed: boolean) => {
      for (const cb of callbacks.splice(0).reverse()) await cb(committed);
    };
    return { session, callbacks, end };
  }

  function spiedStore() {
    const store = new InMemoryQueryCacheStore(10);
    return {
      store,
      invalidateTags: jest.spyOn(store, "invalidateTags"),
      clear: jest.spyOn(store, "clear"),
    };
  }

  it.each([
    ["commit", true],
    ["rollback", false],
  ])("holds a write inside a transaction until it ends, and drops it on %s", async (_label, committed) => {
    const { ctx } = makeCtx();
    const { store, invalidateTags } = spiedStore();
    const cache = new QueryResultCache(ctx, { store });
    const tx = fakeTransaction();

    await cache.invalidateEntity(FakeUser as any, tx.session);
    expect(invalidateTags).not.toHaveBeenCalled();

    await tx.end(committed);
    expect(invalidateTags).toHaveBeenCalledWith(["t:users"]);
  });

  it("drops every write of one transaction in a single store call", async () => {
    const { ctx } = makeCtx();
    const { store, invalidateTags } = spiedStore();
    const cache = new QueryResultCache(ctx, { store });
    const tx = fakeTransaction();

    await cache.invalidateEntity(FakeUser as any, tx.session);
    await cache.invalidateEntity(FakePost as any, tx.session);
    await cache.invalidateEntity(FakeUser as any, tx.session);
    expect(tx.callbacks).toHaveLength(1);

    await tx.end(true);
    expect(invalidateTags).toHaveBeenCalledTimes(1);
    expect([...invalidateTags.mock.calls[0][0]].sort()).toEqual(["t:posts", "t:users"]);
  });

  it("drops at once outside a transaction and for a session whose transaction is over", async () => {
    const { ctx } = makeCtx();
    const { store, invalidateTags } = spiedStore();
    const cache = new QueryResultCache(ctx, { store });

    await cache.invalidateEntity(FakeUser as any);
    expect(invalidateTags).toHaveBeenCalledTimes(1);

    const ended = fakeTransaction(false);
    await cache.invalidateEntity(FakeUser as any, ended.session);
    expect(invalidateTags).toHaveBeenCalledTimes(2);
    expect(ended.callbacks).toHaveLength(0);
  });

  it("runs manual invalidate() now and again when the ambient transaction ends", async () => {
    const { ctx } = makeCtx();
    const { store, invalidateTags } = spiedStore();
    const cache = new QueryResultCache(ctx, { store });
    const tx = fakeTransaction();

    await transactionStorage.run(tx.session, () => cache.invalidate("dashboard"));
    expect(invalidateTags).toHaveBeenCalledTimes(1);

    await tx.end(true);
    expect(invalidateTags).toHaveBeenCalledTimes(2);
    expect([...invalidateTags.mock.calls[1][0]].sort()).toEqual(["t:dashboard", "u:dashboard"]);
  });

  it("runs clear() now and again when the ambient transaction ends", async () => {
    const { ctx } = makeCtx();
    const { store, clear, invalidateTags } = spiedStore();
    const cache = new QueryResultCache(ctx, { store });
    const tx = fakeTransaction();

    await transactionStorage.run(tx.session, async () => {
      await cache.invalidateEntity(FakeUser as any, tx.session);
      await cache.clear();
    });
    expect(clear).toHaveBeenCalledTimes(1);

    await tx.end(false);
    expect(clear).toHaveBeenCalledTimes(2);
    expect(invalidateTags).not.toHaveBeenCalled();
  });

  it("does not store a row set whose tables were invalidated while it was read", async () => {
    const { ctx } = makeCtx();
    const cache = new QueryResultCache(ctx);
    const policy = cache.policyForFind(FakeUser as any, { cache: 60_000 })!;

    const rows = await cache.runQuery(policy, SELECT_SQL, async () => {
      await cache.invalidateEntity(FakeUser as any);
      return { results: [{ id: 1 }] };
    });
    expect(rows.results).toEqual([{ id: 1 }]);
    expect(cache.stats.entries).toBe(0);

    await cache.runQuery(policy, SELECT_SQL, async () => {
      await cache.invalidateEntity(FakeTag as any);
      return { results: [{ id: 1 }] };
    });
    expect(cache.stats.entries).toBe(1);
  });

  it("does not store a row set read while the whole cache was cleared", async () => {
    const { ctx } = makeCtx();
    const cache = new QueryResultCache(ctx);
    const policy = cache.policyForFind(FakeUser as any, { cache: 60_000 })!;

    await cache.runQuery(policy, SELECT_SQL, async () => {
      await cache.clear();
      return { results: [{ id: 1 }] };
    });
    expect(cache.stats.entries).toBe(0);
  });
});
