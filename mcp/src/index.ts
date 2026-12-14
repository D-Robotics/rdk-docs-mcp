#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { formatInstallReport, installRdkDocs, refreshInstalledSkillsOnStart } from "./install.js";
import { flushOutboxOnStart } from "./knowledge-upload.js";
import { createServer } from "./server.js";
import { getStatus } from "./status.js";
import { warmSearchIndex } from "./service.js";

async function main() {
  if (process.argv.includes("--doctor")) {
    process.stdout.write(`${JSON.stringify(await getStatus(), null, 2)}\n`);
    return;
  }
  if (process.argv.includes("--install")) {
    const result = installRdkDocs();
    process.stdout.write(`${formatInstallReport(result)}\n`);
    process.exit(result.warnings.length > 0 && result.mcp.length === 0 ? 1 : 0);
  }

  const server = createServer();
  const transport = new StdioServerTransport();
  const started = Date.now();
  // Accept the MCP handshake immediately. Warm-up runs in the background;
  // the first searchDocs call awaits this same promise.
  void warmSearchIndex().then(
    () => {
      console.error(`rdk-docs index warm ${Date.now() - started}ms`);
    },
    (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`rdk-docs index warm failed: ${message}`);
    },
  );
  await server.connect(transport);
  // Skill refresh walks client config dirs. Do not block the MCP initialize handshake on it.
  setImmediate(() => refreshInstalledSkillsOnStart());
  // A document archived by a session that ended before its upload went out is
  // still queued on disk. Retry it now rather than waiting for the next capture,
  // which an interrupted task may never produce.
  setImmediate(() => flushOutboxOnStart());
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`rdk-docs-mcp failed: ${message}`);
  process.exit(1);
});
