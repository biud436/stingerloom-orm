import { join } from "path";
import { tmpdir } from "os";
import { defineFailedRegistrationSuite } from "../helpers/failed-registration-suite";

defineFailedRegistrationSuite(
  "SQLite",
  () => ({ type: "sqlite", database: ":memory:" }),
  () => ({ database: join(tmpdir(), "stg-no-such-directory", "missing.db") }),
);
