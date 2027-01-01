import { defineBufferRetrySuite } from "../helpers/buffer-retry-suite";

defineBufferRetrySuite("SQLite", () => ({ type: "sqlite", database: ":memory:" }));
