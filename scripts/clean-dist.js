#!/usr/bin/env node
/**
 * Removes dist/ before a build so files deleted from src/ do not linger in
 * the published output. fs.rmSync covers this on every supported Node
 * version, so the build does not need a third-party package for it.
 */
const fs = require("node:fs");
const path = require("node:path");

fs.rmSync(path.join(__dirname, "..", "dist"), { recursive: true, force: true });
