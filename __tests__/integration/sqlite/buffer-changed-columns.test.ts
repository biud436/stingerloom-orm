import { defineChangedColumnsSuite } from "../helpers/changed-columns-suite";

defineChangedColumnsSuite("SQLite", () => ({ type: "sqlite", database: ":memory:" }));
