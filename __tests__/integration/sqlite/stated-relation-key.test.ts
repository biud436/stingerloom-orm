import { defineStatedKeySuite } from "../helpers/stated-key-suite";

defineStatedKeySuite("SQLite", () => ({ type: "sqlite", database: ":memory:" }));
