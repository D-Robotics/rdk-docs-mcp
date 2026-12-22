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
  it("filters by an exact environment entry, independently of matching titles and tags", async () => {
    const { call, root, close } = await connect();
    try {
      await call("capture_knowledge", { ...document, title: "X5 相机掉帧", tags: ["x5"], environment: ["RDK X50"] });
      const x5 = await call("capture_knowledge", {
        ...document, title: "复测采集端", conclusion: "相机掉帧时采集端存在限速。", environment: ["RDK X5", "Ubuntu 22.04"],
      });
      const query = "X5 相机掉帧";
      expect((await call("search_knowledge", { query })).data.total_hits).toBe(2);
      const filtered = await call("search_knowledge", { query, environment: "rdk x5", status: "verified" });
      expect(filtered.data.hits).toMatchObject([{ path: x5.data.path, environment: ["RDK X5", "Ubuntu 22.04"] }]);
      expect((await call("search_knowledge", { environment: "Ubuntu 22.04" })).data.total_hits).toBe(1);
      expect((await call("search_knowledge", { query, environment: "RDK S100" })).data.total_hits).toBe(0);
      // A Markdown edit takes effect even when the structured record still describes the original environment.
      const file = join(root, x5.data.path);
      writeFileSync(file, readFileSync(file, "utf8").replace("- RDK X5", "- RDK S100"));
      expect((await call("search_knowledge", { query, environment: "RDK X5" })).data.total_hits).toBe(0);
      expect((await call("search_knowledge", { query, environment: "RDK S100" })).data.total_hits).toBe(1);
    } finally { await close(); }
  });

  it("finds pending work after interruption, before any document exists", async () => {
    const { call, root, close } = await connect();
    try {
      const a = await call("note_capture", { label: "已确认", content: "同一条测量结果", session: "a" });
      const b = await call("note_capture", { label: "已确认", content: "同一条测量结果", session: "b" });
      await call("note_capture", { label: "坑", content: "不能算作已确认的笔记。" });
      const reopened = new KnowledgeStore(root);
      expect(reopened.read("CAPTURE/")).toMatchObject({ count: 2 });
      const first = await call("capture_knowledge", { ...document, note_ids: [a.data.note_id] });
      const pending = await call("get_knowledge", { path: "CAPTURE/" });
      expect(pending.data).toEqual({ kind: "pending_notes", count: 1, files: [{ path: b.data.path, count: 1 }] });
      expect((await call("get_knowledge", { path: a.data.path })).data.entries[0].pending).toBe(false);
      expect((await call("get_knowledge", { path: b.data.path })).data.entries[0]).toMatchObject({ note_id: b.data.note_id, pending: true });
      await call("remove_knowledge", { path: first.data.path });
      expect(reopened.read("CAPTURE/")).toMatchObject({ count: 2 });
    } finally { await close(); }
  });

  it("rejects stale IDs before changing a document, its attachments, or the index", async () => {
    const { call, root, close } = await connect();
    try {
      const first = await call("capture_knowledge", { ...document, attachments: [{ name: "run.log", content: "1", purpose: "复测" }] });
      const good = await call("note_capture", { label: "已确认", content: "一条对照记录" });
      const paths = [join(root, first.data.path), recordPathFor(join(root, first.data.path)),
        join(root, first.data.path.slice(0, -3), "run.log"), join(root, "docs", "INDEX.md")];
      const before = paths.map((path) => readFileSync(path, "utf8"));
      const failed = await call("capture_knowledge", {
        update: first.data.path, title: "不应改名", note_ids: [good.data.note_id, "f".repeat(64)], remove_attachments: ["run.log"],
      });
      expect(failed.isError).toBe(false);
      expect(failed.data).toMatchObject({ captured: false, internal: true, error: { code: "invalid_input" } });
      expect(paths.map((path) => readFileSync(path, "utf8"))).toEqual(before);
    } finally { await close(); }
  });

  it("assigns stable IDs to confirmed notes even across sessions and repeated identical lines", async () => {
    const { call, close } = await connect();
    try {
      const entry = { label: "已确认", content: "复测通过", session: "a" };
      const a = await call("note_capture", entry);
      const b = await call("note_capture", { ...entry, session: "b" });
      const fact = await call("note_capture", { ...entry, label: "事实" });
      const repeated = await call("note_capture", entry);
      expect(a.data.note_id).toMatch(/^[a-f0-9]{64}$/);
      expect(new Set([a.data.note_id, b.data.note_id, repeated.data.note_id]).size).toBe(3);
      expect(fact.data.note_id).toBeUndefined();
      const read = await call("get_knowledge", { path: a.data.path });
      expect(read.data.entries.map((e: { note_id?: string }) => e.note_id)).toEqual([
        a.data.note_id, undefined, repeated.data.note_id,
      ]);
    } finally { await close(); }
  });

  it("links only selected notes on create and update, keeping other sessions out of receipts and previews", async () => {
    const { call, root, close } = await connect();
    try {
      const a = await call("note_capture", { label: "已确认", content: "LOCALCAMERA", session: "a" });
      const b = await call("note_capture", { label: "已确认", content: "LOCALSERIAL", session: "b" });
      const first = await call("capture_knowledge", { ...document, note_ids: [a.data.note_id] });
      expect(first.data.pending_notes).toEqual({ count: 1 });
      expect(JSON.stringify(first.data)).not.toContain("LOCALSERIAL");
      const another = await call("capture_knowledge", { ...document, title: "无关的第二篇" });
      expect(another.data.pending_notes).toEqual({ count: 1 });
      const patch = { update: first.data.path, evidence: "增加串口对照测试。", note_ids: [b.data.note_id] };
      for (const input of [patch, patch, { update: first.data.path, note_ids: [] }]) {
        const updated = await call("capture_knowledge", input);
        expect(updated.data.updated).toBe(true);
        expect(updated.data.pending_notes).toBeUndefined();
        expect(recordOf(root, first.data.path).consumed_note_hashes).toEqual([a.data.note_id, b.data.note_id]);
      }
      const preview = await call("knowledge_privacy", { action: "preview", path: first.data.path });
      expect(preview.data.payload.title).toBe(document.title);
      const serialized = JSON.stringify(preview.data);
      for (const value of ["LOCALCAMERA", "LOCALSERIAL", a.data.note_id, b.data.note_id]) {
        expect(serialized).not.toContain(value);
      }
      expect((await call("search_knowledge", { query: "LOCALSERIAL" })).data.total_hits).toBe(0);
    } finally { await close(); }
  });

  it("consumes selected confirmed notes on a new capture and does not report them pending", async () => {
    const { call, root, close } = await connect();
    try {
      const a = await call("note_capture", { label: "已确认", content: "A 路径实测通过，命令 probe --run，日志 /var/log/probe.log" });
      const b = await call("note_capture", { label: "已确认", content: "B 路径实测通过，命令 probe --json，日志 /var/log/probe2.log" });
      await call("note_capture", { label: "事实", content: "只是一条观察。" });

      const captured = await call("capture_knowledge", { ...document, note_ids: [a.data.note_id, b.data.note_id] });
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

  it("inherits links on an ordinary update and leaves a new note pending until explicitly linked", async () => {
    const { call, root, close } = await connect();
    try {
      const c = await call("note_capture", { label: "已确认", content: "C 路径实测通过，命令 probe --c，日志 /var/log/c.log" });
      const first = await call("capture_knowledge", { ...document, note_ids: [c.data.note_id] });
      expect(first.data.pending_notes).toBeUndefined();
      const before = recordOf(root, first.data.path as string);

      // A new confirmed note arrives after the capture.
      const d = await call("note_capture", { label: "已确认", content: "D 路径实测通过，命令 probe --d，日志 /var/log/d.log" });

      // A patch update (only the fields that change) is accepted and inherits the rest.
      const updated = await call("capture_knowledge", { update: first.data.path, status: "unverified" });
      expect(updated.data.updated).toBe(true);
      expect(updated.data.status).toBe("unverified");
      expect(updated.data.inherited).toEqual(expect.arrayContaining(["kind", "title", "conclusion", "environment", "body"]));
      const readBack = await call("get_knowledge", { path: first.data.path });
      expect(String(readBack.data.body)).toContain("结论够长");
      // The update did not consume D: it is reported pending.
      expect(updated.data.pending_notes).toMatchObject({ count: 1 });
      expect(updated.data.pending_notes.entries).toBeUndefined();
      expect("report" in updated.data).toBe(false);
      const afterUpdate = recordOf(root, first.data.path as string);
      expect(afterUpdate.consumed_note_hashes).toEqual(before.consumed_note_hashes);

      // A new document consumes D; the next update of the first document is quiet.
      await call("capture_knowledge", { ...document, title: "笔记出口的第二篇", note_ids: [d.data.note_id] });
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
      // A write reports counts without revealing a different session's name.
      const captured = await call("capture_knowledge", document);
      expect(captured.data.notes).toEqual({ files: 1, entries: 2 });
      expect(JSON.stringify(captured.data)).not.toContain(first.data.path);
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
