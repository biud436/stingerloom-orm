import { defineRedeclaredMemberSuite } from "../helpers/redeclared-member-suite";

defineRedeclaredMemberSuite("SQLite", () => ({ type: "sqlite", database: ":memory:" }));
