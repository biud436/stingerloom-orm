import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { definePrimaryKeyNoticeSuite } from "../helpers/primary-key-notice-suite";

let dir: string;
beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "stg-pkn-db-"));
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

// A file, since each version of the entities boots on a connection of its own.
definePrimaryKeyNoticeSuite("SQLite", () => ({ type: "sqlite", database: path.join(dir, "db.sqlite") }));
