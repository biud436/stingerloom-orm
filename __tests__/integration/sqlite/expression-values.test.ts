import { defineExpressionValuesSuite } from "../helpers/expression-values-suite";

defineExpressionValuesSuite("SQLite", () => ({ type: "sqlite", database: ":memory:" }));
