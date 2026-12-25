import { defineReferencedColumnOrderSuite } from "../helpers/referenced-column-order-suite";

defineReferencedColumnOrderSuite("SQLite", () => ({ type: "sqlite", database: ":memory:" }));
