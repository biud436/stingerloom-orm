import type { EnumChange } from "./SchemaDiff";

/**
 * Where each declared value that a PostgreSQL enum type lacks goes: before the
 * nearest value after it in the declaration that the type already has, or at
 * the end. `ORDER BY` on the column sorts by the order of the type's values,
 * so this keeps it the order of `enumValues`.
 */
function placeEnumValues(
  declared: string[],
  current: string[],
): Array<{ value: string; before?: string }> {
  return declared
    .map((value, i) => ({
      value,
      before: declared.slice(i + 1).find((next) => current.includes(next)),
    }))
    .filter(({ value }) => !current.includes(value))
    .map(({ value, before }) => (before === undefined ? { value } : { value, before }));
}

/**
 * The values of both lists, for two columns that share a type and declare
 * different ones. The order of the first list wins.
 */
export function mergeEnumValues(first: string[], second: string[]): string[] {
  const merged = [...first];
  for (const { value, before } of placeEnumValues(second, first)) {
    merged.splice(before === undefined ? merged.length : merged.indexOf(before), 0, value);
  }
  return merged;
}

/** What brings an enum type that has the `current` values to the declared ones. */
export function enumValueChange(
  enumName: string,
  declared: string[],
  current: string[],
): EnumChange {
  const added = placeEnumValues(declared, current);
  const addBefore = Object.fromEntries(
    added.flatMap(({ value, before }) => (before === undefined ? [] : [[value, before]])),
  );
  return {
    enumName,
    addValues: added.map(({ value }) => value),
    ...(Object.keys(addBefore).length > 0 ? { addBefore } : {}),
    removeValues: current.filter((value) => !declared.includes(value)),
    isNew: false,
  };
}

/** The existing value an added one goes before; undefined for the end. */
export function valueAfter(change: EnumChange, value: string): string | undefined {
  // A value can be named like a member of every object, such as "constructor".
  return change.addBefore && Object.prototype.hasOwnProperty.call(change.addBefore, value)
    ? change.addBefore[value]
    : undefined;
}
