/* eslint-disable @typescript-eslint/no-explicit-any */
import { ColumnType, ColumnTransformer } from "../decorators/Column";
import type { BigintMode } from "../core/BigintColumnTransformer";
import type { DecimalMode } from "../core/DecimalColumnTransformer";
import { GenerationStrategy } from "../decorators/PrimaryGeneratedColumn";
import { JsonIndexOptions } from "../decorators/JsonIndex";
import { JoinTableOption } from "../decorators/ManyToMany";
import { RelationColumnOption } from "../decorators/RelationColumn";
import { ComputedColumnOption } from "../decorators/ComputedColumn";
import { CascadeOption } from "../types/CascadeType";
import { ReferentialAction } from "../types/ReferentialAction";
import { ClazzType } from "../utils/types";
import {
  ColumnSchemaDef,
  RelationSchemaDef,
  ValidationDef,
} from "./EntitySchemaTypes";

/**
 * Discriminates a builder as a stored column, a relation, or a DB-computed
 * column. Used only at the type level by {@link InferEntity} to decide which
 * fields are required (columns/computed) and which are optional (relations).
 */
export type BuilderKind = "column" | "relation" | "computed";

/**
 * Common base for every fluent field builder produced by {@link t}.
 *
 * The two phantom members carry type information only — they are declared with
 * `declare` so they never exist at runtime. `__infer` holds the inferred
 * TypeScript type of the field (e.g. `number`, `string | null`, `Post[]`), and
 * `__kind` lets `InferEntity` tell relations apart from columns.
 */
export abstract class SchemaBuilder<TInfer, TKind extends BuilderKind> {
  /** Phantom: inferred TS type of this field. Absent at runtime. */
  declare readonly __infer: TInfer;
  /** Phantom: column vs. relation vs. computed discriminator. Absent at runtime. */
  declare readonly __kind: TKind;
}

/**
 * `U`, plus `null` when the builder's type `T` already admits it (a
 * `nullable()` or `deletedAt()` earlier in the chain). An `unknown` / `any`
 * column (untyped `t.json()`) says nothing about nullability, so it adds none.
 */
type KeepNullable<T, U> = unknown extends T
  ? U
  : null extends T
    ? U | null
    : U;

/**
 * Fluent builder for a stored column. Every modifier returns a new builder so
 * the inferred type can change (`nullable()` widens `T` to `T | null`) while
 * keeping the chain immutable.
 */
export class ColumnBuilder<TInfer> extends SchemaBuilder<TInfer, "column"> {
  /** @internal Resolved {@link ColumnSchemaDef} passed to `EntitySchema`. */
  readonly _def: ColumnSchemaDef;
  /** @internal Set by {@link unique}; `defineEntity` lifts it to a unique index. */
  _unique = false;
  /** @internal Optional name for the `unique()` index. */
  _uniqueName?: string;

  constructor(def: ColumnSchemaDef) {
    super();
    this._def = def;
  }

  private with<U = TInfer>(patch: Partial<ColumnSchemaDef>): ColumnBuilder<U> {
    const next = new ColumnBuilder<U>({ ...this._def, ...patch });
    next._unique = this._unique;
    next._uniqueName = this._uniqueName;
    return next;
  }

  /** Marks the column as (part of) the primary key. */
  primary(): ColumnBuilder<TInfer> {
    return this.with({ primary: true });
  }

  /**
   * Database-generated primary key. `"increment"` → auto-increment,
   * `"uuid"` / `"uuid-v7"` → generated UUID. Pair with {@link primary}.
   */
  generated(strategy: GenerationStrategy = "increment"): ColumnBuilder<TInfer> {
    if (strategy === "increment") {
      return this.with({ autoIncrement: true });
    }
    return this.with({ generationStrategy: strategy });
  }

  /** Allows `NULL`; widens the inferred type to `TInfer | null`. */
  nullable(): ColumnBuilder<TInfer | null> {
    return this.with<TInfer | null>({ nullable: true });
  }

  /** Adds a single-column unique index (lifted to `uniqueIndexes`). */
  unique(name?: string): ColumnBuilder<TInfer> {
    const next = this.with({});
    next._unique = true;
    next._uniqueName = name;
    return next;
  }

  /** Adds a single-column non-unique index. */
  index(): ColumnBuilder<TInfer> {
    return this.with({ index: true });
  }

  /** Sets the column default value. */
  default(value: string | number | boolean | null): ColumnBuilder<TInfer> {
    return this.with({ default: value });
  }

