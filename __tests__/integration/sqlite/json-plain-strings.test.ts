import { defineJsonPlainStringsSuite } from "../helpers/json-plain-strings-suite";

defineJsonPlainStringsSuite("SQLite", () => ({ type: "sqlite", database: ":memory:" }));
