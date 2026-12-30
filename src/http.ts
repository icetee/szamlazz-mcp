#!/usr/bin/env node
// Web mode entry point: a hosted MCP server (Streamable HTTP at /mcp, behind OAuth) with a browser setup page
// for exactly one company. The Agent API key is stored encrypted with SZAMLAZZ_MASTER_KEY.
//
//   SZAMLAZZ_MASTER_KEY  required: 32 bytes, base64 (node dist/http.js --generate-key)
//   BASE_URL             public https URL (default http://localhost:PORT)
//   PORT, HOST           default 8080, 0.0.0.0
//   SZAMLAZZ_DATA_DIR    where state.json lives (default ./data)
//   SZAMLAZZ_SETUP_CODE  optional fixed setup code; otherwise one is generated and logged
//   ALLOWED_REDIRECT_HOSTS  comma-separated OAuth redirect hosts (default: well-known MCP clients and localhost)
import { createServer as createHttpServer } from "node:http";
import { resolve } from "node:path";
import { useExternalConfig } from "./config.js";
import { generateMasterKey, MasterKeyError, parseMasterKey } from "./web/crypto.js";
import { WebState } from "./web/state.js";
import { createWebApp, DEFAULT_REDIRECT_HOSTS } from "./web/app.js";

if (process.argv.includes("--generate-key")) {
  console.log(generateMasterKey());
  process.exit(0);
}

const log = (m: string) => console.error(`[szamlazz-mcp ${new Date().toISOString()}] ${m}`);

try {
  const port = Number(process.env.PORT || 8080);
  const host = process.env.HOST || "0.0.0.0";
  const baseUrl = process.env.BASE_URL || `http://localhost:${port}`;
  const dataDir = resolve(process.env.SZAMLAZZ_DATA_DIR || "data");
  const masterKey = parseMasterKey(process.env.SZAMLAZZ_MASTER_KEY);
  const state = new WebState(dataDir, masterKey);
  useExternalConfig(() => state.toolConfig());

  const app = createWebApp({
    baseUrl,
    state,
    setupCode: process.env.SZAMLAZZ_SETUP_CODE?.trim().toUpperCase() || undefined,
    allowedRedirectHosts: process.env.ALLOWED_REDIRECT_HOSTS ? process.env.ALLOWED_REDIRECT_HOSTS.split(",").map((h) => h.trim().toLowerCase()).filter(Boolean) : DEFAULT_REDIRECT_HOSTS,
    log,
  });

  const server = createHttpServer(app);
  server.listen(port, host, () => log(`fut: http://${host}:${port}, nyilvános URL: ${baseUrl}, adatmappa: ${dataDir}`));
  const stop = () => server.close(() => process.exit(0));
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
} catch (err) {
  log(err instanceof MasterKeyError ? err.message : `indítási hiba: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
