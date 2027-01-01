import { defineDateColumnSuite } from "../helpers/date-column-suite";

defineDateColumnSuite("SQLite", () => ({ type: "sqlite", database: ":memory:" }));