  /** Overrides the database column name (defaults to the property key). */
  name(dbName: string): ColumnBuilder<TInfer> {
    return this.with({ name: dbName });
  }

  /** Sets the column length (e.g. `varchar(length)`). */
  length(value: number): ColumnBuilder<TInfer> {
    return this.with({ length: value });
  }

  /** Sets numeric precision. */
  precision(value: number): ColumnBuilder<TInfer> {
    return this.with({ precision: value });
  }

  /** Sets numeric scale. */
  scale(value: number): ColumnBuilder<TInfer> {
    return this.with({ scale: value });
  }

  /** Names the PostgreSQL `ENUM` type (only meaningful for enum columns). */
  enumName(value: string): ColumnBuilder<TInfer> {
    return this.with({ enumName: value });
  }

  /**
   * Names the column this one was renamed from, so schema synchronization
   * applies a `RENAME COLUMN` instead of reporting a drop + add.
   */
  renamedFrom(oldColumnName: string): ColumnBuilder<TInfer> {
    return this.with({ renamedFrom: oldColumnName });
  }

  /**
   * Bidirectional value transformer (decorator-free `@Column({ transformer })`).
   *
   * The field takes the transformer's entity-side type `U` — the return of
   * `from`, the parameter of `to` — so a value object or a date-library type
   * replaces the column's own type in `InferEntity`. A transformer that infers
   * nothing keeps the column's type. A column that is already nullable stays
   * nullable, since NULL reads as `null` without calling `from`. `to` is
   * called with `null` for a null property, so accept it there.
   */
  // `NoInfer` keeps the `defineEntity` column map's contextual type
  // (`SchemaBuilder<any, any>`) from inferring `U` as `any` when the
  // transformer itself gives no candidate.
  transformer<U = TInfer>(
    transformer: ColumnTransformer<U>,
  ): ColumnBuilder<NoInfer<KeepNullable<TInfer, U>>> {
    return this.with<KeepNullable<TInfer, U>>({ transformer });
  }

  /** Declares a JSON/JSONB expression index over this column. */
  jsonIndex(options: JsonIndexOptions): ColumnBuilder<TInfer> {
    return this.with({ jsonIndex: options });
  }

  /** Inline validation constraints (decorator-free `@Validation`). */
  validate(rules: ValidationDef[]): ColumnBuilder<TInfer> {
    return this.with({ validation: rules });
  }

  /** Auto-set on INSERT (decorator-free `@CreateTimestamp`). */
  createTimestamp(): ColumnBuilder<TInfer> {
    return this.with({ createTimestamp: true });
  }

  /** Auto-set on INSERT/UPDATE (decorator-free `@UpdateTimestamp`). */
  updateTimestamp(): ColumnBuilder<TInfer> {
    return this.with({ updateTimestamp: true });
  }

  /** Soft-delete marker; implies nullable (decorator-free `@DeletedAt`). */
  deletedAt(): ColumnBuilder<TInfer | null> {
    return this.with<TInfer | null>({ deletedAt: true, nullable: true });
  }

  /** Optimistic-locking version column (decorator-free `@Version`). */
  version(): ColumnBuilder<TInfer> {
    return this.with({ version: true });
  }

  /** Marks this column as the tenant discriminator (decorator-free `@TenantColumn`). */
  tenant(): ColumnBuilder<TInfer> {
    return this.with({ tenant: true });
  }
}

/** Builder for a relation field. Carries the resolved {@link RelationSchemaDef}. */
export class RelationBuilder<TInfer> extends SchemaBuilder<TInfer, "relation"> {
  /** @internal */ readonly _def: RelationSchemaDef;
  constructor(def: RelationSchemaDef) {
    super();
    this._def = def;
  }
}

/** Builder for a database-computed column (decorator-free `@ComputedColumn`). */
export class ComputedBuilder<TInfer> extends SchemaBuilder<TInfer, "computed"> {
  /** @internal */ readonly _def: ComputedColumnOption;
  constructor(def: ComputedColumnOption) {
    super();
    this._def = def;
  }
}

/**
 * Loose entity-class reference for relation target thunks.
 *
 * Used to break the inference cycle when two `defineEntity` entities reference
 * each other: annotate the thunk's return type on one side of the cycle and
 * pass the related row type explicitly, so neither entity's type depends on
 * inferring the other's initializer.
 *
 * @example
 * ```ts
 * export const Author = defineEntity("authors", {
 *   id:    t.int().primary().generated(),
 *   posts: t.oneToMany<Post>((): AnyEntityClass => Post, "author"),
 * });
 * export const Post = defineEntity("posts", {
 *   id:     t.int().primary().generated(),
 *   author: t.manyToOne(() => Author, { joinColumn: "author_id" }),
 * });
 * export interface Author extends InferEntity<typeof Author> {}
 * export interface Post extends InferEntity<typeof Post> {}
 * ```
 */
