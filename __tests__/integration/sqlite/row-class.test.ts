import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { defineRowClassSuite } from "../helpers/row-class-suite";

let dir: string;
beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "stg-child-join-table-"));
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

// A file, since every boot has a connection of its own.
defineRowClassSuite("SQLite", "sqlite", () => ({
  type: "sqlite",
  database: path.join(dir, "db.sqlite"),
}));
