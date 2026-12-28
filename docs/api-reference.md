# API Reference

A quick-reference for method signatures and types. For usage and examples, see the topic-specific documentation.

- [Entity Definition](./entities.md) | [Relations](./relations.md) | [EntityManager](./entity-manager.md)
- [Query Builder](./query-builder.md) | [Transactions](./transactions.md) | [Migrations](./migrations.md)
- [Advanced Features](./advanced.md) | [Multi-Tenancy](./multi-tenancy.md) | [Configuration](./configuration.md)

## EntityManager

```typescript
import { EntityManager } from "@stingerloom/orm";
const em = new EntityManager();
```

### Connection

| Method | Signature | Description |
|--------|-----------|-------------|
| `register` | `(options: DatabaseClientOptions, connectionName?: string): Promise<void>` | Connect to DB + register entities |
| `getConnectionName` | `(): string` | Connection name (default: `"default"`) |
| `getDriver` | `(): ISqlDriver \| undefined` | SQL driver |
| `propagateShutdown` | `(options?: { gracefulTimeoutMs?: number; closeConnections?: boolean }): Promise<boolean>` | Clean up internal resources; `false` when queries were still running at the timeout. [Usage ->](./entity-manager-advanced.md#shutdown-propagateshutdown) |

### CRUD

| Method | Signature | Description |
|--------|-----------|-------------|
| `find` | `<T>(entity, option?): Promise<T[]>` | List query; a `select`, or a `select` in a `relations` entry, narrows the result to `FindResult` |
| `findBy` | `<T>(entity, where): Promise<T[]>` | Filter-first list query (sugar over `find({ where })`) |
| `findOne` | `<T>(entity, option): Promise<T \| null>` | Single record query |
| `findOneBy` | `<T>(entity, where): Promise<T \| null>` | Filter-first single query (sugar over `findOne({ where })`) |
| `findOneOrFail` | `<T>(entity, option): Promise<T>` | Single record query (throws `EntityNotFoundError`) |
| `findOneByOrFail` | `<T>(entity, where): Promise<T>` | Filter-first single query (throws `EntityNotFoundError`); mirrors `findOneBy` + `findOneOrFail` |
| `exists` | `<T>(entity, where?, withDeleted?, onlyDeleted?): Promise<boolean>` | Check if any matching record exists |
| `findByPK` | `<T>(entity, id: unknown): Promise<T \| null>` | Find by primary key value |
| `findByPKs` | `<T>(entity, ids: unknown[]): Promise<T[]>` | Find by multiple primary key values |
| `findByPKsMap` | `<T>(entity, ids: unknown[]): Promise<Map<string \| number \| bigint, T>>` | Batch load returning a `Map` keyed by PK for O(1) lookup; composite PKs use `"col1=v1,col2=v2"` string keys |
| `pluck` | `<T, K extends keyof T & string>(entity, column: K, where?): Promise<T[K][]>` | Flat array of one column's values for matching rows; reuses `find()` so tenant scope / soft-delete / naming strategy apply |
| `findAndCount` | `<T>(entity, option?): Promise<[T[], number]>` | List + total count |
| `findWithCursor` | `<T>(entity, option?): Promise<CursorPaginationResult<T>>` | Cursor pagination |
| `save` | `<T>(entity, item): Promise<InstanceType<ClazzType<T>>>` | INSERT or UPDATE |
| `delete` | `<T>(entity, criteria): Promise<DeleteResult>` | Permanent delete |
| `softDelete` | `<T>(entity, criteria): Promise<DeleteResult>` | Soft Delete |
| `restore` | `<T>(entity, criteria): Promise<DeleteResult>` | Restore Soft Delete |
| `upsert` | `<T>(entity, data, conflictColumns?): Promise<{ affected: number }>` | INSERT ... ON CONFLICT; MySQL returns 1 (insert) or 2 (update) |
| `batchUpsert` | `<T>(entity, items[], conflictColumns?): Promise<{ affected: number }>` | Multi-row upsert; same MySQL caveat applies |
| `update` | `<T>(entity, where, data): Promise<{ affected: number }>` | Filter-first UPDATE (sugar over `updateMany`, mirrors `delete`) |
| `updateMany` | `<T>(entity, data: UpdateData<T>, options): Promise<{ affected: number }>` | Bulk UPDATE (supports SQL expressions) |
| `increment` | `<T>(entity, where, column: keyof T & string, by?: number): Promise<{ affected: number }>` | Atomically add `by` (default `1`) to a numeric column via `SET col = col + ?`; inherits `update()` safeguards |
| `decrement` | `<T>(entity, where, column: keyof T & string, by?: number): Promise<{ affected: number }>` | Atomically subtract `by` (default `1`) from a numeric column; counterpart of `increment` |

### Construction (no persistence)

These helpers build or prepare entity instances without a hidden unit of work — hand the result to `save()` to persist.

| Method | Signature | Description |
|--------|-----------|-------------|
| `create` | `<T>(entity, data?): InstanceType<ClazzType<T>>` | Build a hydrated instance from a plain object without persisting; real class instance (methods / getters / transformers apply). Pass an array to build many |
| `merge` | `<T>(target, ...sources): T` | Merge partial patches into an existing instance and return it; nested objects merge recursively, arrays / `Date` / `Buffer` replace, `undefined` is skipped. In-memory only |
| `preload` | `<T>(entity, partial): Promise<InstanceType<ClazzType<T>> \| undefined>` | Load the row by the PK(s) in `partial`, merge the rest onto it, and return it — ready for a read-modify-write `save()`. `undefined` when no complete PK or no matching row (mirrors TypeORM) |

### Batch

| Method | Signature | Description |
|--------|-----------|-------------|
| `insertMany` | `<T>(entity, items[]): Promise<{ affected: number }>` | Multi-row INSERT |
| `insertManyAndReturn` | `<T>(entity, items[]): Promise<InstanceType<ClazzType<T>>[]>` | Multi-row `INSERT … RETURNING *` — returns hydrated instances in input order; PostgreSQL, SQLite 3.35+ and MariaDB 10.5+ only; throws `OrmError (UNSUPPORTED_DATABASE)` on MySQL |
| `insertIgnore` | `<T>(entity, data, conflictColumns?): Promise<{ affected: number }>` | Idempotent single-row INSERT (1 if inserted, 0 if a matching row existed) — `INSERT IGNORE` (MySQL) / `INSERT … ON CONFLICT DO NOTHING` (PostgreSQL / SQLite) |
| `saveMany` | `<T>(entity, items[]): Promise<InstanceType<ClazzType<T>>[]>` | Multi-row INSERT/UPDATE |
| `deleteMany` | `<T>(entity, ids[]): Promise<DeleteResult>` | Multi-row delete by primary key; one object per row for a composite key |

### Relation Batch Writes

Dialect-portable `@ManyToMany` join-table writes covering both owning and `mappedBy` sides. Both take primary key values, not entity instances. Mirrored on `BaseRepository.relation(ownerId, propertyKey)` as `.add(relatedId)` / `.remove(relatedId)`.

| Method | Signature | Description |
|--------|-----------|-------------|
| `attachRelation` | `<T>(entity, ownerId: unknown, propertyKey: keyof T & string, relatedId: unknown, options?: { ignoreExisting?: boolean }): Promise<{ affected: number }>` | Insert the (owner, related) row into the join table. With `ignoreExisting` (default `true`) an existing pair is a 0-row no-op instead of a duplicate-key error |
| `detachRelation` | `<T>(entity, ownerId: unknown, propertyKey: keyof T & string, relatedId: unknown): Promise<{ affected: number }>` | Remove the (owner, related) row; 0 when the pair was absent |

### Aggregation

| Method | Signature | Description |
|--------|-----------|-------------|
| `count` | `<T>(entity, where?, withDeleted?, onlyDeleted?): Promise<number>` | Count |
| `sum` | `<T>(entity, field, where?, withDeleted?, onlyDeleted?): Promise<number>` | Sum |
| `avg` | `<T>(entity, field, where?, withDeleted?, onlyDeleted?): Promise<number>` | Average |
| `min` | `<T>(entity, field, where?, withDeleted?, onlyDeleted?): Promise<number>` | Minimum |
| `max` | `<T>(entity, field, where?, withDeleted?, onlyDeleted?): Promise<number>` | Maximum |

### Streaming

| Method | Signature | Description |
|--------|-----------|-------------|
| `stream` | `<T>(entity, option?, batchSize?): AsyncGenerator<T>` | Async generator (one entity at a time) |
| `streamBatch` | `<T>(entity, option?, batchSize?): AsyncGenerator<T[]>` | Async generator (yields arrays of entities) |

```typescript
// One at a time
for await (const user of em.stream(User, { where: { isActive: true } }, 1000)) {
  await process(user);
}

// In batches
for await (const batch of em.streamBatch(User, {}, 500)) {
  await bulkInsert(batch); // batch is User[]
}
```

### Transaction

| Method | Signature | Description |
|--------|-----------|-------------|
| `transaction` | `<T>(callback: (em: EntityManager) => Promise<T>, options?: TransactionOptions): Promise<T>` | Execute callback in a transaction (with optional deadlock retry) |

### Raw Query / Analysis

| Method | Signature | Description |
|--------|-----------|-------------|
| `query` | `<T>(sql: string \| Sql, params?: unknown[]): Promise<T[]>` | Execute arbitrary SQL |
| `query` | `<Row>(shape: RowShape<Row>): RowQuery<Row>`<br>`<Row>(shape: RowShape<Row>, sql: string \| Sql, params?: unknown[]): Promise<Row[]>` | Typed raw rows read through a [`defineRow()` shape](./row-shapes.md) (tagged template runner, or `(shape, sql, params?)`) |
| `explain` | `<T>(entity, option?): Promise<ExplainResult>` | EXPLAIN analysis |

### Query Builder

| Method | Signature | Description |
|--------|-----------|-------------|
| `createQueryBuilder` | `(): BaseRawQueryBuilder` | Create a RawQueryBuilder (free-form SQL) |
| `createQueryBuilder` | `<T>(entity, alias): SelectQueryBuilder<T>` | Create a type-safe SelectQueryBuilder |
| `ref` | `<T>(entity: Class<T>, alias?: string): SqlRef<T>` | Typed `sql`-tag proxy for an entity (`${ref}` -> `"table" AS alias`, `${ref.col}` -> alias-qualified column). [Usage ->](./raw-sql.md#typed-references) |
| `aliasRef` | `(alias: string): AliasRef` | Alias-only sibling of `ref()` for CTE / derived-table column refs. `${ref}` -> bare alias, `${ref.col}` -> `alias."col"` with `camelToSnakeCase`. |
| `createUpdateBuilder` | `<T>(entity, alias?): UpdateQueryBuilder<T>` | Fluent `UPDATE … SET … WHERE … ORDER BY … LIMIT` over the `qAlias` predicate DSL. [Usage ->](./query-builder.md#updatequerybuilder-—-type-safe-update-order-by-limit) |
| `createInsertBuilder` | `<T>(entity, alias?): InsertQueryBuilder<T>` | Fluent `INSERT … ON CONFLICT` whose conflict action can read the stored row (`qExcluded`, `greatest`). [Usage ->](./entity-manager-writes.md#expression-based-upsert-createinsertbuilder) |

### Plugin System

| Method | Signature | Description |
|--------|-----------|-------------|
| `extend` | `<TApi>(plugin: StingerloomPlugin<TApi>): this & TApi` | Install a plugin |
| `hasPlugin` | `(name: string): boolean` | Check if installed |
| `registerColumnType` | `(name: string, definition: CustomColumnTypeDefinition): void` | Register a custom column type process-wide ([ColumnTypeRegistry](#columntyperegistry)) |
| `getPluginApi` | `<T>(name: string): T \| undefined` | Get plugin API by name |

### Events

| Method | Signature | Description |
|--------|-----------|-------------|
| `on` | `(event: EntityEventType, listener): void` | Register listener |
| `off` | `(event: EntityEventType, listener): void` | Remove listener |
| `removeAllListeners` | `(): void` | Remove all listeners |
| `addSubscriber` | `(subscriber: EntitySubscriber<any>): void` | Register subscriber |
| `removeSubscriber` | `(subscriber: EntitySubscriber<any>): void` | Remove subscriber |
| `getQueryLog` | `(): ReadonlyArray<QueryLogEntry>` | Query log |
| `getEntityMetadata` | `<T>(entity): EntityMetadataView \| null` | Full entity metadata |
| `getColumnMetadata` | `<T>(entity): ColumnMetadataView[]` | Column metadata |
| `getRelationMetadata` | `<T>(entity): RelationMetadataView[]` | Relation metadata |

## BaseRepository

Per-entity CRUD wrapper. [Usage ->](./advanced.md)

```typescript
const userRepo = em.getRepository(User);
// or
const userRepo = BaseRepository.of(User, em);
```

`find`, `findBy`, `findOne`, `findOneBy`, `findOneOrFail`, `findOneByOrFail`, `findWithCursor`, `findAndCount`, `pluck`, `create`, `merge`, `preload`, `save`, `delete`, `remove`, `softDelete`, `restore`, `insertMany`, `insertManyAndReturn`, `insertIgnore`, `saveMany`, `deleteMany`, `batchUpsert`, `count`, `sum`, `avg`, `min`, `max`, `explain`, `upsert`, `persist`, `stream`, `streamBatch`, `createQueryBuilder`, `createUpdateBuilder`, `createInsertBuilder`, `update`, `updateMany`, `increment`, `decrement` — uses the same API as EntityManager without specifying the entity.

**Repository-only helpers:**

| Method | Signature | Description |
|--------|-----------|-------------|
| `relation` | `(ownerId: unknown, propertyKey: keyof T & string): RelationHandle<T>` | `{ add(relatedId, options?), remove(relatedId) }` over `attachRelation` / `detachRelation` for one owner's `@ManyToMany` join-table rows |

Protected fields available for subclasses: `entity` (the entity class) and `em` (the EntityManager instance).

## Decorators

### Entity

| Decorator | Description |
|-----------|-------------|
| `@Entity(options?)` | Register a class as an ORM entity. `{ name: "table_name", schema: "public" }` — `schema` pins the table to a PostgreSQL schema, outside the reach of the tenant strategies |
| `@Column(option?)` | Regular column |
| `@PrimaryGeneratedColumn(option?)` | Auto-increment PK |
| `@PrimaryColumn(option?)` | Manual PK |
| `@Index()` | Single-column index (property level) |
| `@Index(columns, name?)` | Composite non-unique index (class level) |
| `@UniqueIndex(columns, name?)` | Composite unique index (class level) |
| `@Version()` | Optimistic locking version column |
| `@DeletedAt()` | Soft Delete timestamp |
| `@CreateTimestamp()` | Auto-set on INSERT (datetime NOT NULL) |
| `@UpdateTimestamp()` | Auto-set on INSERT and UPDATE (datetime NOT NULL) |

### Relations

| Decorator | Description |
|-----------|-------------|
| `@ManyToOne(getEntity, getProperty, option?)` | Many-to-one (FK owner side). `getProperty` names the inverse property (`(user) => user.posts`) |
| `@OneToMany(getEntity, option)` | One-to-many (inverse side). `option.mappedBy` names the ManyToOne property |
| `@OneToOne(getEntity, option?)` | One-to-one |
| `@ManyToMany(getEntity, option?)` | Many-to-many |
| `@RelationColumn(option?)` | FK column declaration for @ManyToOne/@OneToOne; a list declares a [composite foreign key](./relations-composite-keys.md) |

### Lifecycle Hooks

| Decorator | Timing |
|-----------|--------|
| `@BeforeInsert()` | Just before INSERT |
| `@AfterInsert()` | After INSERT |
| `@BeforeUpdate()` | Just before UPDATE |
| `@AfterUpdate()` | After UPDATE |
| `@BeforeDelete()` | Just before DELETE |
| `@AfterDelete()` | After DELETE |

### Validation

| Decorator | Description |
|-----------|-------------|
| `@NotNull()` | Disallow null/undefined |
| `@MinLength(n)` | Minimum string length |
| `@MaxLength(n)` | Maximum string length |
| `@Min(n)` | Minimum numeric value |
| `@Max(n)` | Maximum numeric value |

### Transaction / DI

| Decorator | Description |
|-----------|-------------|
| `@Transactional(isolationLevel?)` | Wrap method in a transaction |
| `@InjectRepository(Entity, connectionName?)` | Inject `BaseRepository<T>` in NestJS (default connection if omitted) |
| `@InjectEntityManager(connectionName?)` | Inject `EntityManager` in NestJS (default connection if omitted) |

## Type Reference

### FindOption\<T\>

```typescript
interface FindOption<T> {
  select?: readonly (keyof T)[] | { [K in keyof T]?: boolean };  // narrows the result type
  where?: WhereClause<T> | WhereClause<T>[];  // single or array (OR between groups)
  limit?: number | [number, number];
  skip?: number;
  take?: number;
  orderBy?: Partial<Record<keyof T, "ASC" | "DESC">>;
  groupBy?: (keyof T)[];
  having?: Sql[];
  relations?: (keyof T | string)[] | RelationsObject<T>;  // dotted paths / object form nest
  withCount?: WithCountOption<T>;  // { countProp: "relation" } — see Relations
  withDeleted?: boolean;
  onlyDeleted?: boolean;         // Return ONLY soft-deleted rows (precedence over withDeleted)
  distinct?: boolean;            // SELECT DISTINCT
  timeout?: number;
  useMaster?: boolean;
  lock?: LockMode;
  cache?: boolean | number | { ttl?: number; tag?: string };  // opt-in query result cache
  withoutTenantScope?: boolean;  // tenant_column strategy: read the rows of every tenant
}

enum LockMode {
  PESSIMISTIC_WRITE = "PESSIMISTIC_WRITE",
  PESSIMISTIC_READ = "PESSIMISTIC_READ",
  PESSIMISTIC_WRITE_NOWAIT = "PESSIMISTIC_WRITE_NOWAIT",
  PESSIMISTIC_READ_NOWAIT = "PESSIMISTIC_READ_NOWAIT",
  PESSIMISTIC_WRITE_SKIP_LOCKED = "PESSIMISTIC_WRITE_SKIP_LOCKED",
  PESSIMISTIC_READ_SKIP_LOCKED = "PESSIMISTIC_READ_SKIP_LOCKED",
}
```

### WhereClause\<T\>

Each field accepts a plain value (equality), a filter object, a `Sql` object, or `null`:

```typescript
type WhereClause<T> = {
  [K in keyof T]?: T[K] | FieldFilter<T[K]> | Sql | null;
} & {
  OR?: WhereClause<T>[];
  AND?: WhereClause<T>[];
  NOT?: WhereClause<T>;
};
```

`null` is a value and becomes `IS NULL`. `undefined` is the absence of a key: the field is dropped from the query. Because that removes a condition rather than narrowing one, three shapes are rejected with `InvalidQueryError`:

| Shape | Behavior |
|---|---|
| Every named field undefined, on `findOne` / `findOneBy` / `findOneOrFail` / `findOneByOrFail` / `exists` | Rejected — the read would return an arbitrary row |
| An operator operand, an `in` / array element, or a `between` bound set to undefined | Rejected — an operand is an explicit comparison |
| An `OR` branch (or array-form element) that resolves to no condition | Rejected — an empty branch is TRUE and widens the OR |

Everywhere else an undefined field is still skipped: list reads, aggregates, criteria writes, and any where that also names a defined field. `findByPK(E, undefined)` and `findByPKs(E, [..., undefined])` are rejected too. See [undefined values](./entity-manager-querying.md#undefined-values).

### Filter Operators

Operators are determined by the field type — `string` fields get extra operators like `contains` and `startsWith`.

```typescript
// All types: BaseFilter<T>
{ eq, ne, in, notIn, not, isNull }

// number, Date, bigint: ComparableFilter<T> (extends BaseFilter)
{ gt, gte, lt, lte, between }

// string: StringFilter (extends ComparableFilter)
{ like, notLike, ilike, contains, startsWith, endsWith }
```

See [Querying — WHERE Filters](./entity-manager-querying.md#where-filters) for usage examples.

### WhereOperator (SelectQueryBuilder)

Type-safe operator union for the 3-arg `where()` method:

```typescript
type WhereOperator =
  | "=" | "!=" | "<>" | "<" | ">" | "<=" | ">="
  | "LIKE" | "NOT LIKE" | "ILIKE"
  | "IN" | "NOT IN"
  | "IS NULL" | "IS NOT NULL" | "BETWEEN";
```

### TransactionOptions

```typescript
interface TransactionOptions {
  retryOnDeadlock?: boolean;  // Enable deadlock retry (default: false)
  maxRetries?: number;        // Maximum retries (default: 3)
  retryDelayMs?: number;      // Delay between retries in ms (default: 100)

  // Parity with @Transactional (decorator-free) — see ./decorator-free.md
  isolationLevel?: TRANSACTION_ISOLATION_LEVEL;  // @Transactional("SERIALIZABLE")
  propagation?: TransactionPropagation | "REQUIRED" | "REQUIRES_NEW" | "NESTED";
  connectionName?: string;                       // multi-DB target connection
}
```

### SelectQueryBuilder\<T, TResult, TRaw\>

[Usage ->](./query-builder.md) ·
[Patterns ->](./query-builder-patterns.md) ·
[QueryDSL ->](./query-builder-querydsl.md) ·
[Execution ->](./query-builder-execution.md)

```typescript
// Created via em.createQueryBuilder(Entity, "alias")
// TResult: the rows of getMany() / getPartialMany(). TRaw: the rows of getRawMany().
class SelectQueryBuilder<T, TResult = T, TRaw = Record<string, unknown>> {
  // ── SELECT ─────────────────────────────────────────────
  select<K extends keyof T & string>(columns: K[]): SelectQueryBuilder<T, Pick<T, K>>;
  select(columns: "*"): SelectQueryBuilder<T, T>;
  // Aggregates and `.as("alias")` expressions: TResult and TRaw become
  // Row, one key per alias (see QueryDSL -> Result types).
  select(projections: Projection | Projection[]): SelectQueryBuilder<T, Row, Row>;
  // The ones below add their column's key to TResult and TRaw,
  // except addSelect(expr) without an alias.
  addSelect(projection: Projection): SelectQueryBuilder<T, TResult & Row, TRaw & Row>;
  addSelect(builder: (e: SelectExpressionContext) => Expression, alias?: string): ...;
  addSelect(expr: Sql | string, alias: string): ...;  // { [alias]: unknown }
  addSelect(expr: Sql | string): this;
  addSelectSubquery(sub: SubqueryInput, alias: string): ...;  // { [alias]: unknown }
  selectRaw(columns: string[]): this;         // replaces the select list
  // Validates each row with a Zod / Valibot / Effect schema; TResult is its output type.
  selectSchema<S extends { parse(data: unknown): unknown }>(schema: S): SelectQueryBuilder<T, Output, TRaw>;
  setDistinct(value?: boolean): this;
  withCount(relation: string, alias?: string,           // { [alias ?? `${relation}_count`]: number | string }
            fn?: (sub: SelectQueryBuilder<any>) => void): ...;

  // ── WHERE ──────────────────────────────────────────────
  where(condition: Sql): this;
  where(clause: WhereClause<T> | WhereClause<T>[]): this; // find()-style filter object
  where(column: keyof T & string, value: any): this;
  where(column: keyof T & string, operator: string, value: any): this;
  andWhere(...): this;  // same overloads as where(), incl. WhereClause
  orWhere(...): this;   // same overloads as where(), incl. WhereClause
  whereIn(column: keyof T & string, values: any[]): this;
  whereNotIn(column: keyof T & string, values: any[]): this;
  whereNull(column: keyof T & string): this;
  whereNotNull(column: keyof T & string): this;
  whereBetween(column: keyof T & string, min: any, max: any): this;
  whereLike(column: keyof T & string, pattern: string): this;
  // A parenthesized group, joined with AND or OR.
  andWhereGroup(fn: (group: WhereGroupBuilder<T>) => void): this;
  orWhereGroup(fn: (group: WhereGroupBuilder<T>) => void): this;

  // Relation-aware EXISTS/NOT EXISTS sub-queries.
  whereHas(relation: string,
           fn?: (sub: SelectQueryBuilder<any>) => void): this;
  whereNotHas(relation: string,
              fn?: (sub: SelectQueryBuilder<any>) => void): this;

  // IN (subquery) helpers — accepts a built SelectQueryBuilder.
  whereInSubquery(column: keyof T & string,
                  sub: SelectQueryBuilder<any>): this;
  whereNotInSubquery(column: keyof T & string,
                     sub: SelectQueryBuilder<any>): this;
  whereExistsSubquery(sub: SubqueryInput): this;
  whereNotExistsSubquery(sub: SubqueryInput): this;

  // ── JOIN / GROUP / ORDER ───────────────────────────────
  leftJoin(table: string, alias: string, condition: Sql | string): this;
  innerJoin(table: string, alias: string, condition: Sql | string): this;
  rightJoin(table: string, alias: string, condition: Sql | string): this;
  // Join an entity with a typed ON builder and select its columns.
  leftJoinAndSelect<U>(entity: ClazzType<U>, alias: string,
                       on: (join: JoinOnBuilder) => JoinOnBuilder): this;
  innerJoinAndSelect<U>(entity: ClazzType<U>, alias: string,
                        on: (join: JoinOnBuilder) => JoinOnBuilder): this;
  // Join a @ManyToOne / @OneToMany / @OneToOne by its property; ON comes from the metadata.
  leftJoinRelation(property: string, alias: string): this;
  innerJoinRelation(property: string, alias: string): this;
  leftJoinRelationAndSelect(property: string, alias: string): this;
  innerJoinRelationAndSelect(property: string, alias: string): this;
  loadRelation(property: string, alias?: string): this;  // Short for leftJoinRelationAndSelect()
  orderBy(spec: { [K in keyof T & string]?: "ASC" | "DESC" }): this;
  addOrderBy(column: string | ScalarExpression, direction: "ASC" | "DESC"): this;
  addOrderBy(expr: OrderExpression): this;
  groupBy(columns: Array<string | Sql | ScalarExpression>): this;
  //   string entries: bare "prop" / "alias.prop", or a column name such as
  //   "first-name" → resolved column,
  //   "UPPER(col)" / "col + 1" → verbatim expression (same rule as selectRaw)
  having(condition: Sql): this;
  limit(count: number): this;
  offset(count: number): this;
  skip(count: number): this;
  take(count: number): this;

  // ── LOCKS / HINTS ──────────────────────────────────────
  forUpdate(): this;
  forUpdateNowait(): this;
  forUpdateSkipLocked(): this;
  forShare(): this;
  forShareNowait(): this;
  forShareSkipLocked(): this;
  useIndex(indexName: string): this;           // MySQL
  forceIndex(indexName: string): this;         // MySQL
  ignoreIndex(indexName: string): this;        // MySQL
  hint(hintText: string): this;                // PostgreSQL (pg_hint_plan)
  withDeleted(): this;
  withoutTenantScope(): this;                  // tenant_column strategy
  cache(option?: boolean | number | { ttl?: number; tag?: string }): this;  // Default: true
  appendSql(fragment: Sql): this;

  // ── COMPOSITION ────────────────────────────────────────
  // Conditional branch — only applies `fn` when condition is truthy.
  when(condition: boolean | (() => boolean),
       fn: (qb: this) => void,
       elseFn?: (qb: this) => void): this;
  // Apply a reusable transform: returns what fn returns, usually the qb.
  pipe<R = this>(fn: (qb: this) => R): R;
  // Apply a named scope declared as `static scopes` on the entity class.
  applyScope(name: string): this;
  clone(): SelectQueryBuilder<T, TResult, TRaw>;  // An independent copy

  // ── VALIDATION ─────────────────────────────────────────
  validate(validator: RowValidator<TResult>): this;
  validateArray(validator: ArrayValidator<TResult>): this;

  // ── COMPILATION & SUB-USE ──────────────────────────────
  toSql(): Sql;
  getSql(): { text: string; values: any[] };
  asSubquery(alias: string): Sql;

  // Pre-compile with named placeholders — re-executable without rebuilding.
  prepare<P extends Record<string, unknown> = Record<string, unknown>>():
    CompiledQuery<TResult, P>;
  preparePartial<P extends Record<string, unknown> = Record<string, unknown>>():
    CompiledQuery<TResult, P>;

  // ── EXECUTION: class instances ─────────────────────────
  getMany(): Promise<TResult[]>;
  getOne(): Promise<TResult | null>;
  getOneOrFail(): Promise<TResult>;           // Throws EntityNotFoundError
  getCount(): Promise<number>;
  getManyAndCount(): Promise<[TResult[], number]>;
  paginate(opts?: { page?: number; pageSize?: number }):
    Promise<PagePaginationResult<TResult>>;
  getCursor(option?: CursorPaginationOption<T>):
    Promise<CursorPaginationResult<TResult>>;  // Keyset pagination; side-effect-free clone
  getMap<K extends ColumnOf<T>>(keyColumn: K): Promise<Map<T[K], TResult>>;  // Index getMany() results by keyColumn; last row wins on duplicate keys
  pluck<K extends ColumnOf<T>>(column: K): Promise<Array<T[K]>>;             // Flat array of one column's values; delegates to getMany()
  exists(): Promise<boolean>;
  getExists(): Promise<boolean>;              // Alias of exists()
  getSum(column: ColumnOf<T>): Promise<number>;   // SUM — 0 on empty/NULL
  getAvg(column: ColumnOf<T>): Promise<number>;   // AVG — 0 on empty/NULL
  getMin(column: ColumnOf<T>): Promise<number>;   // MIN — 0 on empty/NULL
  getMax(column: ColumnOf<T>): Promise<number>;   // MAX — 0 on empty/NULL
  explain(): Promise<ExplainResult>;          // Query plan

  // ── EXECUTION: typed plain objects (no deserialization) ─
  getPartialMany(): Promise<TResult[]>;
  getPartialOne(): Promise<TResult | null>;
  getPartialManyAndCount(): Promise<[TResult[], number]>;
  paginatePartial(opts?: { page?: number; pageSize?: number }):
    Promise<PagePaginationResult<TResult>>;

  // ── EXECUTION: plain objects as the driver returns them ─
  // `T` declares the row shape, TRaw by default. Optional `coerce` map
  // normalizes driver-native string values (mysql2 BIGINT/DECIMAL,
  // pg NUMERIC, date columns) to numbers / Dates without hand-written wrappers.
  getRawMany<T = TRaw>(options?: RawResultOptions<T>): Promise<T[]>;
  getRawOne<T = TRaw>(options?: RawResultOptions<T>): Promise<T | null>;

  // ── EXECUTION: in batches ──────────────────────────────
  // Ordered by the primary key after your orderBy(). Default batch size: 1000.
  stream(batchSize?: number): AsyncGenerator<TResult>;
  streamBatch(batchSize?: number): AsyncGenerator<TResult[]>;

  // ── WIRING ─────────────────────────────────────────────
  // em.createQueryBuilder() calls these. Call them only on a builder you construct yourself.
  setPropertyToColumnMap(map: Map<string, string>): this;
  setDialectExpression(expr: DialectExpression): this;
}

// RawResultOptions<T> — per-key coercion map.
//   coerce: { [K in keyof T]?: "number" | "bigint" | "boolean" | "date" | (raw: unknown) => T[K] }
```

**Module helper — `qAlias`**

`qAlias()` is exported alongside `SelectQueryBuilder`. It returns a typed
proxy used by [QueryDSL expressions](./query-builder-querydsl.md) so column
references survive renames at compile time:

```typescript
import { qAlias } from "@stingerloom/orm";

function qAlias<T>(entity: Class<T>, name: string): QEntity<T>;

const u = qAlias(User, "u");
qb.where(u.email, "alice@example.com");
```

`qAlias()` also exposes runtime-dynamic accessors `i.field(name)` and `i.jsonField(name)` for columns selected by string at call time (saved-filter compilers, dynamic column DSLs), and `fkProperty` on `@ManyToOne` / `@OneToOne` lets the resolver map non-conventional FK backing properties without a duplicate `@Column`.

### Expressions (QueryDSL helpers)

The `Expressions` namespace (commonly aliased `as exp`) groups dialect-portable scalar / aggregate / analytical helpers used inside `select()`, `where()`, `groupBy()`, `orderBy()`, and `having()`. Each helper returns a composable `ScalarExpression` / `AggregateExpression` / `WindowBuilder` carrying its parameter bindings end-to-end.

Full surface — see [QueryDSL guide](./query-builder-querydsl.md). Quick map:

| Family | Members |
|--------|---------|
| Null handling | `coalesce(a, b, …)`, `nullif(a, b)` |
| Row-wise min / max | `greatest(a, b, …)`, `least(a, b, …)` — also `col.greatest(…)` / `col.least(…)`. `GREATEST`/`LEAST` on PostgreSQL and MySQL, scalar `MAX`/`MIN` on SQLite; NULL handling is engine-specific |
| Casts | `.stringValue / intValue / longValue / bigintValue / floatValue / booleanValue` (column or scalar) |
| Date / time | `currentDate / currentTime / currentTimestamp`, `dateTrunc(value, unit)`, `dateDiff(a, b, unit)`, `.addYears/Months/Days/Hours/Minutes/Seconds(n)`, `.year / month / day / hour / minute / second / dayOfWeek / dayOfMonth / dayOfYear / week` |
| Aggregates | `count(arg)`, `sum / avg / min / max / aggregate(scalarExpr)` (also chainable from `ColumnExpression`) |
| Ordered-set aggregates *(PostgreSQL-native; MySQL / SQLite throw `UNSUPPORTED_OPERATION`)* | `percentileCont(p, orderBy)`, `percentileDisc(p, orderBy)`, `mode(orderBy)` |
| Window functions | `rowNumber / rank / denseRank / ntile(n) / percentRank / cumeDist`, positional `lag / lead(expr, offset?, default?) / firstValue / lastValue / nthValue(expr, n)`. All return a `WindowBuilder` accepting `.partitionBy(...)` / `.orderBy(...)` / `.rowsBetween(...)` / `.rangeBetween(...)` before `.as(alias)`. |
| CASE | `caseBuilder()`, `cases(subject)`, plus shortcuts `iff(cond, a, b)`, `mapValues(subject, {…}, default?)`, `buckets(subject, [[t, r], …], default?)` |
| Subqueries | `exists(subQb)`, `notExists(subQb)`, column `.in(subQb) / .notIn(subQb) / .eq(subQb)` … |
| Logical | `and(...)`, `or(...)`, `not(cond)` over `ConditionLike` (column / JSON-path / aggregate / scalar) |
| Strings | `.toLowerCase / toUpperCase / trim / length / substring(s, e?) / concat(...args) / indexOf(needle) / replace(from, to)`, LIKE-safe `.startsWith / endsWith / contains` (`*IgnoreCase` siblings) |
| Arithmetic / math | `.add / sub / mul / div / mod / neg / abs / floor / ceil / round(digits?) / sqrt`, `random()` |
| Full-text | `Conditions.fullTextSearch(columns, term, { language?, mode? })` — MySQL `MATCH … AGAINST`, PostgreSQL `to_tsvector @@ to_tsquery` |
| Escape hatches | ``Expressions.raw<T>(sql`…`)``, `qb.selectSchema(zodSchema)` (Zod / Valibot / Effect — narrows `TResult`) |

### RawQueryBuilder — Set Operations, CTE, Window Functions

[Usage ->](./query-builder.md)

```typescript
class RawQueryBuilder {
  // ... (basic SELECT/FROM/WHERE/JOIN/ORDER BY/LIMIT methods)

  // Set Operations
  union(): this;
  unionAll(): this;
  intersect(): this;
  except(): this;

  // DISTINCT
  selectDistinct(columns: string[]): this;
  selectDistinctOn(distinctColumns: string[], selectColumns: string[] | "*"): this;

  // Common Table Expressions
  with(name: string, subquery: Sql | ((qb: RawQueryBuilder) => RawQueryBuilder)): this;
  withRecursive(name: string, subquery: Sql | ((qb: RawQueryBuilder) => RawQueryBuilder)): this;

  // Window Functions
  selectWithWindow(columns: Array<string | WindowColumn>): this;
}

interface WindowColumn {
  expr: string;                         // e.g. "ROW_NUMBER()", "SUM(salary)"
  over: { partitionBy?: string; orderBy?: string };
  alias: string;
}
```

### RowValidator / ArrayValidator

[Usage ->](./query-builder-execution.md#result-validation-—-validate)

```typescript
// Row-level: validates each row individually
type RowValidator<TResult> =
  | ((row: TResult) => TResult)         // Plain function
  | { parse(data: unknown): TResult };  // Zod-style (.parse() method)

// Array-level: validates the entire result array
type ArrayValidator<TResult> =
  | ((rows: TResult[]) => TResult[])
  | { parse(data: unknown): TResult[] };
```

### CursorPaginationOption\<T\> / CursorPaginationResult\<T\>

```typescript
interface CursorPaginationOption<T> {
  take?: number;               // Page size (default: 20)
  cursor?: string;             // Base64 cursor
  orderBy?: keyof T & string;  // Sort column (default: PK)
  direction?: "ASC" | "DESC";  // Sort direction (default: "ASC")
  where?: WhereClause<T>;      // WHERE conditions
  withDeleted?: boolean;       // Include soft-deleted rows
  relations?: RelationsOption<T>;  // As in FindOption; one batched query per relation and page
  withCount?: WithCountOption<T>;
  useMaster?: boolean;
  timeout?: number;            // ms
  withoutTenantScope?: boolean;
  cache?: boolean | number | { ttl?: number; tag?: string };
}

interface CursorPaginationResult<T> {
  data: T[];
  hasNextPage: boolean;
  nextCursor: string | null;
  count: number;
}
```

### ExplainResult

```typescript
interface ExplainResult {
  raw: Record<string, unknown>[];
  rows: number | null;
  type: string | null;           // ALL, ref, Seq Scan, etc.
  possibleKeys: string[] | null;
  key: string | null;
  cost: number | null;
}
```

### DeleteResult

```typescript
interface DeleteResult {
  affected: number;
}
```

### ColumnOption

```typescript
interface ColumnOption {
  name?: string;           // Column name (defaults to property name)
  type?: ColumnType;       // Column type (auto-inferred if omitted)
  length?: number;
  nullable?: boolean;      // Default: false
  primary?: boolean;
  autoIncrement?: boolean;
  default?: unknown;       // Column default value (string, number, boolean, or raw SQL in parentheses)
  transform?: (raw: unknown) => any;
  precision?: number;
  scale?: number;
  enumValues?: string[];   // PostgreSQL ENUM
  enumName?: string;       // PostgreSQL ENUM type name
  renamedFrom?: string;    // Old DB column name, so a rename is not seen as drop + add
  transformer?: ColumnTransformer;  // { to, from }: converts on write and on read
  generationStrategy?: "increment" | "uuid" | "uuid-v7";  // Primary key generation
  arrayElementType?: ColumnType;    // Element type of an "array" column on PostgreSQL (default: "text")
  bigintMode?: "number" | "string" | "bigint";  // What a "bigint" column reads as (default: "number")
  decimalMode?: "number" | "string";            // What a "decimal" column reads as (default: "number")
}
```

### ColumnType

```typescript
type KnownColumnType =
  | "varchar" | "char" | "int" | "number" | "float" | "double" | "decimal" | "bigint"
  | "boolean" | "datetime" | "timestamp" | "timestamptz" | "date"
  | "text" | "longtext" | "blob" | "uuid"
  | "json" | "jsonb" | "enum" | "array";

// Custom types registered via ColumnTypeRegistry are also accepted as string.
type ColumnType = KnownColumnType | (string & {});
```

The 21 built-in `KnownColumnType` values are autocomplete-friendly. Beyond
those, any string registered with [`ColumnTypeRegistry`](#columntyperegistry)
(e.g. `"geometry"`, `"vector"`) is accepted, and the dialect-specific DDL is
resolved from the registered definition.

### Relation Options

```typescript
interface ManyToOneOption {
  joinColumn?: string;        // Deprecated on decorators — prefer @RelationColumn({ name }); still the contract for defineEntity/EntitySchema
  references?: string;        // Target reference column (defaults to PK)
  fkProperty?: string;        // Name of the property that carries the key, for QueryDSL
  eager?: boolean;
  lazy?: boolean;
  cascade?: CascadeOption;
  onDelete?: ReferentialAction;  // 'CASCADE' | 'SET NULL' | 'SET DEFAULT' | 'RESTRICT' | 'NO ACTION'
  onUpdate?: ReferentialAction;  // default: 'NO ACTION'
  createForeignKeyConstraints?: boolean;  // false to skip FK constraint in DDL
  transform?: (raw: unknown) => any;
}

interface OneToManyOption<T> {
  mappedBy: Extract<keyof T, string> | (string & {});  // IntelliSense supported
  cascade?: CascadeOption;
}

interface OneToOneOption<T> {
  joinColumn?: string;        // Deprecated on decorators — prefer @RelationColumn({ name }); still the contract for defineEntity/EntitySchema
  inverseSide?: Extract<keyof T, string> | (string & {});  // IntelliSense supported
  fkProperty?: string;        // Name of the property that carries the key, for QueryDSL
  eager?: boolean;
  cascade?: CascadeOption;
  onDelete?: ReferentialAction;  // 'CASCADE' | 'SET NULL' | 'SET DEFAULT' | 'RESTRICT' | 'NO ACTION'
  onUpdate?: ReferentialAction;  // default: 'NO ACTION'
  createForeignKeyConstraints?: boolean;  // false to skip FK constraint in DDL
  unique?: boolean;           // false to skip the join column's unique index (default: true)
}

interface ManyToManyOption<T> {
  joinTable?: { name: string; joinColumn: string; inverseJoinColumn: string };
  mappedBy?: Extract<keyof T, string> | (string & {});     // IntelliSense supported
  cascade?: CascadeOption;    // insert/update: save() links the collection's rows, inserting new ones
}

type CascadeOption = boolean | ("insert" | "update" | "delete" | "remove")[];

interface RelationColumnOption {
  name?: string;              // FK column name (inferred as {propertyName}Id if omitted)
  type?: ColumnType;          // FK column type (that of the referenced column if omitted)
  nullable?: boolean;         // default: true
  referencedColumn?: string;  // Target reference column (defaults to PK)
}

// @RelationColumn([...]) takes one entry per column of a composite foreign key,
// each with name and referencedColumn.
```

> `mappedBy` and `inverseSide` provide auto-completion for the target entity's property names. Arbitrary strings are also allowed.

### Configuration Options

```typescript
interface DatabaseClientOptions {
  type: "mysql" | "mariadb" | "postgres" | "sqlite";
  host: string;                 // SQLite needs only type, database and entities
  port: number;
  username: string;
  password: string;
  database: string;
  ssl?: boolean | SslOptions;
  serverPublicKey?: string | Buffer;   // MySQL 8 login without TLS: the server's RSA key (PEM)
  allowPublicKeyRetrieval?: boolean;   // MySQL 8 login without TLS: lets mysql2 ask the server for that key
  sqliteModule?: "better-sqlite3" | "node:sqlite";  // SQLite. Default: "better-sqlite3"
  entities: (AnyEntity | string)[];    // Classes, or glob patterns
  synchronize?: boolean | "safe" | "dry-run" | SynchronizeOptions; // object form: { mode, continueOnError, failOnDestructiveChange, logDDL }
  schema?: string;
  charset?: string;
  datesStrings?: boolean;
  timezone?: string; // "Z", "+09:00", or an IANA zone name on PostgreSQL
  queryTimeout?: number;
  unknownWriteKeys?: "warn" | "throw" | "ignore";  // Default: "warn"
  cache?: boolean | QueryCacheOptions; // Defaults of the query result cache; false turns it off
  pool?: PoolOptions;
  retry?: RetryOptions;
  onConnectionError?: (error: OrmError) => void; // A pooled connection lost outside a statement (PostgreSQL, MySQL/MariaDB)
  logging?: boolean | LoggingOptions;
  replication?: ReplicationConfig;
  namingStrategy?: NamingStrategy;
  tenantStrategy?: "search_path" | "schema_qualified" | "tenant_column" | "database"; // Default: "search_path"
  tenantColumnName?: string;           // tenant_column. Default: "tenant_id"
  tenantColumnType?: "varchar" | "uuid" | "int" | "bigint"; // tenant_column. Default: "varchar"
  tenantColumnLength?: number;         // tenant_column. Default: 64
  tenantOnMissingContext?: "throw" | "warn" | "allow"; // tenant_column. Default: "warn"
  tenantDatabaseResolver?: (tenantId: string) =>       // database: connection name or options of a tenant
    string | DatabaseClientOptions | Promise<string | DatabaseClientOptions>;
  tenantDatabaseMap?: Record<string, string>;          // database: tenant id to connection name, checked first
  eagerProvisionTenants?: string[];    // database: tenants to connect during register()
  publicTenantBehavior?: "default" | "throw"; // database: a query outside a tenant context. Default: "default"
  tenantConnectionTtlMs?: number;      // database: close a pool idle for this long. Default: 0 (never)
  versionOverride?: string;            // Use this server version instead of detecting it
  plugins?: StingerloomPlugin[];  // Auto-install plugins on register()
}

interface PoolOptions {
  max?: number;              // Default: 10
  min?: number;              // Default: 0
  acquireTimeoutMs?: number; // Default: 30000
  idleTimeoutMs?: number;    // Default: 10000
  validateOnBorrow?: boolean; // Ping a connection before use. Default: false
  leakDetectionThresholdMs?: number; // Has no effect yet: no driver reads it
}

interface RetryOptions {
  maxAttempts?: number; // Default: 3
  backoffMs?: number;   // Default: 1000
  onRetry?: (failure: RetryAttemptFailure) => void; // Each failed attempt but the last
}

interface RetryAttemptFailure {
  attempt: number;     // The attempt that failed, from 1
  maxAttempts: number;
  delayMs: number;     // Wait before the next attempt
  error: OrmError;     // ORM_CONNECTION_FAILED; cause is the driver error
}

interface LoggingOptions {
  queries?: boolean;
  slowQueryMs?: number;
  nPlusOne?: boolean;
  enableQueryTracking?: boolean; // Default: true when nPlusOne or slowQueryMs is set
  maxLogEntries?: number;        // Default: 1000; the oldest entry is dropped first
  ttlMs?: number;                // Drop entries older than this
}

interface ReplicationConfig {
  master: ReplicationNodeConfig;
  slaves: ReplicationNodeConfig[];
  healthCheck?: HealthCheckConfig;
  strategy?: "round-robin" | "random"; // Default: "round-robin"
}

interface HealthCheckConfig {
  enabled: boolean;
  intervalMs?: number;          // Default: 5000
  query?: string;               // Default: "SELECT 1"
  failureThreshold?: number;    // Default: 3
  recoveryThreshold?: number;   // Default: 2
}

interface ReplicationNodeConfig {
  host: string;
  port: number;
  username: string;
  password: string;
  database: string;
  ssl?: boolean | SslOptions; // Default: the connection's ssl
  serverPublicKey?: string | Buffer; // MySQL: the key of this node. Default: the connection's
}
```

### EntitySubscriber\<T\>

```typescript
interface EntitySubscriber<T = any> {
  listenTo(): new (...args: any[]) => T;
  afterLoad?(entity: T): void | Promise<void>;
  beforeInsert?(event: InsertEvent<T>): void | Promise<void>;
  afterInsert?(event: InsertEvent<T>): void | Promise<void>;
  beforeUpdate?(event: UpdateEvent<T>): void | Promise<void>;
  afterUpdate?(event: UpdateEvent<T>): void | Promise<void>;
  beforeDelete?(event: DeleteEvent<T>): void | Promise<void>;
  afterDelete?(event: DeleteEvent<T>): void | Promise<void>;
  beforeSoftDelete?(event: DeleteEvent<T>): void | Promise<void>;
  afterSoftDelete?(event: DeleteEvent<T>): void | Promise<void>;
  beforeRestore?(event: DeleteEvent<T>): void | Promise<void>;
  afterRestore?(event: DeleteEvent<T>): void | Promise<void>;
  beforeTransactionStart?(): void | Promise<void>;
  afterTransactionStart?(): void | Promise<void>;
  beforeTransactionCommit?(): void | Promise<void>;
  afterTransactionCommit?(): void | Promise<void>;
  beforeTransactionRollback?(): void | Promise<void>;
  afterTransactionRollback?(): void | Promise<void>;
}

interface InsertEvent<T> { entity: Partial<T>; manager: EntityManager; }
interface UpdateEvent<T> {
  entity: Partial<T>;
  databaseEntity: T | null; // The row before the UPDATE. null for a write that does not read it
  manager: EntityManager;
}
interface DeleteEvent<T> {
  entityClass: new (...args: any[]) => T;
  criteria: any;
  manager: EntityManager;
  affected?: number; // after-events only; they do not fire when no row matched
}
```

### EntityEventType

```typescript
type EntityEventType =
  | "beforeInsert" | "afterInsert"
  | "beforeUpdate" | "afterUpdate"
  | "beforeDelete" | "afterDelete"
  | "beforeSoftDelete" | "afterSoftDelete"
  | "beforeRestore" | "afterRestore";
```

### StingerloomPlugin\<TApi\>

[Usage ->](./plugins.md)

```typescript
interface StingerloomPlugin<TApi = {}> {
  readonly name: string;
  readonly dependencies?: readonly string[];
  install(context: PluginContext): TApi | void;
  shutdown?(): Promise<void> | void;
  beforeQuery?(query: QueryInfo): QueryInfo | void;
  afterQuery?(query: QueryInfo, result: any, durationMs: number): void;
  beforeTransaction?(isolationLevel?: string): void;
  afterTransaction?(committed: boolean): void;
}

interface QueryInfo {
  sql: string;
  params?: any[];
  operation?: string;  // "select" | "insert" | "update" | "delete" | "raw"
}
```

### ITenantMigrationRunner

[Usage ->](./multi-tenancy.md)

```typescript
interface ITenantMigrationRunner {
  discoverSchemas(): Promise<string[]>;
  ensureSchema(tenantId: string): Promise<void>;
  syncTenantSchemas(tenantIds: string[]): Promise<TenantSyncResult>;
  isProvisioned(tenantId: string): boolean;
  getProvisionedSchemas(): string[];
  reset(): void;
}

interface TenantSyncResult { created: string[]; skipped: string[]; }
```

Implementations: `PostgresTenantMigrationRunner`, `MySqlTenantMigrationRunner`, `SqliteTenantMigrationRunner`

### Migration

[Usage ->](./migrations.md)

```typescript
abstract class Migration {
  get name(): string;
  readonly transaction?: boolean;   // true: run in a transaction with its tracking row. Unset: PostgreSQL/SQLite yes, MySQL no
  abstract up(context: MigrationContext): Promise<void>;
  abstract down(context: MigrationContext): Promise<void>;
}

interface MigrationContext {
  driver: ISqlDriver;
  query: (sql: string) => Promise<any>;
}
```

### SchemaDiffResult

```typescript
interface SchemaDiffResult {
  addTables: string[];
  dropTables: string[];
  addColumns: ColumnChange[];
  dropColumns: ColumnChange[];
  alterColumns: ColumnChange[];
  renamedColumns?: RenamedColumn[];        // From @Column({ renamedFrom }) or a matching name
  renameCandidates?: RenameCandidate[];    // Possible renames, applied as drop + add and only reported
  addTableEntityMap?: Record<string, ClazzType<any>>;
  enumChanges?: EnumChange[];              // PostgreSQL ENUM types to create or alter
  addComputedColumns?: ComputedColumnChange[];
  linkedColumns?: LinkedColumnChanges[];   // MySQL / MariaDB: column changes joined by a foreign key
  // Each of these needs its option of diff() (SchemaDiffOptions).
  addJoinTables?: JoinTableChange[];       // detectJoinTables
  addIndexes?: IndexChange[];              // detectIndexes
  dropIndexes?: IndexDropChange[];         // detectIndexes
  addForeignKeys?: ForeignKeyChange[];     // detectForeignKeys
  alterForeignKeys?: ForeignKeyActionChange[]; // detectForeignKeys: other onDelete / onUpdate
  alterDefaults?: ColumnDefaultChange[];   // detectDefaults
  rebuildTables?: TableRebuild[];          // detectTableRebuilds: SQLite tables to recreate
  rebuildViews?: SchemaObjectDefinition[]; // detectTableRebuilds: views to drop and create again
}

interface ColumnChange {
  tableName: string;
  schema?: string;              // PostgreSQL schema pinned with @Entity({ schema })
  columnName: string;
  columnType?: string;
  currentType?: string;         // The column's type in the database (alterColumns)
  nullable?: boolean;
  currentNullable?: boolean;    // The column's nullability in the database (alterColumns)
  renamedFrom?: string;         // @Column({ renamedFrom }) on an added column
  // ...plus length, precision, scale and enum details
}

interface RenamedColumn {
  tableName: string;
  schema?: string;
  oldColumnName: string;
  newColumnName: string;
  columnType: string;
  reason?: "hint" | "similar-name";
}
```

`SchemaDiff#diff(entities, queryRunner, dialect, schema?, options?)` returns it; [Migrations](./migrations.md#using-the-programmatic-api) walks through the programmatic flow and lists the options.

### MigrationHooks

```typescript
interface MigrationHooks {
  beforeAll?(context: MigrationContext): Promise<void> | void;
  afterAll?(context: MigrationContext, results: MigrationResult[]): Promise<void> | void;
  beforeEach?(migration: Migration, context: MigrationContext): Promise<void> | void;
  afterEach?(migration: Migration, context: MigrationContext, durationMs: number): Promise<void> | void;
  onError?(migration: Migration, error: Error, context: MigrationContext): Promise<void> | void;
}

interface MigrationRunnerOptions {
  lockId?: string;
  lockTimeoutMs?: number;
  tableName?: string;              // Default: "__migrations"
  hooks?: MigrationHooks;
}
```

### MigrationErrorEvent

```typescript
interface MigrationErrorEvent {
  error: Error;
  direction: "up" | "down";
  migration?: string;              // undefined when the method throws the error
}
```

`runner.on("error", listener)` / `once` / `off` pass it to the listener for each failure while a `MigrationRunner` applies or reverts migrations, `AdvisoryLockError` included; `MigrationRunnerEvents` maps the event name to the listener type. `MigrationCli` has the same `on` / `once` / `off` for the runner its `connect()` creates. [Migrations](./migrations.md#listening-for-errors) lists which failure arrives how.

### MigrationCli

```typescript
class MigrationCli {
  constructor(migrations: Migration[], options: DatabaseClientOptions);
  connect(): Promise<void>;
  close(): Promise<void>;
  execute(command: MigrationCommand): Promise<any>;
  setGenerateOptions(options: { outputDir?: string; name?: string }): this;
  migrateRun(): Promise<MigrationResult[]>;
  migrateRollback(): Promise<MigrationResult[]>;
  migrateStatus(): Promise<{ executed: string[]; pending: string[] }>;
  migrateGenerate(): Promise<{ filePath: string; sql: { up: string[]; down: string[] } }>;
  migrateCheck(): Promise<{
    ok: boolean;
    applied: MigrationResult[];
    differences: string[];
    reverted: MigrationResult[];
    remainingTables: string[];
  }>;
  on(event: "error", listener: (event: MigrationErrorEvent) => void | Promise<void>): this;
  once(event: "error", listener: (event: MigrationErrorEvent) => void | Promise<void>): this;
  off(event: "error", listener: (event: MigrationErrorEvent) => void | Promise<void>): this;
}

type MigrationCommand =
  | "migrate:run" | "migrate:rollback" | "migrate:status"
  | "migrate:generate" | "migrate:check";
```

CLI executable: `npx stingerloom migrate:run|rollback|status|generate|check`

Related classes: `MigrationRunner`, `MigrationCli`, `SchemaDiff`, `SchemaDiffMigrationGenerator`

### EntityMetadataView

```typescript
interface EntityMetadataView {
  tableName: string;
  columns: ColumnMetadataView[];
  relations: RelationMetadataView[];
  indexes: any[];
  deletedAtColumn?: string;
  createTimestampColumn?: string;
  updateTimestampColumn?: string;
  versionColumn?: string;
}

interface ColumnMetadataView {
  propertyKey: string;
  columnName: string;
  type: string;
  nullable: boolean;
  primary: boolean;
  unique: boolean;
  default?: any;
  length?: number;
}

interface RelationMetadataView {
  type: "ManyToOne" | "OneToMany" | "ManyToMany" | "OneToOne";
  propertyKey: string;
  target: ClazzType<any>;
  joinColumn: string | null;  // the first of joinColumns
  joinColumns: string[];      // every join column; [] for OneToMany, ManyToMany and an inverse OneToOne
  eager: boolean;
}
```

### DriverRegistry

```typescript
class DriverRegistry {
  static register(dbType: string, factory: DriverFactory): void;
  static unregister(dbType: string): void;
  static has(dbType: string): boolean;
  static get(dbType: string): DriverFactory | undefined;
  static getRegisteredTypes(): string[];
  static clear(): void;
}

interface DriverFactory {
  createDriver(connector: any, dbType: string, schema?: string): ISqlDriver;
  createDataSource(connector: any): IDataSource;
}
```

### ColumnTypeRegistry

```typescript
class ColumnTypeRegistry {
  static getInstance(): ColumnTypeRegistry;
  register(name: string, definition: CustomColumnTypeDefinition): void;
  unregister(name: string): void;
  has(name: string): boolean;
  get(name: string): CustomColumnTypeDefinition | undefined;
  resolve(name: string, dialect: DialectName): string | undefined;
  getTransformer(name: string): ColumnTransformer | undefined;
  getRegisteredNames(): string[];
  clear(): void;
}

interface CustomColumnTypeDefinition {
  mysql?: string;
  postgres?: string;
  sqlite?: string;
  transformer?: ColumnTransformer;
}
```

### Test Utilities

```typescript
// @stingerloom/orm/testing
function createTestEntityManager(options: TestEntityManagerOptions): Promise<EntityManager>;
function createMockRepository<T>(entity: ClazzType<T>, overrides?: MockMethods<T>): BaseRepository<T>;
class InMemoryDriver implements Partial<ISqlDriver>;
```

## Tooling

### Seeder / SeederRunner

[Usage ->](./seeding.md)

Re-exported from `src/seeding/`. Pair an abstract `Seeder` subclass with
`SeederRunner` to populate the database with reproducible fixtures or
production-ready defaults. Execution is tracked in a `__seeds` table so each
seeder runs at most once per environment.

```typescript
interface SeederContext {
  em: EntityManager;
}

abstract class Seeder {
  readonly name: string;                       // defaults to constructor.name
  abstract run(ctx: SeederContext): Promise<void>;
  revert?(ctx: SeederContext): Promise<void>;  // optional, called by revertLast()
}

interface SeederResult {
  name: string;
  direction: "run" | "revert";
  success: boolean;
  error?: string;
}

interface SeederRunnerOptions {
  trackExecution?: boolean;  // default: true
  tableName?: string;        // default: "__seeds"
}

interface SeederQueryRunner {
  query: (sql: string) => Promise<any>;
}

class SeederRunner {
  constructor(
    seeders: Seeder[],
    em: EntityManager,
    queryRunner: SeederQueryRunner,
    options?: SeederRunnerOptions,
  );
  ensureSeedTable(): Promise<void>;
  runAll(): Promise<SeederResult[]>;
  runOne(seeder: Seeder): Promise<SeederResult>;
  revertLast(): Promise<SeederResult | null>;
  status(): Promise<{ executed: string[]; pending: string[] }>;
  getExecutedSeeds(): Promise<string[]>;
}
```

### IntrospectionGenerator

[Usage ->](./introspection.md)

Re-exported from `src/introspection/` (and `@stingerloom/orm/introspection`).
Reads each dialect's catalog (`pg_catalog`, `INFORMATION_SCHEMA`, SQLite
`PRAGMA`s) into a dialect-neutral schema IR and generates entity source code
from it, in decorator or code-first style. The ORM column type for each
column is chosen by rendering candidates through the ORM's own column
definition builder, so anything the entity cannot recreate is flagged with a
`// NOTE:` comment. Output is round-trip stable: applying the generated
entities back to a fresh schema and re-introspecting reproduces the same files.

```typescript
type IntrospectionDialect = "mysql" | "postgres" | "sqlite";

interface GeneratedEntity {
  tableName: string;
  className: string;
  code: string;
  fileName: string;
  notes: string[];     // every // NOTE: in the file
}

interface IntrospectionGeneratorOptions {
  schema?: string;                                  // default: "public" (PostgreSQL)
  excludeTables?: string[];
  includeTables?: string[];                         // if set, only these are emitted
  codeBuilderOptions?: EntityCodeBuilderOptions;    // e.g. { importPath: "../orm" }
}

interface IntrospectionQueryFn {
  (sql: string | import("sql-template-tag").Sql): Promise<any>;
}

class IntrospectionGenerator {
  constructor(
    queryFn: IntrospectionQueryFn,
    dialect: IntrospectionDialect,
    options?: IntrospectionGeneratorOptions,
  );
  generate(): Promise<GeneratedEntity[]>;
  readSchema(): Promise<SchemaIR>;             // the selected tables as the schema IR
  readTable(table: string): Promise<TableIR>;
  discoverTables(): Promise<string[]>;
  /** @deprecated use readTable() */ getColumns(table: string): Promise<DbColumn[]>;
  /** @deprecated use readTable() */ getPrimaryKeys(table: string): Promise<string[]>;
  /** @deprecated use readTable() */ getForeignKeys(table: string): Promise<DbForeignKey[]>;
  /** @deprecated use readTable() */ getIndexes(table: string): Promise<DbIndex[]>;
}

// Convenience wrapper — connects via DatabaseClient, writes files to disk.
// Also drives the `npx stingerloom introspect` CLI command.
interface IntrospectionCliOptions {
  outputDir?: string;             // default: "./entities"
  schema?: string;
  includeTables?: string[];
  excludeTables?: string[];
  codeBuilderOptions?: EntityCodeBuilderOptions;
  dryRun?: boolean;
}

interface IntrospectionCliResult {
  writtenFiles: string[];
  entities: GeneratedEntity[];
}

function runIntrospect(
  dbOptions: DatabaseClientOptions,
  cliOptions?: IntrospectionCliOptions,
): Promise<IntrospectionCliResult>;

// Lower-level helpers (also re-exported)
class EntityCodeBuilder {
  constructor(options?: EntityCodeBuilderOptions);
  build(tableName: string, columns: DbColumn[],
        pks: string[], fks: DbForeignKey[],
        dialect: IntrospectionDialect,
        indexes?: DbIndex[]): string;
  emit(model: EntityModel): string;
  tableNameToClassName(tableName: string): string;
  classNameToFileName(className: string): string;
}

// The legacy type tables; the generator no longer consults toColumnType().
class IntrospectionTypeMapper {
  /** @deprecated */
  toColumnType(
    dbType: string,
    dialect: IntrospectionDialect,
    columnTypeFull?: string,
  ): ColumnType;
  toTsType(columnType: ColumnType): string;
  parseSqliteWidth(declaredType: string): number | null;
  parseSqlitePrecisionScale(declaredType: string): { precision: number; scale: number } | null;
}
```

## Errors

Every error the ORM throws is an `OrmError`. It carries a `code` from `OrmErrorCode`, a `suggestion` (a fix hint, or `null`) that is also appended to `message` as a trailing `Suggestion:` line, and a `cause` when it wraps another error. A statement that breaks a unique key or a foreign key fails with [`UniqueConstraintViolationError` or `ForeignKeyViolationError`](#constraint-violations); every other error a statement gets from the database (a NOT NULL or CHECK violation, a syntax error) reaches you as the driver threw it.

```typescript
try {
  await em.find(UnregisteredEntity);
} catch (e) {
  if (e instanceof OrmError) {
    console.error(e.code);       // "ORM_ENTITY_METADATA_NOT_FOUND"
    console.error(e.message);    // 'Entity metadata for "UnregisteredEntity" does not exist. …\nSuggestion: Decorate UnregisteredEntity with @Entity() …'
    console.error(e.suggestion); // 'Decorate UnregisteredEntity with @Entity() …' (the same hint, without the prefix)
  }
}
```

`ValidationError` additionally carries `actual` and `expected`. `actual` is the measured value: the length for `@MinLength` / `@MaxLength`, the value itself for `@Min` / `@Max`.

```typescript
try {
  await em.save(User, { name: "A" }); // @MinLength(2) fails
} catch (e) {
  if (e instanceof ValidationError) {
    console.error(e.message);  // 'name must be at least 2 characters long (actual: 1, expected: 2)\nSuggestion: Check the "name" field — it failed the "minLength" validation.'
    console.error(e.actual);   // 1
    console.error(e.expected); // 2
  }
}
```

`cause` holds the driver error behind `ORM_CONNECTION_FAILED`, `ORM_SCHEMA_SYNC_FAILED`, `ORM_QUERY_TIMEOUT`, `ORM_UNIQUE_VIOLATION`, `ORM_FK_VIOLATION` and `ORM_TRANSACTION_OUTCOME_UNKNOWN`, and the error that failed the transaction behind `ORM_TRANSACTION_ROLLBACK_FAILED`, `ORM_TRANSACTION_ROLLED_BACK` and a transaction's `ORM_CONNECTION_LOST`, so its own fields stay readable: `(e.cause as { code?: string }).code` is `"ECONNREFUSED"`, a PostgreSQL SQLSTATE such as `"28P01"`, or a MySQL code such as `"ER_BAD_DB_ERROR"` ([which failures fail `register()`](./configuration.md#what-counts-as-a-failed-attempt)).

| Error | Code | Thrown when |
|-------|------|-------------|
| `OrmError` | any | Base class; also thrown directly with codes that have no subclass |
| `ValidationError` | `ORM_VALIDATION_FAILED` | A validation decorator rejects a value (includes `actual` and `expected`) |
| `InvalidQueryError` | `ORM_INVALID_QUERY` | A query option names an unknown column or is malformed |
| `EntityNotFoundError` | `ORM_ENTITY_NOT_FOUND` | `findOneOrFail()` and similar find no row |
| `EntityMetadataNotFoundError` | `ORM_ENTITY_METADATA_NOT_FOUND` | The class is not an entity, or not registered on the connection |
| `PrimaryKeyNotFoundError` | `ORM_PRIMARY_KEY_NOT_FOUND` | The operation needs a primary key the entity does not declare |
| `DeleteWithoutConditionsError` | `ORM_DELETE_WITHOUT_CONDITIONS` | A delete runs with empty conditions, which would remove every row |
| `OptimisticLockError` | `ORM_OPTIMISTIC_LOCK_FAILED` | A `@Version` check finds the row changed |
| `AdvisoryLockError` | `ORM_ADVISORY_LOCK_FAILED` | The migration or seeder lock is not acquired within its timeout |
| `UnsupportedFeatureError` | `ORM_UNSUPPORTED_OPERATION` | The connected database version lacks a feature a DDL statement needs |
| `UniqueConstraintViolationError` | `ORM_UNIQUE_VIOLATION` | A statement would store a duplicate primary key or unique value; the driver error is `cause`. Also has `constraint`, `table`, `columns` |
| `ForeignKeyViolationError` | `ORM_FK_VIOLATION` | A row points at a missing parent, or a referenced parent is deleted or rekeyed; the driver error is `cause`. Also has `constraint`, `table` |
| `QueryTimeoutError` | `ORM_QUERY_TIMEOUT` | PostgreSQL or MySQL/MariaDB cancels a read that ran past `timeout` / `queryTimeout`; the driver error is `cause` |
| `DatabaseNotConnectedError` | `ORM_NOT_CONNECTED` | Nothing is registered under the connection name, e.g. a query before `register()`. Also a statement issued after its transaction ended ([Statements in parallel](./transactions.md#statements-in-parallel)) |
| `DatabaseConnectionFailedError` | `ORM_CONNECTION_FAILED` | A query cannot get a connection (server down, pool exhausted); the driver error is `cause`. Also has `status: 500` |
| `NotSupportedDatabaseTypeError` | `ORM_UNSUPPORTED_DATABASE` | `type` names a database the ORM has no driver for. Also has `status: 500` |
| `TransactionError` | `ORM_TRANSACTION_FAILED` | Deprecated: nothing in the ORM throws it, so `instanceof TransactionError` never matches. A rollback that fails is an `OrmError` with `ORM_TRANSACTION_ROLLBACK_FAILED`, or `ORM_CONNECTION_LOST` when the connection is gone |

`register()` reports a connection it cannot open as an `OrmError` with `ORM_CONNECTION_FAILED` too. `DatabaseConnectionFailedError` and `NotSupportedDatabaseTypeError` used to extend a separate `Exception` class and had no `code`; `Exception` is still exported, but no ORM error extends it.

`ORM_CONNECTION_LOST` reaches you two ways. A transaction whose connection the server closes throws it: the ROLLBACK cannot run, but the server has ended the transaction and nothing it wrote was committed, so running it again is the remedy. A pooled connection the server closes while no statement is running on it has no caller to reject, so that `OrmError` goes to the [`onConnectionError`](./configuration.md#connections-lost-after-startup) option, or to a warning in the log when the option is not set; the driver error is its `cause`.

`ORM_TRANSACTION_OUTCOME_UNKNOWN` means the connection was lost after COMMIT was sent and before its reply arrived. The server may have committed the transaction or may not, and the client has no way to tell, so running the transaction again could apply its changes twice. Check whether its changes are in the database first, or make it safe to repeat (an upsert, a unique key the second run would hit). The driver error is `cause`. A COMMIT the driver never sent, because the connection was already gone, did not commit: it fails with `ORM_CONNECTION_LOST`, like a transaction that lost its connection earlier.

`ORM_TRANSACTION_ROLLED_BACK` means that your code caught an error inside the transaction after which the database could not commit it. Nothing it wrote is stored, so it can run again. `cause` is the error of the statement that failed ([Errors Caught Inside a Transaction](./transactions.md#errors-caught-inside-a-transaction)).

### Constraint violations

A duplicate key and a broken foreign key fail with an `OrmError` on every database, from every write path: `save()`, the batch and upsert methods, the query builders, the write buffer's flush and raw `em.query()`. The message is the database's own, and the driver's error is `cause`, so code that matched its codes (`23505`, errno `1062`, `SQLITE_CONSTRAINT_UNIQUE`) finds them on `e.cause`. A deferred constraint that fails at COMMIT throws the same error from `em.transaction()`.

```typescript
try {
  await em.save(User, { email: "taken@example.com" });
} catch (e) {
  if (e instanceof UniqueConstraintViolationError) {
    e.code;       // "ORM_UNIQUE_VIOLATION"
    e.constraint; // "uq_users_email" (PostgreSQL, MySQL/MariaDB)
    e.columns;    // ["email"] (PostgreSQL, SQLite)
    e.cause;      // the driver's error: code "23505", errno 1062 or code "SQLITE_CONSTRAINT_UNIQUE"
  } else if (e instanceof ForeignKeyViolationError) {
    e.code;       // "ORM_FK_VIOLATION"
    e.table;      // the table that holds the foreign key (PostgreSQL, MySQL/MariaDB)
  }
}
```

The other fields hold what the database reports about the constraint, and are `undefined` where it reports nothing. `columns` and `table` are database names, not entity property names. For a foreign key, `table` is the table that holds the key, whichever side of the reference the statement wrote.

| Field | PostgreSQL | MySQL / MariaDB | SQLite |
|-------|------------|-----------------|--------|
| `UniqueConstraintViolationError.constraint` | Constraint or index name | Key name (`PRIMARY` for the primary key) | Only for an index over expressions |
| `UniqueConstraintViolationError.table` | Yes | MySQL 8.0.19+ only | Yes |
| `UniqueConstraintViolationError.columns` | Yes (an expression key as its text) | No | Yes |
| `ForeignKeyViolationError.constraint` | Yes | Yes | No |
| `ForeignKeyViolationError.table` | Yes | Yes | No |

A NOT NULL or CHECK violation is not mapped: it reaches you as the driver's error.

Earlier versions let these violations through as the driver's errors and never produced `OrmErrorCode.UNIQUE_VIOLATION` / `FK_VIOLATION`. They also reported a COMMIT that failed on PostgreSQL or MySQL/MariaDB (a deferred constraint, a serialization failure) as `ORM_TRANSACTION_ROLLBACK_FAILED` from `em.transaction()`, and as a connection error from a `@Transactional` method; both now fail with the COMMIT's own error, and the rollback runs as for any other failure.

### OrmErrorCode

```typescript
enum OrmErrorCode {
  // Connection
  CONNECTION_FAILED = "ORM_CONNECTION_FAILED",
  NOT_CONNECTED = "ORM_NOT_CONNECTED",
  CONNECTION_LOST = "ORM_CONNECTION_LOST",
  UNSUPPORTED_DATABASE = "ORM_UNSUPPORTED_DATABASE",
  // Entity
  ENTITY_NOT_FOUND = "ORM_ENTITY_NOT_FOUND",
  ENTITY_METADATA_NOT_FOUND = "ORM_ENTITY_METADATA_NOT_FOUND",
  PRIMARY_KEY_NOT_FOUND = "ORM_PRIMARY_KEY_NOT_FOUND",
  // Query
  INVALID_QUERY = "ORM_INVALID_QUERY",
  DELETE_WITHOUT_CONDITIONS = "ORM_DELETE_WITHOUT_CONDITIONS",
  QUERY_TIMEOUT = "ORM_QUERY_TIMEOUT",
  QUERY_ERROR = "ORM_INVALID_QUERY", // deprecated: the value of INVALID_QUERY
  BIGINT_PRECISION_LOSS = "ORM_BIGINT_PRECISION_LOSS",
  DECIMAL_PRECISION_LOSS = "ORM_DECIMAL_PRECISION_LOSS",
  MISSING_REQUIRED_COLUMNS = "ORM_MISSING_REQUIRED_COLUMNS",
  MISSING_PLACEHOLDER = "ORM_MISSING_PLACEHOLDER",
  // Transaction
  TRANSACTION_FAILED = "ORM_TRANSACTION_FAILED", // deprecated: never reported
  TRANSACTION_ROLLBACK_FAILED = "ORM_TRANSACTION_ROLLBACK_FAILED",
  TRANSACTION_OUTCOME_UNKNOWN = "ORM_TRANSACTION_OUTCOME_UNKNOWN",
  TRANSACTION_ROLLED_BACK = "ORM_TRANSACTION_ROLLED_BACK",
  INVALID_SAVEPOINT_NAME = "ORM_INVALID_SAVEPOINT_NAME",
  // Locking
  ADVISORY_LOCK_FAILED = "ORM_ADVISORY_LOCK_FAILED",
  OPTIMISTIC_LOCK_FAILED = "ORM_OPTIMISTIC_LOCK_FAILED",
  // Migration: passed to a MigrationRunner "error" listener, never thrown
  MIGRATION_NOT_FOUND = "ORM_MIGRATION_NOT_FOUND",
  // Validation
  VALIDATION_FAILED = "ORM_VALIDATION_FAILED",
  VALIDATION_ERROR = "ORM_VALIDATION_FAILED", // deprecated: the value of VALIDATION_FAILED
  // Constraint violations: UniqueConstraintViolationError / ForeignKeyViolationError
  UNIQUE_VIOLATION = "ORM_UNIQUE_VIOLATION",
  FK_VIOLATION = "ORM_FK_VIOLATION",
  // Unsupported operation
  UNSUPPORTED_OPERATION = "ORM_UNSUPPORTED_OPERATION",
  // Configuration, entity loading and optional dependencies
  INVALID_CONFIG = "ORM_INVALID_CONFIG",
  ENTITY_GLOB_NO_MATCH = "ORM_ENTITY_GLOB_NO_MATCH",
  ENTITY_GLOB_LOAD_FAILED = "ORM_ENTITY_GLOB_LOAD_FAILED",
  MISSING_DEPENDENCY = "ORM_MISSING_DEPENDENCY",
  // Plugins
  PLUGIN_DEPENDENCY_MISSING = "ORM_PLUGIN_DEPENDENCY_MISSING",
  PLUGIN_CONFLICT = "ORM_PLUGIN_CONFLICT",
  BUFFER_NOT_INSTALLED = "ORM_BUFFER_NOT_INSTALLED",
  BUFFER_NOT_TRACKED = "ORM_BUFFER_NOT_TRACKED",
  BUFFER_IDENTITY_CONFLICT = "ORM_BUFFER_IDENTITY_CONFLICT",
  // Schema
  SCHEMA_ERROR = "ORM_SCHEMA_ERROR",
  SCHEMA_SYNC_FAILED = "ORM_SCHEMA_SYNC_FAILED",
  SCHEMA_SYNC_DESTRUCTIVE_CHANGE = "ORM_SCHEMA_SYNC_DESTRUCTIVE_CHANGE",
  // Multi-tenancy
  MISSING_TENANT_CONTEXT = "ORM_MISSING_TENANT_CONTEXT",
  TENANT_MISMATCH = "ORM_TENANT_MISMATCH",
  CROSS_TENANT_TRANSACTION = "ORM_CROSS_TENANT_TRANSACTION",
  TENANT_RESOLVER_MISSING = "ORM_TENANT_RESOLVER_MISSING",
}
```

`QUERY_ERROR` and `VALIDATION_ERROR` are deprecated aliases. Each has the value of the code it duplicated, `INVALID_QUERY` and `VALIDATION_FAILED`, so a check against either name matches the same errors, and `VALIDATION_FAILED` comes only from `ValidationError`.

Earlier versions gave these concepts two codes each:

- `"ORM_QUERY_ERROR"` came from an `em.query(shape)` result that lacks a declared column, a `getRawMany()` coercion that fails, an invalid ORDER BY direction, and a write whose rows cannot be read back. They report `"ORM_INVALID_QUERY"` now, and a check against `OrmErrorCode.QUERY_ERROR` still matches them.
- `"ORM_VALIDATION_ERROR"` came from schema checks: a `@ComputedColumn` builder that returns something it cannot render, an invalid `@FullTextIndex` language, and a null byte in an enum value or another DDL literal. They report `"ORM_SCHEMA_ERROR"` now, so a check against `OrmErrorCode.VALIDATION_ERROR` matches `ValidationError` instead.
- A `replication` option without `master` or `slaves` reports `"ORM_INVALID_CONFIG"`, not `"ORM_VALIDATION_FAILED"`.

Code that compares `e.code` with one of the old strings needs the new one.

## EntitySchema (Decorator-Free Entity Definition)

[Usage ->](./entities.md#defining-entities-without-decorators-entityschema) · [Full decorator → alternative map ->](./decorator-free.md)

```typescript
import { EntitySchema, EntitySchemaOptions, ColumnSchemaDef } from "@stingerloom/orm";

const schema = new EntitySchema<T>(options: EntitySchemaOptions<T>);
```

### EntitySchemaOptions\<T\>

```typescript
interface EntitySchemaOptions<T> {
  target: ClazzType<T>;                                    // Entity class
  tableName?: string;                                      // Table name (defaults to snake_case of class name)
  schema?: string;                                         // PostgreSQL schema the table is pinned to (@Entity({ schema }) equivalent)
  columns: { [K in keyof T]?: ColumnSchemaDef };           // Column definitions
  computedColumns?: { [K in keyof T]?: ComputedColumnOption };  // @ComputedColumn equivalents
  relations?: { [K in keyof T]?: RelationSchemaDef };      // Relation definitions
  uniqueIndexes?: { columns: string[]; name?: string }[];  // Composite unique indexes
  indexes?: { columns: string[]; name?: string; options?: AdvancedIndexOptions }[];  // Composite non-unique indexes
  fullTextIndexes?: { columns: string[]; name?: string; language?: string }[];  // @FullTextIndex equivalents
  nonTenant?: boolean;                                     // @NonTenantEntity equivalent
  hooks?: Partial<Record<HookEvent, Extract<keyof T, string>>>;  // Lifecycle hooks

  // Inheritance mapping (replaces @Inheritance, @DiscriminatorColumn, @DiscriminatorValue)
  inheritance?: InheritanceSchemaDef;                      // Root entity: strategy declaration
  discriminatorColumn?: DiscriminatorColumnSchemaDef;      // Root entity: discriminator column config
  discriminatorValue?: string;                             // Child entity: discriminator value
}

interface InheritanceSchemaDef {
  strategy: "SINGLE_TABLE" | "JOINED" | "TABLE_PER_CLASS";
}

interface DiscriminatorColumnSchemaDef {
  name?: string;           // Default: "dtype"
  type?: KnownColumnType;  // Default: "varchar"
  length?: number;         // Default: 31
}
```

### ColumnSchemaDef

```typescript
interface ColumnSchemaDef {
  type: ColumnType;
  primary?: boolean;
  autoIncrement?: boolean;
  length?: number;
  nullable?: boolean;
  default?: string | number | boolean | null;
  precision?: number;
  scale?: number;
  enumValues?: string[];
  enumName?: string;
  name?: string;
  renamedFrom?: string;                       // old DB column name (rename hint)
  transform?: (raw: unknown) => any;          // @deprecated — use transformer
  transformer?: ColumnTransformer;            // @Column({ transformer }) — bidirectional
  generationStrategy?: "increment" | "uuid" | "uuid-v7";  // @PrimaryGeneratedColumn(strategy)
  arrayElementType?: ColumnType;              // element type of an "array" column on PostgreSQL
  bigintMode?: "number" | "string" | "bigint"; // what a "bigint" column reads as
  decimalMode?: "number" | "string";          // what a "decimal" column reads as
  jsonIndex?: JsonIndexOptions;               // @JsonIndex() on this column
  tenant?: boolean;                           // @TenantColumn() — marks the tenant discriminator

  // Special column flags
  index?: boolean;              // Equivalent to @Index()
  createTimestamp?: boolean;     // Equivalent to @CreateTimestamp()
  updateTimestamp?: boolean;     // Equivalent to @UpdateTimestamp()
  deletedAt?: boolean;           // Equivalent to @DeletedAt()
  version?: boolean;             // Equivalent to @Version()

  // Inline validation
  validation?: ValidationDef[];
}

interface ValidationDef {
  constraint: "notNull" | "minLength" | "maxLength" | "min" | "max";
  value?: number;
  message?: string;
}
```

### RelationSchemaDef

```typescript
type RelationSchemaDef =
  | { kind: "manyToOne"; target: () => ClazzType; joinColumn?: string; references?: string; eager?: boolean; cascade?: CascadeOption; lazy?: boolean; onDelete?: ReferentialAction; onUpdate?: ReferentialAction; createForeignKeyConstraints?: boolean; relationColumn?: RelationColumnOption | RelationColumnOption[] }
  | { kind: "oneToMany"; target: () => ClazzType; mappedBy: string; cascade?: CascadeOption }
  | { kind: "oneToOne"; target: () => ClazzType; joinColumn?: string; inverseSide?: string; eager?: boolean; cascade?: CascadeOption; onDelete?: ReferentialAction; onUpdate?: ReferentialAction; createForeignKeyConstraints?: boolean; unique?: boolean; relationColumn?: RelationColumnOption | RelationColumnOption[] }
  | { kind: "manyToMany"; target: () => ClazzType; joinTable?: JoinTableOption; mappedBy?: string; cascade?: CascadeOption };
```

> `relationColumn` carries explicit FK column metadata (`name`, `type`, `nullable`, `referencedColumn`) — the `@RelationColumn()` equivalent. See the [Decorator-Free Guide](./decorator-free.md#foreign-key-columns-relationcolumn).

## defineRow (Typed Raw Rows)

[Usage ->](./row-shapes.md)

```typescript
import { defineRow, t, InferRow, isRowShape } from "@stingerloom/orm";

const shape = defineRow(columns: Record<string, ColumnBuilder<any>>, options?: { name?: string });
type Row = InferRow<typeof shape>;
const rows: Row[] = await em.query(shape)`SELECT ...`;
```

| Export | Description |
|--------|-------------|
| `defineRow(columns, options?)` | Builds a frozen `RowShape` from `t` column builders. Registers nothing; relation and computed builders throw `SCHEMA_ERROR` |
| `InferRow<S>` | Row type of a shape |
| `InferRowColumns<Cols>` | Row type of a column map |
| `RowShape<Row>` / `RowColumns` / `RowQuery<Row>` / `DefineRowOptions` | Supporting types (`RowQuery` is the tagged runner `em.query(shape)` returns) |
| `isRowShape(value)` | Type guard for a shape |

## Utilities

| Export | Description |
|--------|-------------|
| `ClazzType<T>` | `new (...args: any[]) => T` |
| `FindResult<T, S, R, W>` | Each entity a read returns, narrowed by its `select` (S), `relations` (R) and `withCount` (W): the selected properties, loaded relations, written counts and methods. A `relations` entry with a `select` narrows that relation. Anything else is `T` |
| `SelectFindOption<T, S, R, W>` / `RelationsFindOption<T, R>` | The option shapes the read methods narrow on: `FindOption<T>` with a `select`, or with an object-form `relations` |
| `EntityResult<T>` | **Deprecated** — was `T \| T[]`, replaced by `T[]` for `find()` and `T` for `save()` |
| `DeepPartial<T>` | Deep partial type |
| `Relation<T>` | Identity wrapper for single-valued relation properties — erases `design:type` to `Object` so mutually-referencing entities load under ESM (see [Relations](./relations.md)) |
| `WhereClause<T>` | Typed WHERE conditions — column equality plus operators (`gt`, `in`, `like`, …) and `AND` / `OR` / `NOT` |
| `RawQueryBuilderFactory` | Query builder factory |
| `MetadataContext` | AsyncLocalStorage-based tenant context |
| `Logger` | Internal logging utility |
