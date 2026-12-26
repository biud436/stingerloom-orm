/* eslint-disable @typescript-eslint/no-explicit-any */
import { ClazzType } from "../../utils";
import {
  COMPOSITE_INDEX_TOKEN,
  CompositeIndexMetadata,
  INDEX_TOKEN,
  IndexMetadata,
} from "../../decorators/Indexer";
import {
  UNIQUE_INDEX_TOKEN,
  UniqueIndexMetadata,
} from "../../decorators/UniqueIndex";
import {
  FULLTEXT_INDEX_TOKEN,
  FullTextIndexMetadata,
} from "../../decorators/FullTextIndex";
import { JSON_INDEX_TOKEN, JsonIndexMetadata } from "../../decorators/JsonIndex";
import { InheritanceResolver } from "../InheritanceResolver";
import { joinedRootColumns } from "../JoinedChildSource";
import { buildKeyColumnMap } from "../PropertyColumnMap";
import { columnsOf } from "../relationKeys";
import { generatorRelationResolver } from "./tableRelations";

const INHERITANCE = new InheritanceResolver();

/**
 * The index declarations that belong on `entity`'s own table.
 *
 * The index decorators store their metadata on the class (or its prototype),
 * and reflect-metadata reads it through the prototype chain, so a subclass
 * sees every index its parent declared. That is right for a SINGLE_TABLE
 * child, whose rows live in the parent's table, and for a TABLE_PER_CLASS
 * child, whose table repeats the parent's columns. A JOINED child's table
 * holds only the child's own columns: an index the parent declared belongs to
 * the parent's table, and on the child's table its CREATE INDEX names columns
 * that are not there.
 *
 * A subclass that declares an index of its own gets a copy of the parent's
 * list with its entry appended, so the parent's entries are told apart by
 * identity.
 *
 * @param read Reads the metadata from a class.
 */
function ownTableIndexes<M>(
  entity: ClazzType<any>,
  read: (target: ClazzType<any>) => readonly M[] | undefined,
): M[] {
  const declared = read(entity) ?? [];
  if (
    declared.length === 0 ||
    !INHERITANCE.isChildEntity(entity) ||
    INHERITANCE.getStrategy(entity) !== "JOINED"
  ) {
    return [...declared];
  }
  const parent = Object.getPrototypeOf(entity) as ClazzType<any> | null;
  if (!parent) return [...declared];
  const inherited = new Set(read(parent) ?? []);
  return declared.filter((entry) => !inherited.has(entry));
}

/**
 * The property-level `@Index()` declarations on `entity`'s table. A JOINED
 * child may declare a column of the root's table again: the column and its
 * index are on the root's table, whichever class declares the index.
 */
export function tableSingleIndexes(entity: ClazzType<any>): IndexMetadata[] {
  const read = (target: ClazzType<any>) =>
    Reflect.getMetadata(INDEX_TOKEN, target.prototype) as IndexMetadata[] | undefined;
  const own = ownTableIndexes(entity, read);
  const root = INHERITANCE.getRoot(entity);
  if (!root || INHERITANCE.getStrategy(entity) !== "JOINED") return own;

  const resolver = generatorRelationResolver();
  const rootColumns = joinedRootColumns(resolver, root);
  const columnOf = (target: ClazzType<any>, index: IndexMetadata) =>
    buildKeyColumnMap({ target, columns: [...columnsOf(target)] }, resolver).get(index.name) ?? index.name;
  if (root !== entity) return own.filter((index) => !rootColumns.has(columnOf(entity, index)));

  const indexed = new Set(own.map((index) => columnOf(root, index)));
  for (const child of INHERITANCE.getConcreteEntities(root)) {
    if (child === root) continue;
    for (const index of read(child) ?? []) {
      const column = columnOf(child, index);
      if (!rootColumns.has(column) || indexed.has(column)) continue;
      indexed.add(column);
      // Named by its column: the root may have no property for it.
      own.push({ ...index, name: column });
    }
  }
  return own;
}

/** The class-level `@Index([...])` declarations on `entity`'s table. */
export function tableCompositeIndexes(
  entity: ClazzType<any>,
): CompositeIndexMetadata[] {
  return ownTableIndexes(
    entity,
    (target) =>
      Reflect.getMetadata(COMPOSITE_INDEX_TOKEN, target) as
        | CompositeIndexMetadata[]
        | undefined,
  );
}

/** The `@UniqueIndex` declarations on `entity`'s table. */
export function tableUniqueIndexes(
  entity: ClazzType<any>,
): UniqueIndexMetadata[] {
  return ownTableIndexes(
    entity,
    (target) =>
      Reflect.getMetadata(UNIQUE_INDEX_TOKEN, target) as
        | UniqueIndexMetadata[]
        | undefined,
  );
}

/** The `@FullTextIndex` declarations on `entity`'s table. */
export function tableFullTextIndexes(
  entity: ClazzType<any>,
): FullTextIndexMetadata[] {
  return ownTableIndexes(
    entity,
    (target) =>
      Reflect.getMetadata(FULLTEXT_INDEX_TOKEN, target) as
        | FullTextIndexMetadata[]
        | undefined,
  );
}

/** The `@JsonIndex` declarations on `entity`'s table. */
export function tableJsonIndexes(entity: ClazzType<any>): JsonIndexMetadata[] {
  return ownTableIndexes(
    entity,
    (target) =>
      Reflect.getMetadata(JSON_INDEX_TOKEN, target) as
        | JsonIndexMetadata[]
        | undefined,
  );
}

/**
 * The entities whose index declarations go on `entity`'s table: the entity
 * itself and, for a SINGLE_TABLE root, the children stored in the same table.
 */
export function tableIndexEntities(entity: ClazzType<any>): ClazzType<any>[] {
  if (INHERITANCE.getStrategy(entity) !== "SINGLE_TABLE") return [entity];
  return [
    entity,
    ...INHERITANCE.getConcreteEntities(entity).filter((e) => e !== entity),
  ];
}
