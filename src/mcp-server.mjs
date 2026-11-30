#!/usr/bin/env node
/**
 * Front Door A — Read-only MCP Server for the Veritas Query Layer.
 *
 * Exposes ONLY the read-only operations supported by VeritasQueryEngine,
 * using the canonical tool names and schemas exported by src/query-engine.mjs.
 * Returns the exact same JSON response shape as Front Door B (Plain Local API).
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { QUERY_ENGINE_TOOLS, VeritasQueryEngine } from "./query-engine.mjs";
import { VeritasStore } from "./storage.mjs";
import { GatewayClient } from "./gateway/gateway-client.mjs";

const TOOLS_BY_NAME = new Map(QUERY_ENGINE_TOOLS.map((t) => [t.name, t]));

export function createVeritasMcpServer(executor) {
  if (!executor || typeof executor.execute !== "function") {
    throw new TypeError("createVeritasMcpServer requires an executor with execute(method, params)");
  }

  const server = new Server(
    { name: "helmian-veritas", version: "1.0.0" },
    { capabilities: { tools: {} } }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: QUERY_ENGINE_TOOLS.map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema
    }))
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const toolName = request.params?.name;
    const tool = TOOLS_BY_NAME.get(toolName);
    if (!tool) {
      const errorPayload = {
        ok: false,
        results: [],
        total_matches: 0,
        reason_code: "UNKNOWN_TOOL",
        error: `Tool not found: ${String(toolName)}`
      };
      return {
        isError: true,
        content: [{ type: "text", text: JSON.stringify(errorPayload) }]
      };
    }

    try {
      const result = await executor.execute(tool.method, request.params?.arguments || {});
      return {
        isError: result?.ok === false,
        content: [{ type: "text", text: JSON.stringify(result) }]
      };
    } catch (err) {
      const errorPayload = {
        ok: false,
        results: [],
        total_matches: 0,
        reason_code: "GATEWAY_UNAVAILABLE",
        error: err?.message || "Gateway execution failed"
      };
      return {
        isError: true,
        content: [{ type: "text", text: JSON.stringify(errorPayload) }]
      };
    }
  });

  return server;
}

export async function runMcpServerStdio() {
  let executor;
  if (process.env.VERITAS_SQLITE_PATH) {
    const fileBytes = fs.readFileSync(path.resolve(process.env.VERITAS_SQLITE_PATH));
    const store = await VeritasStore.open({ initialBytes: fileBytes, autoPersist: false });
    executor = new VeritasQueryEngine(store);
  } else {
    executor = new GatewayClient(process.env.VERITAS_GATEWAY_URL || "http://127.0.0.1:19471");
  }

  const server = createVeritasMcpServer(executor);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  return server;
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  await runMcpServerStdio();
}
