/* eslint-disable @typescript-eslint/no-explicit-any */
import { sameKeyValue } from "../../entity-manager/CompositeKey";

/**
 * Strategy interface for snapshotting and diffing entity state.
 */
export interface BufferStrategy {
  /**
   * Create a deep clone of the entity's column values.
   */
  snapshot(instance: any, columnNames: string[]): Record<string, any>;

  /**
   * Compare the current entity state against a snapshot.
   * Returns an object of changed columns, or null if nothing changed.
   */
  diff(
    instance: any,
    snapshot: Record<string, any>,
    columnNames: string[],
    pkColumns: string[],
  ): Record<string, any> | null;
}

/** The bytes of a Buffer, a typed array or an ArrayBuffer; undefined for any other value. */
export function bytesOf(value: object): Buffer | undefined {
  if (ArrayBuffer.isView(value)) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  return value instanceof ArrayBuffer ? Buffer.from(value) : undefined;
}

/** Whether `value` is an object literal, or one with no prototype, as JSON gives. */
function isPlainObject(value: object): boolean {
  const proto = Object.getPrototypeOf(value);
  return proto === null || proto === Object.prototype;
}

/**
 * Whether an object shows nothing of its value: a class with `#private`
 * fields, or a built-in one such as `Temporal.PlainDate`.
 */
function isOpaque(value: object): boolean {
  return !isPlainObject(value) && !Array.isArray(value) && Object.keys(value).length === 0;
}

/** `#name`, or what TypeScript, esbuild and Babel compile a private field to. */
const PRIVATE_FIELD = /#[\w$]|[pP]rivate(Field|Add)|\.set\(this,/;

const classesWithPrivateFields = new WeakMap<object, boolean>();

/**
 * Whether the class of an object declares `#private` fields. JavaScript tells
 * nobody, so its source is searched. A class taken for one by mistake costs
 * an UPDATE when an equal object replaces a value.
 */
function hasPrivateFields(value: object): boolean {
  const proto = Object.getPrototypeOf(value);
  if (proto === null || proto === Object.prototype || proto === Array.prototype) return false;
  let found = classesWithPrivateFields.get(proto);
  if (found === undefined) {
    const { constructor } = proto;
    found =
      (typeof constructor === "function" && PRIVATE_FIELD.test(Function.prototype.toString.call(constructor))) ||
      hasPrivateFields(proto);
    classesWithPrivateFields.set(proto, found);
  }
  return found;
}

/** What a copy was made of, for the copies that lack `#private` fields. */
const copiedFrom = new WeakMap<object, object>();

/** The value to hand out for a copy: the copy, or what it was made of when it lacks `#private` fields. */
export function originalOf(copy: any): any {
  return copy === null || typeof copy !== "object" ? copy : (copiedFrom.get(copy) ?? copy);
}

/**
 * A deep copy of a column value, for {@link deepEquals} to compare the value
 * with later. A class instance keeps its prototype, and functions are shared.
 * An object that shows nothing of its value cannot be copied and stands for
 * itself.
 */
export function cloneValue(value: any): any {
  return value === null || typeof value !== "object" ? value : cloneInto(value, new Map());
}

function cloneInto(value: any, seen: Map<object, unknown>): any {
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value)) return seen.get(value);
  if (value instanceof Date) return new Date(value.getTime());
  if (value instanceof URL) return new URL(value.href);
  if (value instanceof RegExp) return new RegExp(value.source, value.flags);
  if (Buffer.isBuffer(value)) return Buffer.from(value);
  if (bytesOf(value)) return structuredClone(value);
  if (value instanceof Map) {
    const copy = new Map();
    seen.set(value, copy);
    for (const [key, item] of value) copy.set(cloneInto(key, seen), cloneInto(item, seen));
    return copy;
  }
  if (value instanceof Set) {
    const copy = new Set();
    seen.set(value, copy);
    for (const item of value) copy.add(cloneInto(item, seen));
    return copy;
  }
  if (isOpaque(value)) return value;
  if (Array.isArray(value)) {
    const copy: unknown[] = [];
    seen.set(value, copy);
    for (const item of value) copy.push(cloneInto(item, seen));
    return copy;
  }
  const copy = Object.create(Object.getPrototypeOf(value));
  seen.set(value, copy);
  if (hasPrivateFields(value)) copiedFrom.set(copy, value);
  // Assigning would call a setter of the class, or set the prototype for "__proto__".
  const plain = isPlainObject(value);
  for (const key of Object.keys(value)) {
    const item = cloneInto(value[key], seen);
    if (plain && key !== "__proto__") copy[key] = item;
    else Object.defineProperty(copy, key, { configurable: true, enumerable: true, writable: true, value: item });
  }
  return copy;
}

