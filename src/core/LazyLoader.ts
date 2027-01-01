/* eslint-disable @typescript-eslint/no-explicit-any */

/**
 * Proxy-based lazy loading utility.
 *
 * For ManyToOne fields configured with `lazy: true`, defers the DB query
 * until the actual property is accessed.
 *
 * Uses an ES Proxy internally to intercept property access and calls
 * `loadFn` on the first access to load the related entity.
 */

export type LazyLoadFn<T> = () => Promise<T | undefined>;

const LAZY_MARKER = Symbol.for("STG_LAZY_PROXY");

/**
 * Pre-attach a no-op rejection handler to an in-flight lazy load.
 *
 * A load promise can be created by an access that never awaits it (a
 * truthiness check, enumeration). Without a handler, a failed load becomes an
 * unhandled rejection and crashes the process on Node 15+. The no-op branch
 * marks the rejection as handled while callers that DO await the same promise
 * still observe the error.
 */
export function suppressUnhandledRejection(promise: Promise<unknown>): void {
  promise.catch(() => undefined);
}

/**
 * Creates a lazy-loading proxy.
 *
 * @param loadFn async function that loads the related entity
 * @returns proxy object that loads the entity on property access
 */
export function createLazyProxy<T extends object>(loadFn: LazyLoadFn<T>): T {
  let loaded = false;
  let cachedValue: T | undefined;
  let loadPromise: Promise<T | undefined> | null = null;

  const handler: ProxyHandler<object> = {
    get(_target, prop, receiver) {
      // Identify the lazy proxy by its marker symbol
      if (prop === LAZY_MARKER) {
        return true;
      }

      // Do not trap then/catch access so the proxy is not treated as thenable under await
      if (prop === "then" || prop === "catch" || prop === "finally") {
        return undefined;
      }

      // If already loaded, return from the cached value
      if (loaded) {
        if (cachedValue == null) return undefined;
        return Reflect.get(cachedValue as object, prop, receiver);
      }

      // Serialization / inspection probes (JSON.stringify's toJSON lookup,
      // util.inspect's custom symbols, iterator checks) must not trigger a DB
      // load — only a genuine data-property access may.
      if (typeof prop === "symbol" || prop === "toJSON") {
        return undefined;
      }

      // If loading is in flight, chain the existing promise
      if (!loadPromise) {
        loadPromise = loadFn().then(
          (result) => {
            loaded = true;
            cachedValue = result;
            loadPromise = null;
            return result;
          },
          (err) => {
            // Clear the in-flight slot so a later access can retry
            loadPromise = null;
            throw err;
          },
        );
        // The promise is never handed to the caller here, so a load failure
        // would otherwise be a guaranteed unhandled rejection.
        suppressUnhandledRejection(loadPromise);
      }

      // Synchronous access returns undefined before the async load completes.
      // For async usage, call load() and then access the property.
      return undefined;
    },

    has(_target, prop) {
      if (prop === LAZY_MARKER) return true;
      if (loaded) {
        if (cachedValue == null) return false;
        return prop in (cachedValue as object);
      }
      return false;
    },
  };

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return new Proxy({} as any, handler) as T;
}

/**
 * Load a lazy proxy and return the resolved entity.
 *
 * @param proxy proxy object created by createLazyProxy
 * @param loadFn async function that loads the related entity
 * @returns the loaded related entity
 */
export async function loadLazy<T extends object>(
  loadFn: LazyLoadFn<T>,
): Promise<T | undefined> {
  return loadFn();
}

/**
 * Returns true when the given object is a LazyLoader proxy.
 */
export function isLazyProxy(obj: unknown): boolean {
  if (obj === null || obj === undefined) return false;
  if (typeof obj !== "object") return false;
  try {
    return (obj as any)[LAZY_MARKER] === true;
  } catch {
    return false;
  }
}

/** The getters of lazy relations that are not loaded, see {@link markUnloaded}. */
const unloadedGetters = new WeakSet<() => unknown>();

