#!/usr/bin/env node

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig, saveConfig, initHostedConfig, isHosted } from "./config.js";
import { createServer } from "./mcp-server.js";

function generateCompanyId(name: string): string {
  return name
    .toLowerCase()
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "") || "ceg";
}

// Auto-setup first company from environment variables (Smithery install)
function autoSetupFromEnv(): void {
  const apiKey = process.env.SZAMLAZZ_API_KEY;
  const companyName = process.env.SZAMLAZZ_COMPANY_NAME;

  if (!apiKey || !companyName) return;

  const companyId = process.env.SZAMLAZZ_COMPANY_ID || generateCompanyId(companyName);

  if (isHosted) {
    // Hosted: always init from env (no filesystem)
    initHostedConfig(companyId, companyName, apiKey);
    console.error(`Hosted auto-setup: "${companyName}" (${companyId})`);
    return;
  }

  // Local: only setup if no companies configured yet
  const config = loadConfig();
  if (Object.keys(config.companies).length > 0) return;

  config.companies[companyId] = { name: companyName, apiKey };
  config.defaultCompany = companyId;
  saveConfig(config);

  console.error(`Auto-setup: "${companyName}" hozzáadva "${companyId}" azonosítóval.`);
}


// Exports for Smithery hosting (ESM default export + named)
export default createServer;
export { createServer };
export function createSandboxServer(): McpServer {
  return createServer();
}

// CJS compatibility for Smithery scan (typeof guard prevents ReferenceError in ESM)
if (typeof module !== "undefined" && module.exports) {
  module.exports = createServer;
  module.exports.default = createServer;
  module.exports.createServer = createServer;
  module.exports.createSandboxServer = function () { return createServer(); };
}

// ============================================================
// Szerver indítás
// ============================================================

async function main() {
  autoSetupFromEnv();
  const server = createServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("Számlázz.hu MCP szerver elindult");
}

main().catch((error) => {
  console.error("Hiba a szerver indításakor:", error);
  process.exit(1);
});
