import { defineBufferMoveSuite } from "../helpers/buffer-move-suite";

defineBufferMoveSuite("SQLite", () => ({ type: "sqlite", database: ":memory:" }));
