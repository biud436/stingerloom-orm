import { defineBufferIdentitySuite } from "../helpers/buffer-identity-suite";

defineBufferIdentitySuite("SQLite", () => ({ type: "sqlite", database: ":memory:" }));
