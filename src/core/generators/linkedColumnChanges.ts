import type { ReferentialAction } from "../../types/ReferentialAction";
import { type ColumnChange, withDeclaredSize } from "./SchemaDiff";

/**
 * MySQL / MariaDB: columns that change type together because foreign keys join
 * them. The server refuses to change the type of a column on either side of a
 * constraint (errors 1832 and 1833), so the constraints have to be off for the
 * time it takes to change every column.
 */
export interface LinkedColumnChanges {
  /** The changes, which are in `alterColumns` as well. */
  columns: ColumnChange[];
  /** The constraints to drop before them and to add again after them. */
  foreignKeys: LinkedForeignKey[];
  /**
   * Only the lengths of strings change. MySQL makes some of these changes
   * with the constraints on, where MariaDB refuses all of them.
   */
  lengthsOnly?: boolean;
}

export interface LinkedForeignKey {
  tableName: string;
  constraintName: string;
  /** The constraint as the database has it: `FOREIGN KEY (…) REFERENCES …`. */
  definition: string;
}

/** A foreign key of the database, with the type of each column it joins. */
export interface JoinedForeignKey {
  name: string;
  tableName: string;
  referencedTable: string;
  onDelete: ReferentialAction;
  onUpdate: ReferentialAction;
  /** By position in the key; a type is null when it could not be read. */
  pairs: Array<{
    column: string;
    type: string | null;
    referencedColumn: string;
    referencedType: string | null;
  }>;
}

const quote = (name: string) => `\`${name.replace(/`/g, "``")}\``;
const keyOf = (table: string, column: string) => `${table}\0${column}`.toLowerCase();

/**
 * What InnoDB compares when it checks that two columns can be joined: the
 * whole type, except that strings may differ in length and that an integer's
 * display width means nothing.
 */
function joinType(type: string): string {
  const plain = type.trim().toLowerCase().replace(/\s+/g, " ");
  if (/^(var)?char\b/.test(plain)) return "string";
  if (/^(var)?binary\b/.test(plain)) return "binary";
  if (/^(tiny|small|medium|big)?int(eger)?\b/.test(plain)) {
    return plain.replace(/\(\d+\)/, "").replace(/^integer/, "int").replace(" zerofill", "");
  }
  return plain;
}

/**
 * Groups the type changes that foreign keys join. A group is left out, and the
 * server goes on to refuse its changes, when a constraint could not be added
 * again after them, such as when only one of its columns changes to another
 * kind of type.
 */
export function linkColumnChanges(
  alterColumns: ColumnChange[],
  foreignKeys: JoinedForeignKey[],
): LinkedColumnChanges[] {
  const changes = new Map(
    alterColumns
      .filter((change) => change.typeChanged !== false && change.columnType)
      .map((change) => [keyOf(change.tableName, change.columnName), change]),
  );
  const changesOf = (fk: JoinedForeignKey) =>
    fk.pairs
      .flatMap((pair) => [
        changes.get(keyOf(fk.tableName, pair.column)),
        changes.get(keyOf(fk.referencedTable, pair.referencedColumn)),
      ])
      .filter((change): change is ColumnChange => change !== undefined);
  const typeAfter = (table: string, column: string, type: string | null) => {
    // Unknown: the column is in another database, whose table may have the
    // name of one that changes here.
    if (type === null) return null;
    const change = changes.get(keyOf(table, column));
    return joinType(change ? withDeclaredSize(change.columnType!, change) : type);
  };
  const fits = (fk: JoinedForeignKey) =>
    fk.pairs.every((pair) => {
      const type = typeAfter(fk.tableName, pair.column, pair.type);
      return (
        type !== null &&
        type === typeAfter(fk.referencedTable, pair.referencedColumn, pair.referencedType)
      );
    });

  let groups: Array<{ columns: Set<ColumnChange>; foreignKeys: JoinedForeignKey[] }> = [];
  for (const fk of foreignKeys) {
    const columns = new Set(changesOf(fk));
    if (columns.size === 0) continue;
    const joined = groups.filter((group) => [...columns].some((c) => group.columns.has(c)));
    groups = [
      ...groups.filter((group) => !joined.includes(group)),
      {
        columns: new Set([...joined.flatMap((group) => [...group.columns]), ...columns]),
        foreignKeys: [...joined.flatMap((group) => group.foreignKeys), fk],
      },
    ];
  }
  return groups
    .filter((group) => group.foreignKeys.every(fits))
    .map((group) => ({
      columns: alterColumns.filter((change) => group.columns.has(change)),
      foreignKeys: group.foreignKeys.map((fk) => ({
        tableName: fk.tableName,
        constraintName: fk.name,
        definition:
          `FOREIGN KEY (${fk.pairs.map((pair) => quote(pair.column)).join(", ")}) ` +
          `REFERENCES ${quote(fk.referencedTable)} (${fk.pairs.map((pair) => quote(pair.referencedColumn)).join(", ")}) ` +
          `ON DELETE ${fk.onDelete} ON UPDATE ${fk.onUpdate}`,
      })),
      ...(group.foreignKeys.every((fk) =>
        fk.pairs.every((pair) => joinType(pair.type!) === "string"),
      ) && [...group.columns].every((change) => joinType(change.columnType!) === "string")
        ? { lengthsOnly: true }
        : {}),
    }));
}

export function dropLinkedForeignKeySql(fk: LinkedForeignKey): string {
  return `ALTER TABLE ${quote(fk.tableName)} DROP FOREIGN KEY ${quote(fk.constraintName)}`;
}

export function addLinkedForeignKeySql(fk: LinkedForeignKey): string {
  return `ALTER TABLE ${quote(fk.tableName)} ADD CONSTRAINT ${quote(fk.constraintName)} ${fk.definition}`;
}

/**
 * The column changes of a diff, each on its own or with the constraints that
 * have to be off around it.
 */
export function columnChangeSteps(
  alterColumns: ColumnChange[],
  linked: LinkedColumnChanges[] | undefined,
): LinkedColumnChanges[] {
  const steps: LinkedColumnChanges[] = [];
  const placed = new Set<LinkedColumnChanges>();
  for (const change of alterColumns) {
    const group = linked?.find((link) => link.columns.includes(change));
    if (!group) steps.push({ columns: [change], foreignKeys: [] });
    else if (!placed.has(group)) {
      placed.add(group);
      steps.push(group);
    }
  }
  return steps;
}
