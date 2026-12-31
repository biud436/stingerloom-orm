import { defineJoinedRowKeysSuite } from "../helpers/joined-row-keys-suite";

defineJoinedRowKeysSuite("SQLite", () => ({ type: "sqlite", database: ":memory:" }));
