import * as fs from "fs";
import * as path from "path";

/**
 * Guards the shape of package.json `exports`: an `import` resolves to the ESM
 * build and the declarations emitted next to it, a `require` to the CJS build
 * and its declarations. A single top-level `types` would hand ESM consumers
 * the CJS declarations ("masquerading as CJS").
 */
const pkg = JSON.parse(
  fs.readFileSync(path.join(__dirname, "..", "..", "package.json"), "utf8"),
);

type Target = { types: string; default: string };
type Entry = { import: Target; require: Target };

const entries = Object.entries(pkg.exports as Record<string, Entry>);
const toDts = (file: string) => file.replace(/\.js$/, ".d.ts");

describe("package.json exports", () => {
  it("declares the package as CommonJS", () => {
    expect(pkg.type).toBe("commonjs");
  });

  it.each(entries)("%s has import and require targets, each with types", (_subpath, entry) => {
    expect(Object.keys(entry)).toEqual(["import", "require"]);
    expect(Object.keys(entry.import)).toEqual(["types", "default"]);
    expect(Object.keys(entry.require)).toEqual(["types", "default"]);
  });

  it.each(entries)("%s imports the ESM build with its own declarations", (_subpath, entry) => {
    expect(entry.import.default).toMatch(/^\.\/dist\/esm\/.+\.js$/);
    expect(entry.import.types).toBe(toDts(entry.import.default));
  });

  it.each(entries)("%s requires the CJS build with its own declarations", (subpath, entry) => {
    expect(entry.require.default).toMatch(/^\.\/dist\/(?!esm\/).+\.js$/);
    expect(entry.require.types).toBe(toDts(entry.require.default));
    // Same module in both builds.
    expect(entry.import.default).toBe(
      entry.require.default.replace(/^\.\/dist\//, "./dist/esm/"),
    );
    // moduleResolution "node10" ignores `exports` and reads typesVersions.
    if (subpath !== ".") {
      const key = subpath.replace(/^\.\//, "");
      expect(pkg.typesVersions["*"][key]).toEqual([
        entry.require.types.replace(/^\.\//, ""),
      ]);
    } else {
      expect(pkg.types).toBe(entry.require.types.replace(/^\.\//, ""));
    }
  });
});
