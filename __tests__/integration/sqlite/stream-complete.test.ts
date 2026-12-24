import { defineStreamSuite } from "../helpers/stream-suite";

defineStreamSuite("SQLite", { type: "sqlite", database: ":memory:" });
