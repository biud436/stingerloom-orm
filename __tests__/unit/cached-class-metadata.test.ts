/**
 * cachedClassMetadata() reuses a Reflect.getMetadata() result only while the
 * metadata registry's generation is the one it was read under.
 */
import "reflect-metadata";
import { cachedClassMetadata } from "../../src/core/cachedClassMetadata";
import { MetadataLayerRegistry } from "../../src/scanner";

const TOKEN = Symbol("cached-class-metadata-test");

describe("cachedClassMetadata", () => {
  it("returns what Reflect.getMetadata returns, inherited values included", () => {
    class Base {}
    class Child extends Base {}
    Reflect.defineMetadata(TOKEN, ["base"], Base);

    expect(cachedClassMetadata(TOKEN, Child)).toEqual(["base"]);
    expect(cachedClassMetadata(TOKEN, class Unrelated {})).toBeUndefined();
  });

  it("reads again once metadata has changed", () => {
    class Target {}
    Reflect.defineMetadata(TOKEN, "first", Target);
    expect(cachedClassMetadata(TOKEN, Target)).toBe("first");

    Reflect.defineMetadata(TOKEN, "second", Target);
    MetadataLayerRegistry.getInstance().noteMetadataChanged();

    expect(cachedClassMetadata(TOKEN, Target)).toBe("second");
  });

  it("reads again after the registry is replaced, even at the same generation", () => {
    // Both reads happen at a fresh registry's first generation, so only the
    // registry itself tells them apart.
    MetadataLayerRegistry.reset();
    class Target {}
    Reflect.defineMetadata(TOKEN, "before reset", Target);
    expect(cachedClassMetadata(TOKEN, Target)).toBe("before reset");

    Reflect.defineMetadata(TOKEN, "after reset", Target);
    MetadataLayerRegistry.reset();

    expect(cachedClassMetadata(TOKEN, Target)).toBe("after reset");
  });
});
