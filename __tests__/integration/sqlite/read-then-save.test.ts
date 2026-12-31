import { defineReadThenSaveSuite } from "../helpers/read-then-save-suite";

defineReadThenSaveSuite("SQLite", () => ({ type: "sqlite", database: ":memory:" }));
