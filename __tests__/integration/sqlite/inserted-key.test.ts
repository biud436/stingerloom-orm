import { defineInsertedKeySuite } from "../helpers/inserted-key-suite";

defineInsertedKeySuite("SQLite", "sqlite", () => ({ type: "sqlite", database: ":memory:" }));
