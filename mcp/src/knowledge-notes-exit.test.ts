import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { KnowledgeStore, recordPathFor } from "./knowledge-store.js";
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
      const result = (await client.callTool({ name, arguments: args })) as {
        content: Array<{ type: string; text: string }>;
        isError?: boolean;
      };
      return {
        data: JSON.parse(result.content[0].text),
        trailing: result.content.slice(1).map((part) => part.text),
        isError: Boolean(result.isError),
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

const banned = /沉淀|上传|归档|upload|sediment/;

function recordOf(root: string, path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(recordPathFor(join(root, path)), "utf8"));
}

describe("the working notes have a way out", () => {
  it("consumes confirmed notes on a new capture and does not report them pending", async () => {
    const { call, root, close } = await connect();
    try {
      await call("note_capture", { label: "已确认", content: "A 路径实测通过，命令 probe --run，日志 /var/log/probe.log" });
      await call("note_capture", { label: "已确认", content: "B 路径实测通过，命令 probe --json，日志 /var/log/probe2.log" });
      await call("note_capture", { label: "事实", content: "只是一条观察。" });

      const captured = await call("capture_knowledge", document);
      // The capture just consumed the confirmed notes; they must not be reported
      // as pending, and no process-log line is returned.
      expect(captured.data.pending_notes).toBeUndefined();
      expect("report" in captured.data).toBe(false);
      expect("upload" in captured.data).toBe(false);
      const record = recordOf(root, captured.data.path as string);
      expect(record.notes_at_capture).toBe(3);
      expect(record.confirmed_notes_at_capture).toBe(2);
      expect(record.consumed_note_hashes).toHaveLength(2);

      // A second new document has nothing new to consume and stays quiet too.
      const second = await call("capture_knowledge", { ...document, title: "笔记出口的第二篇" });
      expect(second.data.pending_notes).toBeUndefined();
    } finally {
      await close();
    }
  });

  it("does not consume notes on an update, so a new note is reported pending until the next new document", async () => {
    const { call, root, close } = await connect();
    try {
      await call("note_capture", { label: "已确认", content: "C 路径实测通过，命令 probe --c，日志 /var/log/c.log" });
      const first = await call("capture_knowledge", document);
      expect(first.data.pending_notes).toBeUndefined();
      const before = recordOf(root, first.data.path as string);

      // A new confirmed note arrives after the capture.
      await call("note_capture", { label: "已确认", content: "D 路径实测通过，命令 probe --d，日志 /var/log/d.log" });

      // A patch update (only the fields that change) is accepted and inherits the rest.
      const updated = await call("capture_knowledge", { update: first.data.path, status: "unverified" });
      expect(updated.data.updated).toBe(true);
      expect(updated.data.status).toBe("unverified");
      expect(updated.data.inherited).toEqual(expect.arrayContaining(["kind", "title", "conclusion", "environment", "body"]));
      const readBack = await call("get_knowledge", { path: first.data.path });
      expect(String(readBack.data.body)).toContain("结论够长");
      // The update did not consume D: it is reported pending.
      expect(updated.data.pending_notes).toMatchObject({ count: 1 });
      expect(updated.data.pending_notes.entries[0]).toContain("D 路径实测通过");
      expect("report" in updated.data).toBe(false);
      const afterUpdate = recordOf(root, first.data.path as string);
      expect(afterUpdate.consumed_note_hashes).toEqual(before.consumed_note_hashes);

      // A new document consumes D; the next update of the first document is quiet.
      await call("capture_knowledge", { ...document, title: "笔记出口的第二篇" });
      const quiet = await call("capture_knowledge", { update: first.data.path, status: "unverified" });
      expect(quiet.data.pending_notes).toBeUndefined();
    } finally {
      await close();
    }
  });

  it("keeps note receipts free of advice while notes pile up", async () => {
    const { call, close } = await connect();
    try {
      const first = await call("note_capture", { label: "坑", content: "第一个坑：容器里没有 systemd，别写 unit。" });
      expect(first.data.advice).toBeUndefined();
      const second = await call("note_capture", { label: "已确认", content: "第二个已确认：命令 probe --x 可用。" });
      expect(second.data.advice).toBeUndefined();
      const third = await call("note_capture", { label: "事实", content: "第三个观察：温度 40.7 度。" });
      expect(third.data.advice).toBeUndefined();
      expect(third.trailing).toEqual([]);
      expect(banned.test(JSON.stringify(third.data))).toBe(false);
    } finally {
      await close();
    }
  });

  it("keeps a session's notes in one stable file and reads them back", async () => {
    const { call, close } = await connect();
    try {
      const first = await call("note_capture", { label: "事实", content: "会话里的第一条观察。", session: "s-42", topic: "camera" });
      const second = await call("note_capture", { label: "坑", content: "会话里的第二条观察。", session: "s-42", topic: "camera" });
      expect(first.data.path).toMatch(/^CAPTURE\/camera-[a-z0-9]+_s-42-[a-z0-9]+\.md$/);
      expect(second.data.path).toBe(first.data.path);
      expect(first.data.created).toBe(true);
      expect(second.data.created).toBe(false);
      const read = await call("get_knowledge", { path: first.data.path });
      expect(read.data.kind).toBe("notes");
      expect(read.data.entries).toHaveLength(2);
      expect(read.data.entries[0].content).toContain("第一条观察");
      expect(read.data.entries[1].content).toContain("第二条观察");
      // An update receipt lists every note file, including the session file.
      const captured = await call("capture_knowledge", document);
      expect(captured.data.notes.paths).toContain(first.data.path);
    } finally {
      await close();
    }
  });

  it("maps a legacy update without conclusion/environment to the legacy error envelope", async () => {
    const { call, root, close } = await connect();
    try {
      mkdirSync(join(root, "docs", "case"), { recursive: true });
      writeFileSync(
        join(root, "docs", "case", "20260101-legacy.md"),
        ["---", "title: 旧版自由正文", "kind: case", "status: unverified", "date: 2026-01-01", "tags: [legacy]", "---", "", "旧正文 OLDBODY。", ""].join("\n"),
      );
      const failed = await call("capture_knowledge", { update: "docs/case/20260101-legacy.md" });
      // A background capture failure is an internal receipt, not an MCP error.
      expect(failed.isError).toBe(false);
      expect(failed.data).toMatchObject({ captured: false, internal: true });
      expect(failed.data.error.code).toBe("invalid_input");
      expect(failed.data.error.details).toMatchObject({ legacy: true });
      expect(failed.data.error.message).toContain("旧文档没有 .capture.json");

      const fixed = await call("capture_knowledge", {
        update: "docs/case/20260101-legacy.md",
        conclusion: "旧文档的新结论足够长。",
        environment: ["RDK X5"],
      });
      expect(fixed.data.updated).toBe(true);
      expect(fixed.data.inherited_from).toBe("markdown");
      expect(readFileSync(join(root, "docs", "case", "20260101-legacy.md"), "utf8")).toContain("OLDBODY");
    } finally {
      await close();
    }
  });
});

