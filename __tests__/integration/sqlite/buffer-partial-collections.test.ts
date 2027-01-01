import { defineBufferPartialCollectionsSuite } from "../helpers/buffer-partial-collections-suite";

defineBufferPartialCollectionsSuite("SQLite", () => ({ type: "sqlite", database: ":memory:" }));