/**
 * Whether two column values are the same. Two objects that hide some of their
 * value, or all of it, are only when they are one object: taking them for
 * equal would drop a change, and taking them for different writes the value
 * again.
 */
export function deepEquals(a: any, b: any): boolean {
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return a === b || Object.is(a, b);
  return equalValues(a, b, new Map());
}

function equalValues(a: any, b: any, seen: Map<object, unknown>): boolean {
  if (a === b || Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  // Two values that hold themselves are compared once.
  if (seen.get(a) === b) return true;
  seen.set(a, b);

  if (a instanceof Date || b instanceof Date) {
    return a instanceof Date && b instanceof Date && Object.is(a.getTime(), b.getTime());
  }
  const bytes = bytesOf(a);
  const otherBytes = bytesOf(b);
  if (bytes || otherBytes) return !!bytes && !!otherBytes && bytes.equals(otherBytes);
  for (const Text of [URL, RegExp]) {
    if (a instanceof Text || b instanceof Text) {
      return a instanceof Text && b instanceof Text && String(a) === String(b);
    }
  }
  for (const Collection of [Map, Set]) {
    if (a instanceof Collection || b instanceof Collection) {
      return (
        a instanceof Collection && b instanceof Collection && a.size === b.size && equalValues([...a], [...b], seen)
      );
    }
  }
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && a.length !== b.length) return false;
  if (isOpaque(a) || isOpaque(b)) return false;
  if (hasPrivateFields(a) && (copiedFrom.get(a) ?? a) !== (copiedFrom.get(b) ?? b)) return false;

  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every((key) => Object.prototype.hasOwnProperty.call(b, key) && equalValues(a[key], b[key], seen))
  );
}

/**
 * Whether a foreign key property already holds `key`. A driver, an entity and
 * a transformer give one key in several forms, such as a bigint as `"7"` and
 * 7, or a new Buffer each time, and none of them makes the row dirty. Two
 * objects without a field to compare, as with `#private` ones, do not count.
 */
export function holdsSameKey(held: unknown, key: unknown): boolean {
  if (held === key) return true;
  if (held === null || held === undefined || key === null || key === undefined) return false;
  const isObject = typeof held === "object" && !(held instanceof Date) && !Buffer.isBuffer(held);
  if (!isObject) return sameKeyValue(held, key);
  return Object.keys(held).length > 0 && deepEquals(held, key);
}

/**
 * Snapshot-based buffer strategy.
 * Takes a deep clone at track() time and diffs against the live instance at flush() time.
 */
export class SnapshotStrategy implements BufferStrategy {
  snapshot(instance: any, columnNames: string[]): Record<string, any> {
    const snap: Record<string, any> = {};
    for (const col of columnNames) {
      snap[col] = cloneValue(instance[col]);
    }
    return snap;
  }

  diff(
    instance: any,
    snapshot: Record<string, any>,
    columnNames: string[],
    pkColumns: string[],
  ): Record<string, any> | null {
    const changes: Record<string, any> = {};
    let hasChanges = false;

    for (const col of columnNames) {
      if (pkColumns.includes(col)) continue;

      if (!deepEquals(instance[col], snapshot[col])) {
        changes[col] = instance[col];
        hasChanges = true;
      }
    }

    return hasChanges ? changes : null;
  }
}
