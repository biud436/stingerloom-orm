import { defineTransformedKeySuite } from "../helpers/transformed-key-suite";

defineTransformedKeySuite("SQLite", "sqlite", () => ({ type: "sqlite", database: ":memory:" }));
