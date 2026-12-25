import { defineRelationKeyTypesSuite } from "../helpers/relation-key-types-suite";

defineRelationKeyTypesSuite("SQLite", "sqlite", () => ({ type: "sqlite", database: ":memory:" }));
