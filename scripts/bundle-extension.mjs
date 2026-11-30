#!/usr/bin/env node
/**
 * Builds the self-contained Chrome MV3 extension bundle inside extension/:
 *   - Copies sql-wasm-browser.wasm -> extension/vendor/sql-wasm-browser.wasm
 *   - Wraps sql-wasm-browser.js as an ESM module -> extension/vendor/sql-wasm-browser.mjs
 *   - Copies shared deterministic modules (schema, hash, storage, query-engine) -> extension/lib/
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const vendorDir = path.join(root, "extension", "vendor");
const libDir = path.join(root, "extension", "lib");
const sqlJsDist = path.join(root, "node_modules", "sql.js", "dist");

fs.mkdirSync(vendorDir, { recursive: true });
fs.mkdirSync(libDir, { recursive: true });

fs.copyFileSync(
  path.join(sqlJsDist, "sql-wasm-browser.wasm"),
  path.join(vendorDir, "sql-wasm-browser.wasm")
);

const rawSqlJs = fs.readFileSync(path.join(sqlJsDist, "sql-wasm-browser.js"), "utf8");
const esmWrapper = [
  "// Auto-generated ESM wrapper for sql.js sql-wasm-browser.js (no eval, MV3 safe).",
  "let module = { exports: {} };",
  "let exports = module.exports;",
  rawSqlJs,
  "const _veritasInitSqlJs = module.exports?.default || module.exports;",
  "export default _veritasInitSqlJs;",
  ""
].join("\n");

fs.writeFileSync(path.join(vendorDir, "sql-wasm-browser.mjs"), esmWrapper, "utf8");

for (const file of ["schema.mjs", "hash.mjs", "storage.mjs", "query-engine.mjs"]) {
  fs.copyFileSync(path.join(root, "src", file), path.join(libDir, file));
}

console.log("Bundled Veritas Chrome MV3 extension assets into extension/vendor and extension/lib.");