export type AnyEntityClass = ClazzType;

/**
 * Row type of a relation field: the explicitly supplied shape `S` when given
 * (mutual-reference form), otherwise the instance type of the inferred target
 * class `C`.
 */
export type RelatedRow<S, C extends ClazzType> = [S] extends [never]
  ? InstanceType<C>
  : S;

/** Options for {@link t.manyToOne}. Mirrors `ManyToOneRelationDef` minus `kind`/`target`. */
export interface ManyToOneBuilderOptions {
  joinColumn?: string;
  references?: string;
  eager?: boolean;
  cascade?: CascadeOption;
  lazy?: boolean;
  onDelete?: ReferentialAction;
  onUpdate?: ReferentialAction;
  createForeignKeyConstraints?: boolean;
  relationColumn?: RelationColumnOption | readonly RelationColumnOption[];
}

/** Options for {@link t.oneToOne}. Mirrors `OneToOneRelationDef` minus `kind`/`target`. */
export interface OneToOneBuilderOptions {
  joinColumn?: string;
  inverseSide?: string;
  eager?: boolean;
  cascade?: CascadeOption;
  onDelete?: ReferentialAction;
  onUpdate?: ReferentialAction;
  createForeignKeyConstraints?: boolean;
  /** See `OneToOneRelationDef.unique`. @default true */
  unique?: boolean;
  relationColumn?: RelationColumnOption | readonly RelationColumnOption[];
}

/** Options for {@link t.manyToMany}. Mirrors `ManyToManyRelationDef` minus `kind`/`target`. */
export interface ManyToManyBuilderOptions {
  joinTable?: JoinTableOption;
  mappedBy?: string;
  cascade?: CascadeOption;
}

function column<T>(def: ColumnSchemaDef): ColumnBuilder<T> {
  return new ColumnBuilder<T>(def);
}

/** Options for {@link t.bigint}. */
export interface BigintBuilderOptions<M extends BigintMode = BigintMode> {
  /**
   * Entity-side representation — see `ColumnSchemaDef.bigintMode`. The
   * inferred TypeScript type follows: `"number"` (default) → `number`,
   * `"string"` → `string`, `"bigint"` → `bigint`.
   */
  mode?: M;
}

type BigintInfer<M extends BigintMode> = M extends "string"
  ? string
  : M extends "bigint"
    ? bigint
    : number;

function bigintColumn(): ColumnBuilder<number>;
function bigintColumn<M extends BigintMode>(
  options: BigintBuilderOptions<M>,
): ColumnBuilder<BigintInfer<M>>;
function bigintColumn(options?: BigintBuilderOptions): ColumnBuilder<unknown> {
  return column<unknown>({
    type: "bigint",
    ...(options?.mode != null ? { bigintMode: options.mode } : {}),
  });
}

/** Options for {@link t.decimal}. */
export interface DecimalBuilderOptions<M extends DecimalMode = DecimalMode> {
  /**
   * Entity-side representation — see `ColumnSchemaDef.decimalMode`. The
   * inferred TypeScript type follows: `"number"` (default) → `number`,
   * `"string"` → `string`.
   */
  mode?: M;
}

type DecimalInfer<M extends DecimalMode> = M extends "string" ? string : number;

function decimalColumn(precision?: number, scale?: number): ColumnBuilder<number>;
function decimalColumn<M extends DecimalMode>(
  precision: number | undefined,
  scale: number | undefined,
  options: DecimalBuilderOptions<M>,
): ColumnBuilder<DecimalInfer<M>>;
function decimalColumn(
  precision?: number,
  scale?: number,
  options?: DecimalBuilderOptions,
): ColumnBuilder<unknown> {
  return column<unknown>({
    type: "decimal",
    ...(precision != null ? { precision } : {}),
    ...(scale != null ? { scale } : {}),
    ...(options?.mode != null ? { decimalMode: options.mode } : {}),
  });
}

/**
 * Fluent, type-carrying field builders for {@link defineEntity}.
 *
 * Each factory fixes the inferred TypeScript type of the field, so the entity
 * row type can be recovered with `InferEntity<typeof MyEntity>` — no separate
 * class or interface required.
 *
 * @example
 * ```ts
 * export const User = defineEntity("users", {
 *   id:    t.int().primary().generated(),
 *   email: t.varchar(255).unique(),
 *   name:  t.varchar(255).nullable(),
 *   role:  t.enum(["admin", "user"]).default("user"),
 *   posts: t.oneToMany(() => Post, "author"),
 * });
 * export type User = InferEntity<typeof User>;
 * // { id: number; email: string; name: string | null; role: "admin" | "user"; posts?: Post[] }
 * ```
 */
