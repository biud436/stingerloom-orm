import { defineBufferRollbackSuite } from "../helpers/buffer-rollback-suite";

defineBufferRollbackSuite("SQLite", () => ({ type: "sqlite", database: ":memory:" }));
