import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { defineForeignKeyTargetSuite } from "../helpers/foreign-key-target-suite";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stg-fktg-db-"));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

defineForeignKeyTargetSuite("SQLite", () => ({
  type: "sqlite",
  database: path.join(dir, "db.sqlite"),
}));
