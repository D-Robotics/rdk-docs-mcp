import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "./server.js";

const client = new Client({ name: "rdk-public-catalog-smoke", version: "1" });
const server = createServer();
const [a, b] = InMemoryTransport.createLinkedPair();

async function call(name: string, args: Record<string, unknown>) {
  const result = await client.callTool({ name, arguments: args });
  const text = (result.content as Array<{ type: string; text?: string }>).find(x => x.type === "text")?.text;
  assert(!result.isError && text, `${name}: ${text ?? "no result"}`);
  return JSON.parse(text);
}

try {
  await Promise.all([client.connect(a), server.connect(b)]);
  const results = await Promise.allSettled([
    (async () => {
      const data = await call("search_models", { query: "YOLO11", task: "object-detection", board: "x5", verified_only: true, limit: 2 });
      assert(data.matches.length > 0 && data.matches.every((x: { board: string; board_verified: boolean; assets: { format: string }[] }) =>
        x.board === "x5" && x.board_verified && x.assets.some(a => a.format === "BIN")));
      console.log(`PASS  model-zoo  ${data.total} board-verified X5 YOLO11 detection variants`);
    })(),
    (async () => {
      const data = await call("search_skills", { query: "x5-runtime-perf-eval", limit: 1 });
      assert.equal(data.source, "marketplace");
      const hit = data.matches[0];
      assert.equal(hit?.display_name, "x5-runtime-perf-eval");
      const detail = await call("get_skill", { skill_id: hit.skill_id, include_content: true });
      assert.equal(detail.skill_id, hit.skill_id);
      assert.equal(detail.content.status, "available");
      assert.equal(detail.content.version, detail.version);
      assert.match(detail.content.markdown, /x5-runtime-perf-eval/);
      console.log(`PASS  marketplace  skill ${detail.skill_id}, v${detail.version}, SKILL.md readable`);
    })(),
  ]);
  for (const result of results) if (result.status === "rejected") {
    console.error(result.reason);
    process.exitCode = 1;
  }
} finally { await client.close(); }
