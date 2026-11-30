# Chrome Native Messaging Gateway Setup

A browser extension cannot open a listening TCP port. Veritas uses **Chrome Native Messaging** through the local companion process (`src/gateway/native-host.mjs`) to bridge the Chrome MV3 extension's SQLite-WASM knowledge base to:

- **Front Door B (Plain Local API):** `http://127.0.0.1:19471` (bound strictly to `127.0.0.1`, read-only)
- **Front Door A (MCP Server):** `src/mcp-server.mjs` over stdio, calling the companion gateway over `127.0.0.1`

---

## 1. Install Dependencies and Bundle Extension Assets

From the repository root:

```bash
npm install
npm run bundle:extension
```

This populates:
- `extension/vendor/sql-wasm-browser.wasm`
- `extension/vendor/sql-wasm-browser.mjs`
- `extension/lib/{schema,hash,storage,query-engine}.mjs`

---

## 2. Load the Extension in Chrome and Copy Its Extension ID

1. Open `chrome://extensions`.
2. Enable **Developer mode**.
3. Click **Load unpacked** and select the `extension/` directory of this repository.
4. Copy the 32-character **Extension ID** shown on the extension card (for example `abcdefghijklmnopqrstuvwxyzabcdef`).

---

## 3. Create the Native Messaging Host Manifest

Start from `native-host/com.helmian.veritas.gateway.json` and replace both placeholders:

- `path`: absolute path to the platform launcher:
  - Windows: `C:\\absolute\\path\\to\\veritas\\native-host\\veritas-gateway-host.cmd`
  - macOS / Linux: `/absolute/path/to/veritas/native-host/veritas-gateway-host.sh` (ensure `chmod +x native-host/veritas-gateway-host.sh`)
- `allowed_origins`: `["chrome-extension://<YOUR_EXTENSION_ID>/"]`

Example (Windows):

```json
{
  "name": "com.helmian.veritas.gateway",
  "description": "Veritas local companion gateway bridging Chrome extension SQLite-WASM query engine to localhost API and MCP server.",
  "path": "C:\\Users\\troyh\\workspace\\veritas\\native-host\\veritas-gateway-host.cmd",
  "type": "stdio",
  "allowed_origins": [
    "chrome-extension://abcdefghijklmnopqrstuvwxyzabcdef/"
  ]
}
```

> **Note:** On Windows, `path` must be an absolute path to the `.cmd` file (double backslashes in JSON). On macOS/Linux, `path` must be an absolute path to the executable `.sh` file.

---

## 4. Register the Native Messaging Host

### Windows (Current User — no Admin required)

Save the manifest JSON (for example at `%LOCALAPPDATA%\Veritas\com.helmian.veritas.gateway.json`) and register its absolute path as the default value of the Chrome NativeMessagingHosts registry key:

```powershell
reg add "HKCU\Software\Google\Chrome\NativeMessagingHosts\com.helmian.veritas.gateway" /ve /t REG_SZ /d "$env:LOCALAPPDATA\Veritas\com.helmian.veritas.gateway.json" /f
```

For Microsoft Edge, also register:

```powershell
reg add "HKCU\Software\Microsoft\Edge\NativeMessagingHosts\com.helmian.veritas.gateway" /ve /t REG_SZ /d "$env:LOCALAPPDATA\Veritas\com.helmian.veritas.gateway.json" /f
```

### macOS (Current User)

Copy the manifest JSON to:

```text
~/Library/Application Support/Google/Chrome/NativeMessagingHosts/com.helmian.veritas.gateway.json
```

### Linux (Current User)

Copy the manifest JSON to:

```text
~/.config/google-chrome/NativeMessagingHosts/com.helmian.veritas.gateway.json
```

---

## 5. Verify Connection and Query Through Both Front Doors

Reload the extension in `chrome://extensions`. The service worker calls `chrome.runtime.connectNative("com.helmian.veritas.gateway")`, which launches `src/gateway/native-host.mjs` and opens Front Door B on `http://127.0.0.1:19471` (override port with `VERITAS_GATEWAY_PORT`).

### Front Door B — Plain Local API (`127.0.0.1` only)

```bash
curl -s -X POST http://127.0.0.1:19471/query \
  -H "Content-Type: application/json" \
  -d '{"node_type":"claim","filters":{"status":"named_gap"},"depth":1}'
```

Read-only endpoints:
- `POST /query` (or `GET /query?node_type=...&filters=...&depth=1`)
- `GET /gaps`
- `GET /artifacts/:artifact_id/verify`

### Front Door A — MCP Server (stdio)

Configure your MCP client (Claude Desktop, Cursor, Codex, etc.):

```json
{
  "mcpServers": {
    "veritas": {
      "command": "node",
      "args": ["/absolute/path/to/veritas/src/mcp-server.mjs"],
      "env": {
        "VERITAS_GATEWAY_URL": "http://127.0.0.1:19471"
      }
    }
  }
}
```

Exposed read-only MCP tools (matching `src/query-engine.mjs`):
- `veritas_query`
- `veritas_list_gaps`
- `veritas_verify_artifact`
