import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const reader = fileURLToPath(new URL("../../tools/knowledge-reader/server.mjs", import.meta.url));

function runReader(env, input) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [reader], { env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(input);
  });
}

test("a large knowledge_get reply is complete even when the client closes stdin immediately", async () => {
  const body = "大".repeat(700_000); // > 2 MB UTF-8, larger than one pipe buffer
  const id = "a".repeat(32);
  const server = createServer((request, response) => {
    if (request.url === `/read/admin/documents/${id}`) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ id, title: "大文档", body }));
      return;
    }
    response.writeHead(404, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: "not_found" }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  try {
    const input = [
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } }),
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "knowledge_get", arguments: { id } } }),
      "",
    ].join("\n");
    const result = await runReader(
      { RDK_KNOWLEDGE_READ_URL: `http://127.0.0.1:${port}/read`, RDK_KNOWLEDGE_READ_TOKEN: "test-token" },
      input,
    );
    assert.equal(result.code, 0, result.stderr);
    const lines = result.stdout.trim().split("\n").map((line) => JSON.parse(line));
    assert.equal(lines.length, 2);
    const payload = JSON.parse(lines[1].result.content[0].text);
    assert.equal(payload.body.length, body.length);
    assert.equal(payload.body, body);
  } finally {
    server.close();
  }
});

test("initialize negotiates a supported protocol version instead of echoing an unknown one", async () => {
  const result = await runReader(
    { RDK_KNOWLEDGE_READ_URL: "http://127.0.0.1:9/read", RDK_KNOWLEDGE_READ_TOKEN: "test-token" },
    `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2099-01-01" } })}\n`,
  );
  assert.equal(result.code, 0, result.stderr);
  const reply = JSON.parse(result.stdout.trim());
  assert.equal(reply.result.protocolVersion, "2025-06-18");
});
