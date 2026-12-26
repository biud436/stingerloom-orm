import { defineQueryBuilderRelationRowsSuite } from "../helpers/query-builder-relation-rows-suite";

defineQueryBuilderRelationRowsSuite("SQLite", () => ({ type: "sqlite", database: ":memory:" }));
