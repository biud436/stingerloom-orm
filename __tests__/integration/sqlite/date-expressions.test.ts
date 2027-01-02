import { defineDateExpressionsSuite } from "../helpers/date-expressions-suite";

defineDateExpressionsSuite("SQLite", () => ({ type: "sqlite", database: ":memory:" }));
