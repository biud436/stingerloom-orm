import { defineLazyRelationWritesSuite } from "../helpers/lazy-relation-writes-suite";

defineLazyRelationWritesSuite("SQLite", () => ({ type: "sqlite", database: ":memory:" }));
