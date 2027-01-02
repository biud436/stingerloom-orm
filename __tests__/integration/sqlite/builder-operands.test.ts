import { defineBuilderOperandsSuite } from "../helpers/builder-operands-suite";

defineBuilderOperandsSuite("SQLite", () => ({ type: "sqlite", database: ":memory:" }));
