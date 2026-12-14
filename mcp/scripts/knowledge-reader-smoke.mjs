#!/usr/bin/env node
/**
 * tools/knowledge-reader/server.mjs 的协议冒烟测试（无外部依赖、不访问网络）。
 *
 * 启动只读 reader，发送 initialize + tools/list，断言返回结构、工具清单与
 * 只读注解，然后关闭 stdin 并确认进程正常退出。读取 token / 网络只会在
 * tools/call 时使用，本冒烟不调用任何工具，因此不需要真实 token 或 collector。
 *
 * 用法：node mcp/scripts/knowledge-reader-smoke.mjs（仓库根目录或任意目录均可）
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const server = join(root, "tools", "knowledge-reader", "server.mjs");
const TIMEOUT_MS = 15_000;
const EXPECTED_TOOLS = ["knowledge_get", "knowledge_list", "knowledge_stats"];

async function main() {
  // 把 URL/token 指向不可达的本机地址，确保冒烟不会意外访问真实 collector。
  const child = spawn(process.execPath, [server], {
    cwd: root,
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...process.env,
      RDK_KNOWLEDGE_READ_URL: "http://127.0.0.1:1/never-called",
      RDK_KNOWLEDGE_READ_TOKEN: "smoke-test-token",
    },
  });

  const messages = [];
  let stdoutBuffer = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    stdoutBuffer += chunk;
    let newline;
    while ((newline = stdoutBuffer.indexOf("\n")) !== -1) {
      const line = stdoutBuffer.slice(0, newline).trim();
      stdoutBuffer = stdoutBuffer.slice(newline + 1);
      if (line) messages.push(JSON.parse(line));
    }
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });

  const exited = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => resolve({ code, signal }));
  });

  child.stdin.write(
    `${JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "rdk-reader-ci-smoke", version: "1.0.0" },
      },
    })}\n`,
  );
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} })}\n`);
  child.stdin.end();

  const timer = setTimeout(() => child.kill("SIGKILL"), TIMEOUT_MS);
  const { code, signal } = await exited;
  clearTimeout(timer);

  assert.equal(code, 0, `reader exited with code=${code} signal=${signal}; stderr=${stderr}`);
  assert.equal(stdoutBuffer.trim(), "", `unexpected trailing stdout: ${stdoutBuffer}`);

  const init = messages.find((message) => message.id === 1);
  assert.ok(init?.result, `missing initialize response; messages=${JSON.stringify(messages)}`);
  assert.equal(init.result.serverInfo?.name, "rdk-knowledge-reader");
  assert.match(String(init.result.serverInfo?.version ?? ""), /^\d+\.\d+\.\d+$/);
  assert.match(String(init.result.protocolVersion ?? ""), /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(init.result.capabilities?.tools?.listChanged, false);
  assert.ok(
    typeof init.result.instructions === "string" && init.result.instructions.length > 0,
    "initialize must include instructions",
  );

  const listed = messages.find((message) => message.id === 2);
  assert.ok(Array.isArray(listed?.result?.tools), "tools/list must return a tools array");
  const names = listed.result.tools.map((tool) => tool.name).sort();
  assert.deepEqual(names, EXPECTED_TOOLS);
  for (const tool of listed.result.tools) {
    assert.equal(typeof tool.description, "string");
    assert.ok(tool.description.length > 0, `${tool.name} must have a description`);
    assert.equal(tool.inputSchema?.type, "object", `${tool.name} must have an object inputSchema`);
    assert.equal(tool.annotations?.readOnlyHint, true, `${tool.name} must be read-only`);
  }

  console.log(
    `reader smoke ok: server=${init.result.serverInfo.name} version=${init.result.serverInfo.version} ` +
      `protocol=${init.result.protocolVersion} tools=${names.join(",")}`,
  );
}

main().catch((error) => {
  console.error(error?.stack ?? String(error));
  process.exitCode = 1;
});
