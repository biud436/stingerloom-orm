import { defineCascadeParentKeySuite } from "../helpers/cascade-parent-key-suite";

defineCascadeParentKeySuite("SQLite", () => ({ type: "sqlite", database: ":memory:" }));
