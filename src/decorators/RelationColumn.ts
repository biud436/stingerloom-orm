import { ClazzType } from "../utils";
import { ColumnType } from "./Column";
import { OrmError } from "../errors/OrmError";
import { OrmErrorCode } from "../errors/OrmErrorCode";

export const RELATION_COLUMN_TOKEN = Symbol.for("STG_RELATION_COLUMN");

/**
 * Options for the @RelationColumn decorator.
 *
 * Attach to a @ManyToOne / @OneToOne property to declare the FK column's
 * name, type, nullable flag, and so on. A list of options declares a
 * foreign key over several columns, one entry per column (see
 * {@link RelationColumn}).
 */
export type RelationColumnOption = {
  /** FK column name. Inferred as `{propertyName}Id` when omitted (logged as warn). */
  name?: string;
  /**
   * FK column type. When omitted, that of the column it references: the
   * target PK or `referencedColumn`. The join column of an enum or array
   * column needs a `@Column` of its own.
   */
  type?: ColumnType;
  /** Nullable flag. Defaults to true. */
  nullable?: boolean;
  /**
   * Referenced column on the target table. Defaults to the target PK.
   * `@ManyToOne` only: `register()` rejects a `@OneToOne` naming any column
   * but the target's primary key, which a one-to-one always references.
   */
  referencedColumn?: string;
};

/**
 * One column of a foreign key over several columns: its name on the owning
 * table and the target column it holds.
 *
 * @internal Package-internal — not a public API.
 */
export type RelationColumnPart = {
  name: string;
  type?: ColumnType;
  nullable?: boolean;
  /** The target column, by DB column name or property, as declared. */
  referencedColumn: string;
};

/**
 * A resolved FK column of a `@ManyToOne` / owning `@OneToOne`: its name on
 * the owning table and the target column it holds (DB column name). The
 * referenced column is unset for a single-column key that references the
 * target's primary key.
 *
 * @internal Package-internal — not a public API.
 */
export type JoinColumnRef = {
  name: string;
  referencedColumn?: string;
};

/**
 * The resolved FK columns of a relation: its `joinColumns` when the resolver
 * set them, otherwise its one `joinColumn` (with `references`), otherwise
 * none — the inverse side of a `@OneToOne`, or a relation whose column was
 * not found.
 *
 * @internal Package-internal — not a public API.
 */
export function relationJoinColumns(rel: {
  joinColumn?: string;
  references?: string;
  joinColumns?: readonly JoinColumnRef[];
}): readonly JoinColumnRef[] {
  if (rel.joinColumns && rel.joinColumns.length > 0) return rel.joinColumns;
  if (rel.joinColumn) return [{ name: rel.joinColumn, referencedColumn: rel.references }];
  return [];
}

export type RelationColumnMetadata = {
  target: ClazzType<unknown>;
  /** Relation property name (e.g., "author"). */
  propertyKey: string;
  /** Explicit FK column name. */
  name?: string;
  /** FK column type. */
  type?: ColumnType;
  /** Nullable flag. */
  nullable?: boolean;
  /** Referenced column on the target table. */
  referencedColumn?: string;
  /**
   * The columns of a foreign key over two or more columns, in declaration
   * order. When present, `name`, `type`, `nullable` and `referencedColumn`
   * are unset: each column carries its own.
   *
   * @internal Package-internal — not a public API.
   */
  columns?: RelationColumnPart[];
};

/**
 * The FK column names a `@RelationColumn` declares: each column of a key
 * over several columns, otherwise its one name (`${propertyKey}Id` when
 * unnamed).
 *
 * @internal Package-internal — not a public API.
 */
export function relationColumnNames(rc: RelationColumnMetadata): string[] {
  if (rc.columns) return rc.columns.map((part) => part.name);
  return [rc.name ?? `${rc.propertyKey}Id`];
}

/**
 * The metadata a list of column options declares: a one-entry list is the
 * single-column form; two or more name a key over several columns, where
 * every entry needs its own `name` and `referencedColumn`, and neither may
 * repeat.
 */
