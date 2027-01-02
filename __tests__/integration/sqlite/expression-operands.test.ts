import { defineExpressionOperandsSuite } from "../helpers/expression-operands-suite";

defineExpressionOperandsSuite("SQLite", () => ({ type: "sqlite", database: ":memory:" }));
