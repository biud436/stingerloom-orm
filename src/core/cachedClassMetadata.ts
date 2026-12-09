import { MetadataLayerRegistry } from "../scanner/MetadataScanner";

interface CachedValue {
  registry: MetadataLayerRegistry;
  generation: number;
  value: unknown;
}

const cache = new WeakMap<object, Map<symbol, CachedValue>>();

/**
 * `Reflect.getMetadata(token, target)`, remembered per target until metadata
 * changes.
 *
 * A write reads the same class-level metadata (hooks, validation rules, the
 * version and timestamp columns) on every call, and for a class that has
 * none `Reflect.getMetadata` walks the whole prototype chain to say so. This
 * metadata is written when a class is defined or registered, and those
 * writes also change {@link MetadataLayerRegistry.generation}, so a value is
 * reused only while the generation it was read under is current.
 */
export function cachedClassMetadata<T>(token: symbol, target: object): T | undefined {
  const registry = MetadataLayerRegistry.getInstance();
  const generation = registry.generation();
  let byToken = cache.get(target);
  const hit = byToken?.get(token);
  if (hit && hit.registry === registry && hit.generation === generation) {
    return hit.value as T | undefined;
  }
  const value = Reflect.getMetadata(token, target) as T | undefined;
  if (!byToken) {
    byToken = new Map();
    cache.set(target, byToken);
  }
  byToken.set(token, { registry, generation, value });
  return value;
}
