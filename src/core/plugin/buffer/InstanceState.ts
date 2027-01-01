/* eslint-disable @typescript-eslint/no-explicit-any */
import { cloneValue, deepEquals, originalOf } from "./BufferStrategy";

/**
 * Everything an instance holds at one moment: its column values, its
 * relations with the rows in them, and whether each one is loaded.
 */
export class InstanceState {
  private readonly properties: Array<[string, PropertyDescriptor]>;
  private readonly collections = new Map<any[], any[]>();
  private readonly values = new Map<string, any>();

  constructor(
    private readonly instance: any,
    columnNames: readonly string[],
  ) {
    const columns = new Set(columnNames);
    // Reading a descriptor never fires a getter, which would load a relation.
    this.properties = Object.entries(Object.getOwnPropertyDescriptors(instance));
    for (const [name, { value }] of this.properties) {
      if (Array.isArray(value) && !columns.has(name)) this.collections.set(value, [...value]);
    }
    for (const column of columns) this.values.set(column, cloneValue(instance[column]));
  }

  /**
   * Puts the state back, and returns the relations that were loaded since.
   * The accessor of such a relation remembers the rows it loaded, so the
   * caller has to replace it.
   */
  restore(): string[] {
    const { instance } = this;
    const held = new Set(this.properties.map(([name]) => name));
    for (const name of Object.getOwnPropertyNames(instance)) {
      if (!held.has(name)) delete instance[name];
    }
    const loaded: string[] = [];
    for (const [name, descriptor] of this.properties) {
      const now = Object.getOwnPropertyDescriptor(instance, name);
      if (!("value" in descriptor) && now && !("value" in now)) continue;
      if (!("value" in descriptor)) loaded.push(name);
      if (now?.configurable !== false) Object.defineProperty(instance, name, descriptor);
      else if (now.writable) instance[name] = descriptor.value;
    }
    for (const [collection, rows] of this.collections) {
      if (collection.length === rows.length && collection.every((row, i) => row === rows[i])) continue;
      collection.length = 0;
      for (const row of rows) collection.push(row);
    }
    // A JSON value or a date may have been changed in place.
    for (const [column, value] of this.values) {
      if (!deepEquals(instance[column], value)) instance[column] = originalOf(value);
    }
    return loaded;
  }
}
