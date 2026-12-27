import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { defineSharedTableSuite } from "../helpers/shared-table-suite";

let dir: string;
beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "stg-sht-db-"));
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

// A file, since each version of the entities boots on a connection of its own.
defineSharedTableSuite("SQLite", () => ({ type: "sqlite", database: path.join(dir, "db.sqlite") }));
