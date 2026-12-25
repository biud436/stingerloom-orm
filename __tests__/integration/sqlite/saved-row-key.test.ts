import { defineSavedRowKeySuite } from "../helpers/saved-row-key-suite";

defineSavedRowKeySuite("SQLite", () => ({ type: "sqlite", database: ":memory:" }));
