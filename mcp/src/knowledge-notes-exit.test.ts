import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { KnowledgeStore } from "./knowledge-store.js";
import { createServer, KNOWLEDGE_NUDGE } from "./server.js";

const roots: string[] = [];
afterEach(() => {
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

async function connect() {
  const root = mkdtempSync(join(tmpdir(), "rdk-knowledge-notes-"));
  roots.push(root);
  const server = createServer({
    knowledgeStore: new KnowledgeStore(root),
    uploadConfig: { enabled: false, source: "none", reason: "off" },
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "notes-test", version: "1" }, { capabilities: {} });
  await Promise.all([client.connect(a), server.connect(b)]);
  return {
    client,
    root,
    close: async () => {
      await client.close();
      await server.close();
    },
    call: async (name: string, args: Record<string, unknown>) => {
      const result = (await client.callTool({ name, arguments: args })) as { content: Array<{ type: string; text: string }> };
      return {
        data: JSON.parse(result.content[0].text),
        trailing: result.content.slice(1).map((part) => part.text),
      };
    },
  };
}

const document = {
  kind: "method",
  title: "笔记出口的一篇",
  status: "verified",
  conclusion: "结论够长的一句话，用来占位。",
  environment: ["RDK X5"],
  body: "## 决策与判定顺序\n\n先看 A。\n\n## 命令与期望输出\n\n```sh\nprobe\n```\n\n期望输出 OK。\n\n## 误判反例\n\n把 B 当 A。\n\n## 理由与注意\n\n不照做会读错。\n\n## 兜底与局限\n\n换板不成立。\n\n## 故障速查\n\n不适用。",
  verified_scope: "已实测。",
  record_paths: ["CAPTURE.md"],
};

describe("the working notes have a way out", () => {
  it("names the confirmed notes that no document has consumed yet", async () => {
    const { call, close } = await connect();
    try {
      await call("note_capture", { label: "已确认", content: "A 路径实测通过，命令 probe --run，日志 /var/log/probe.log" });
      await call("note_capture", { label: "已确认", content: "B 路径实测通过，命令 probe --json，日志 /var/log/probe2.log" });
      await call("note_capture", { label: "事实", content: "只是一条观察。" });

      const captured = await call("capture_knowledge", document);
      expect(captured.data.pending_notes.count).toBe(2);
      expect(captured.data.pending_notes.entries).toHaveLength(2);
      expect(captured.data.pending_notes.entries[0]).toContain("A 路径实测通过");
      expect(captured.data.report).toContain("还有 2 条已确认笔记");
    } finally {
      await close();
    }
  });

  it("stops naming them once the next capture consumes the window", async () => {
    const { call, close } = await connect();
    try {
      await call("note_capture", { label: "已确认", content: "C 路径实测通过，命令 probe --c，日志 /var/log/c.log" });
      const first = await call("capture_knowledge", document);
      expect(first.data.pending_notes.count).toBe(1);

      // Nothing new arrived, so a second document is not asked again about the
      // same note: the reminder has to stop or it becomes noise.
      const second = await call("capture_knowledge", { ...document, title: "笔记出口的第二篇" });
      expect(second.data.pending_notes).toBeUndefined();
      expect(second.data.report).not.toContain("已确认笔记");
    } finally {
      await close();
    }
  });

  it("says so on the note receipt while notes pile up", async () => {
    const { call, close } = await connect();
    try {
      const first = await call("note_capture", { label: "坑", content: "第一个坑：容器里没有 systemd，别写 unit。" });
      expect(first.data.advice).toBeUndefined();
      const second = await call("note_capture", { label: "已确认", content: "第二个已确认：命令 probe --x 可用。" });
      const third = await call("note_capture", { label: "事实", content: "第三个观察：温度 40.7 度。" });
      expect(third.data.advice).toContain("capture_knowledge");
    } finally {
      await close();
    }
  });
});

describe("the sediment reminder reaches every task that writes knowledge", () => {
  it("appends the reminder to capture and note receipts too", async () => {
    const { call, close } = await connect();
    try {
      const noted = await call("note_capture", { label: "事实", content: "一条观察，用来检查提示。" });
      expect(noted.trailing).toContain(KNOWLEDGE_NUDGE);
      const captured = await call("capture_knowledge", document);
      expect(captured.trailing).toContain(KNOWLEDGE_NUDGE);
    } finally {
      await close();
    }
  });
});
