import { defineHiddenParentKeySuite } from "../helpers/hidden-parent-key-suite";

defineHiddenParentKeySuite("SQLite", () => ({ type: "sqlite", database: ":memory:" }));
