import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { defineColumnRenameSuite } from "../helpers/column-rename-suite";

let dir: string;
beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "stg-rename-"));
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

// A file, since each version of the entities boots on a connection of its own.
defineColumnRenameSuite("SQLite", () => ({ type: "sqlite", database: path.join(dir, "db.sqlite") }));
