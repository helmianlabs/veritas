#!/usr/bin/env node
/**
 * Veritas Query Layer entry point.
 * Exports the core deterministic query engine, storage, and front-door modules,
 * and launches Front Door A (read-only MCP server over stdio) when invoked directly.
 */

import path from "node:path";
import { fileURLToPath } from "node:url";

export { SCHEMA_SQL, SCHEMA_VERSION } from "./schema.mjs";
export { computeSha256Hex, toUint8Array } from "./hash.mjs";
export { VeritasStore, ExtensionStoragePersistence } from "./storage.mjs";
export {
  VeritasQueryEngine,
  QUERY_ENGINE_TOOLS,
  VALID_NODE_TYPES,
  ALLOWED_FILTERS
} from "./query-engine.mjs";
export { createLocalApiServer, startLocalApiServer } from "./local-api.mjs";
export { createVeritasMcpServer, runMcpServerStdio } from "./mcp-server.mjs";
export { GatewayClient } from "./gateway/gateway-client.mjs";
export { encodeNativeMessage, NativeMessageDecoder } from "./gateway/native-messaging.mjs";

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  const { runMcpServerStdio } = await import("./mcp-server.mjs");
  await runMcpServerStdio();
}