/** Records that the getter `property` of `entity` has now stands for a lazy relation that is not loaded. */
export function markUnloaded(entity: object, property: string): void {
  const getter = Object.getOwnPropertyDescriptor(entity, property)?.get;
  if (getter) unloadedGetters.add(getter);
}

/** By entity, the to-one relations that a read found no row for, see {@link setNotFound}. */
const notFound = new WeakMap<object, Set<string>>();

/**
 * Sets the relation `property` of `entity` to the `null` a read gives it when
 * it finds no row: the key is NULL, or its row is soft-deleted, belongs to
 * another tenant or does not exist.
 */
export function setNotFound(entity: object, property: string): void {
  (entity as Record<string, unknown>)[property] = null;
  const relations = notFound.get(entity);
  if (relations) relations.add(property);
  else notFound.set(entity, new Set([property]));
}

/**
 * Whether `property` of `entity` is the `null` of {@link setNotFound}. Nobody
 * cleared such a relation, so it does not clear the foreign key. Once the
 * relation holds a row, a later `null` counts as set by the application.
 */
export function isNotFound(entity: object, property: string): boolean {
  const relations = notFound.get(entity);
  if (!relations?.has(property)) return false;
  if ((entity as Record<string, unknown>)[property] === null) return true;
  relations.delete(property);
  return false;
}

/**
 * What `item` states for the relation `property`. A lazy relation that is not
 * loaded states nothing: reading it would run its query, and a write would
 * take the promise it returns for a related row. Neither does one that a read
 * found no row for, so the row's key property says what its foreign key is.
 */
export function statedRelation(item: object, property: string): unknown {
  const getter = Object.getOwnPropertyDescriptor(item, property)?.get;
  if (getter && unloadedGetters.has(getter)) return undefined;
  return isNotFound(item, property) ? undefined : (item as Record<string, unknown>)[property];
}

/**
 * Inject a lazy proxy onto a specific property of an entity.
 *
 * @param entity target entity instance
 * @param propertyName property name to receive the lazy proxy
 * @param loadFn async function that loads the related entity
 */
export function injectLazyProxy<T extends object, R extends object>(
  entity: T,
  propertyName: string,
  loadFn: LazyLoadFn<R>,
): void {
  let loaded = false;
  let cachedValue: R | undefined;
  let loadPromise: Promise<R | undefined> | null = null;

  Object.defineProperty(entity, propertyName, {
    configurable: true,
    // Non-enumerable while unloaded: JSON.stringify, spread, and inspect-style
    // key walks must not fire a hidden query (nor create a dangling promise).
    // Loading or setting promotes the property to an enumerable own value, so
    // serialization includes exactly the loaded relations.
    enumerable: false,
    get(): R | Promise<R | undefined> | undefined {
      if (loaded) {
        return cachedValue;
      }
      // Reuse the in-flight load so concurrent accesses issue one query
      if (!loadPromise) {
        loadPromise = loadFn().then(
          (result) => {
            loadPromise = null;
            // A setter may have run while the load was in flight — keep its value
            if (loaded) return cachedValue;
            loaded = true;
            cachedValue = result;
            // Replace the getter with the resolved value
            Object.defineProperty(entity, propertyName, {
              configurable: true,
              enumerable: true,
              writable: true,
              value: result,
            });
            if (result === null) setNotFound(entity, propertyName);
            return result;
          },
          (err) => {
            // Clear the in-flight slot so a later access can retry
            loadPromise = null;
            throw err;
          },
        );
        // The caller may have triggered the load without keeping the promise
        // (sync access) — never let a load failure crash the process.
        suppressUnhandledRejection(loadPromise);
      }
      return loadPromise;
    },
    set(value: R) {
      loaded = true;
      cachedValue = value;
      // Switch to a plain property once the setter is invoked
      Object.defineProperty(entity, propertyName, {
        configurable: true,
        enumerable: true,
        writable: true,
        value,
      });
    },
  });
  markUnloaded(entity, propertyName);
}