export const t = {
  // ── numeric ──────────────────────────────────────────────────────────────
  int: () => column<number>({ type: "int" }),
  integer: () => column<number>({ type: "int" }),
  bigint: bigintColumn,
  float: () => column<number>({ type: "float" }),
  double: () => column<number>({ type: "double" }),
  number: () => column<number>({ type: "number" }),
  decimal: decimalColumn,

  // ── string ───────────────────────────────────────────────────────────────
  varchar: (length?: number) =>
    column<string>({ type: "varchar", ...(length != null ? { length } : {}) }),
  char: (length?: number) =>
    column<string>({ type: "char", ...(length != null ? { length } : {}) }),
  text: () => column<string>({ type: "text" }),
  longtext: () => column<string>({ type: "longtext" }),
  uuid: () => column<string>({ type: "uuid" }),

  // ── boolean ──────────────────────────────────────────────────────────────
  boolean: () => column<boolean>({ type: "boolean" }),

  // ── temporal ─────────────────────────────────────────────────────────────
  datetime: () => column<Date>({ type: "datetime" }),
  timestamp: () => column<Date>({ type: "timestamp" }),
  timestamptz: () => column<Date>({ type: "timestamptz" }),
  date: () => column<Date>({ type: "date" }),

  // ── binary ───────────────────────────────────────────────────────────────
  blob: () => column<Buffer>({ type: "blob" }),

  // ── structured ───────────────────────────────────────────────────────────
  json: <T = unknown>() => column<T>({ type: "json" }),
  jsonb: <T = unknown>() => column<T>({ type: "jsonb" }),
  array: <T = unknown>(elementType?: ColumnType) =>
    column<T[]>({ type: "array", arrayElementType: elementType }),
  enum: <const E extends string>(values: readonly E[]) =>
    column<E>({ type: "enum", enumValues: values as unknown as string[] }),

  // ── relations ────────────────────────────────────────────────────────────
  // Each factory takes an optional leading shape param `S` for the
  // mutual-reference form (`t.manyToOne<Author>((): AnyEntityClass => Author)`);
  // without it, the row type is inferred from the target thunk as before.
  // `NoInfer` keeps the contextual type of the surrounding `defineEntity`
  // column map (`SchemaBuilder<any, any>`) from polluting `S` with `any`.
  manyToOne: <S = never, C extends ClazzType = ClazzType>(
    target: () => C,
    options?: ManyToOneBuilderOptions,
  ) =>
    new RelationBuilder<NoInfer<RelatedRow<S, C>>>({
      kind: "manyToOne",
      target,
      ...options,
    }),

  oneToMany: <S = never, C extends ClazzType = ClazzType>(
    target: () => C,
    // With an explicit `S` the target's keys cannot be probed without
    // re-entering the inference cycle, so that form accepts a plain string.
    mappedBy: NoInfer<
      [S] extends [never]
        ? (keyof InstanceType<C> & string) | (string & {})
        : string
    >,
    options?: { cascade?: CascadeOption },
  ) =>
    new RelationBuilder<NoInfer<RelatedRow<S, C>[]>>({
      kind: "oneToMany",
      target,
      mappedBy: mappedBy as string,
      ...options,
    }),

  oneToOne: <S = never, C extends ClazzType = ClazzType>(
    target: () => C,
    options?: OneToOneBuilderOptions,
  ) =>
    new RelationBuilder<NoInfer<RelatedRow<S, C>>>({
      kind: "oneToOne",
      target,
      ...options,
    }),

  manyToMany: <S = never, C extends ClazzType = ClazzType>(
    target: () => C,
    options?: ManyToManyBuilderOptions,
  ) =>
    new RelationBuilder<NoInfer<RelatedRow<S, C>[]>>({
      kind: "manyToMany",
      target,
      ...options,
    }),

  // ── computed ─────────────────────────────────────────────────────────────
  computed: <T = unknown>(
    expression: ComputedColumnOption["expression"],
    options?: {
      stored?: boolean;
      type?: ColumnType;
      length?: number;
      nullable?: boolean;
    },
  ) => new ComputedBuilder<T>({ expression, ...options }),
};

/** The shape of the {@link t} builder namespace. */
export type ColumnTypes = typeof t;
