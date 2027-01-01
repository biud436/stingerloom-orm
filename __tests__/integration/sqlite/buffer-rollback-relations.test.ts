import { defineBufferRollbackRelationsSuite } from "../helpers/buffer-rollback-relations-suite";

defineBufferRollbackRelationsSuite("SQLite", () => ({ type: "sqlite", database: ":memory:" }));
