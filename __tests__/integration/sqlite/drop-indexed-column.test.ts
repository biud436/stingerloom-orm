import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { defineDropIndexedColumnSuite } from "../helpers/drop-indexed-column-suite";

let dir: string;
beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "stg-drop-indexed-"));
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

// A file, since every boot has a connection of its own.
defineDropIndexedColumnSuite("SQLite", "sqlite", () => ({
  type: "sqlite",
  database: path.join(dir, "db.sqlite"),
}));
