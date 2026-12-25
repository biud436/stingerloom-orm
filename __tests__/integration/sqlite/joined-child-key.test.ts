import { defineJoinedChildKeySuite } from "../helpers/joined-child-key-suite";

defineJoinedChildKeySuite("SQLite", "sqlite", () => ({ type: "sqlite", database: ":memory:" }));
