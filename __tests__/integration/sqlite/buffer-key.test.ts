import { defineBufferKeySuite } from "../helpers/buffer-key-suite";

defineBufferKeySuite("SQLite", () => ({ type: "sqlite", database: ":memory:" }));
