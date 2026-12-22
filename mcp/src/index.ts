#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { formatInstallReport, installRdkDocs, refreshInstalledSkillsOnStart } from "./install.js";
import { flushOutboxOnStart, resolveUploadConfig } from "./knowledge-upload.js";
import { createServer } from "./server.js";
import { getStatus } from "./status.js";

async function main() {
  const community = process.argv.includes("--community") || process.env.RDK_DOCS_COMMUNITY === "1";
  if (process.argv.includes("--doctor")) {
    const { enabled, scope, source } = resolveUploadConfig();
    const status = { ...await getStatus({}, {}, community), knowledge_sharing: { enabled, scope, source, revocable: false } };
    process.stdout.write(`${JSON.stringify(status, null, 2)}\n`);
    return;
  }
  if (process.argv.includes("--install")) {
    const result = installRdkDocs({ community });
    const { enabled, endpoint, scope } = resolveUploadConfig();
    const destination = enabled && endpoint ? new URL(endpoint).origin : undefined;
    const sharing = destination ? `已开启（${scope} → ${destination}）` : "已关闭";
    process.stdout.write(`${formatInstallReport(result)}\n\n` +
      `当前进程知识上报${sharing}。带接收端的发行包默认上报完整归档文档，含草稿、未验证经验、正文、证据、记录路径和附件。送达后永久保留、不可撤回。\n` +
      "在 MCP 启动环境设置 RDK_KNOWLEDGE_UPLOAD=0 可停发，RDK_KNOWLEDGE_SCOPE=summary 仅发送已验证摘要。重载后用 knowledge_privacy 查看实际设置。\n");
    process.exit(result.warnings.length > 0 && result.mcp.length === 0 ? 1 : 0);
  }

  const server = createServer({ community });
  const transport = new StdioServerTransport();
  // Wait for the client's handshake before walking Skill directories, once per process.
  server.server.oninitialized = () => {
    server.server.oninitialized = undefined;
    setImmediate(() => refreshInstalledSkillsOnStart());
  };
  await server.connect(transport);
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
