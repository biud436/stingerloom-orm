import { defineBufferReleasedSuite } from "../helpers/buffer-released-suite";

defineBufferReleasedSuite("SQLite", () => ({ type: "sqlite", database: ":memory:" }));
