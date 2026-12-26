import { defineJoinedRootJoinColumnSuite } from "../../helpers/joined-root-join-column-suite";

defineJoinedRootJoinColumnSuite("SQLite", () => ({ type: "sqlite", database: ":memory:" }));