function compositeMetadata(
  cls: ClazzType<unknown>,
  propertyKey: string,
  options: readonly RelationColumnOption[],
): Omit<RelationColumnMetadata, "target" | "propertyKey"> {
  const at = `@RelationColumn on ${cls.name}.${propertyKey}`;
  if (options.length === 0) {
    throw new OrmError(
      OrmErrorCode.SCHEMA_ERROR,
      `${at} received an empty list of columns.`,
      "Pass one column option, or one per column of the foreign key.",
    );
  }
  if (options.length === 1) {
    const [only] = options;
    return {
      name: only?.name,
      type: only?.type,
      nullable: only?.nullable,
      referencedColumn: only?.referencedColumn,
    };
  }
  const problems: string[] = [];
  options.forEach((option, index) => {
    if (typeof option?.name !== "string" || option.name.length === 0) {
      problems.push(`entry ${index} has no name`);
    }
    if (typeof option?.referencedColumn !== "string" || option.referencedColumn.length === 0) {
      problems.push(`entry ${index} has no referencedColumn`);
    }
  });
  const repeated = (values: Array<string | undefined>) =>
    [...new Set(values.filter((v, i) => !!v && values.indexOf(v) !== i))];
  for (const name of repeated(options.map((o) => o?.name))) {
    problems.push(`column "${name}" is listed twice`);
  }
  for (const ref of repeated(options.map((o) => o?.referencedColumn))) {
    problems.push(`referencedColumn "${ref}" is listed twice`);
  }
  if (problems.length > 0) {
    throw new OrmError(
      OrmErrorCode.SCHEMA_ERROR,
      `${at} declares a foreign key over ${options.length} columns, but ${problems.join(", ")}.`,
      'Give every column its own name and the target column it holds, e.g. [{ name: "order_region", referencedColumn: "region" }, { name: "order_no", referencedColumn: "no" }].',
    );
  }
  return {
    columns: options.map((option) => ({
      name: option.name!,
      type: option.type,
      nullable: option.nullable,
      referencedColumn: option.referencedColumn!,
    })),
  };
}

/**
 * @RelationColumn decorator.
 *
 * Attach to a `@ManyToOne` or `@OneToOne` property to declare the FK column
 * metadata.
 *
 * A list declares a foreign key over several columns, for a target whose
 * primary key has several columns. Each entry names one column and the
 * target column it holds (`referencedColumn`), and together they list every
 * primary key column of the target. A column no `@Column` declares is read
 * and written under its column name.
 *
 * @example
 * ```typescript
 * // Explicit FK column name
 * @ManyToOne(() => User, u => u.posts)
 * @RelationColumn({ name: "author_id" })
 * author!: User;
 *
 * // Inferred name (logged as warn)
 * @ManyToOne(() => User, u => u.posts)
 * @RelationColumn()
 * author!: User;
 *
 * // Combined with @Column — o.userId remains directly accessible
 * @Column({ type: "int", name: "user_id" })
 * userId!: number;
 *
 * @ManyToOne(() => User, u => u.posts)
 * @RelationColumn({ name: "user_id" })
 * author!: User;
 *
 * // A foreign key over several columns, for Order's key (region, orderNo)
 * @ManyToOne(() => Order, o => o.lines)
 * @RelationColumn([
 *   { name: "order_region", referencedColumn: "region" },
 *   { name: "order_no", referencedColumn: "orderNo" },
 * ])
 * order!: Order;
 * ```
 */
export function RelationColumn(
  option?: RelationColumnOption | readonly RelationColumnOption[],
): PropertyDecorator {
  return (target, propertyKey) => {
    const cls = target.constructor as ClazzType<unknown>;
    // A list declares a foreign key over several columns.
    const list: unknown = option;
    const metadata: RelationColumnMetadata = Array.isArray(list)
      ? {
          target: cls,
          propertyKey: propertyKey.toString(),
          ...compositeMetadata(cls, propertyKey.toString(), list as RelationColumnOption[]),
        }
      : {
          target: cls,
          propertyKey: propertyKey.toString(),
          name: (option as RelationColumnOption | undefined)?.name,
          type: (option as RelationColumnOption | undefined)?.type,
          nullable: (option as RelationColumnOption | undefined)?.nullable,
          referencedColumn: (option as RelationColumnOption | undefined)?.referencedColumn,
        };

    const existing: RelationColumnMetadata[] =
      Reflect.getMetadata(RELATION_COLUMN_TOKEN, cls) || [];
    const filtered = existing.filter(
      (m) => m.propertyKey !== metadata.propertyKey,
    );
    Reflect.defineMetadata(
      RELATION_COLUMN_TOKEN,
      [...filtered, metadata],
      cls,
    );
  };
}
