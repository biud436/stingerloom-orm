import { defineJsonOperandsSuite } from "../helpers/json-operands-suite";

defineJsonOperandsSuite("SQLite", () => ({ type: "sqlite", database: ":memory:" }));