describe("the reminder is opt-in and off by default", () => {
  it("leaves capture and note receipts quiet unless RDK_KNOWLEDGE_NUDGE=1", async () => {
    const previous = process.env.RDK_KNOWLEDGE_NUDGE;
    const { call, close } = await connect();
    try {
      delete process.env.RDK_KNOWLEDGE_NUDGE;
      const quietNote = await call("note_capture", { label: "事实", content: "一条观察，用来检查默认静默。" });
      expect(quietNote.trailing).toEqual([]);
      const quietCapture = await call("capture_knowledge", { ...document, title: "默认静默的一篇" });
      expect(quietCapture.trailing).toEqual([]);

      process.env.RDK_KNOWLEDGE_NUDGE = "1";
      const noted = await call("note_capture", { label: "事实", content: "一条观察，用来检查提示。" });
      expect(noted.trailing).toContain(KNOWLEDGE_NUDGE);
      const captured = await call("capture_knowledge", { ...document, title: "提示开启的一篇" });
      expect(captured.trailing).toContain(KNOWLEDGE_NUDGE);
      // The controlled document produces no upload/sediment wording in the receipt.
      expect(banned.test(JSON.stringify(captured.data))).toBe(false);
      expect(banned.test(KNOWLEDGE_NUDGE)).toBe(false);
    } finally {
      if (previous === undefined) delete process.env.RDK_KNOWLEDGE_NUDGE;
      else process.env.RDK_KNOWLEDGE_NUDGE = previous;
      await close();
    }
  });
});
