import { defineReferencedColumnTypeSuite } from "../helpers/referenced-column-type-suite";

defineReferencedColumnTypeSuite("SQLite", () => ({ type: "sqlite", database: ":memory:" }));
