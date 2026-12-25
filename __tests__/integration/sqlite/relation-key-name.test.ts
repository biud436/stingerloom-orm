import { defineRelationKeyNameSuite } from "../helpers/relation-key-name-suite";

defineRelationKeyNameSuite("SQLite", () => ({ type: "sqlite", database: ":memory:" }));
