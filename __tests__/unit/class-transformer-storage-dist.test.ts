/**
 * The hydration fast path reads class-transformer's internal metadata
 * storage (`class-transformer/cjs/storage.js`). class-transformer has no
 * `exports` map, so Node's ESM loader resolves that deep import only with
 * the file extension; without it the import failed, the error was swallowed,
 * and the ESM build hydrated every row through the slower `plainToClass`.
 *
 * Runs against dist/ in child processes (the code a consumer executes) and
 * is skipped when dist/ has not been built (CI builds before testing).
 */
import { spawnSync } from "child_process";
import * as fs from "fs";
import * as path from "path";
import { pathToFileURL } from "url";

const projectRoot = path.resolve(__dirname, "../..");
const builds = {
  cjs: path.join(projectRoot, "dist/core/deserializer/ClassTransformerDeserializer.js"),
  esm: path.join(projectRoot, "dist/esm/core/deserializer/ClassTransformerDeserializer.js"),
};
const distBuilt = fs.existsSync(builds.cjs) && fs.existsSync(builds.esm);

/** Runs warmup() in a child process and reports whether the storage loaded. */
function storageLoadedAfterWarmup(build: keyof typeof builds): boolean {
  const report = `
    const d = new ClassTransformerDeserializer();
    await d.warmup();
    console.log(JSON.stringify({ storage: d._ctStorage !== null && d._ctStorage !== undefined }));`;
  const script =
    build === "esm"
      ? `import { ClassTransformerDeserializer } from ${JSON.stringify(pathToFileURL(builds.esm).href)};
         ${report}`
      : `const { ClassTransformerDeserializer } = require(${JSON.stringify(builds.cjs)});
         (async () => { ${report} })();`;
  const run = spawnSync(
    process.execPath,
    build === "esm" ? ["--input-type=module", "-e", script] : ["-e", script],
    { cwd: projectRoot, encoding: "utf-8" },
  );
  expect(run.stderr).toBe("");
  expect(run.status).toBe(0);
  return JSON.parse(run.stdout.trim()).storage;
}

(distBuilt ? describe : describe.skip)("class-transformer storage — dist builds", () => {
  it.each(["cjs", "esm"] as const)(
    "%s build: warmup() loads the metadata storage the fast path needs",
    (build) => {
      expect(storageLoadedAfterWarmup(build)).toBe(true);
    },
  );
});
