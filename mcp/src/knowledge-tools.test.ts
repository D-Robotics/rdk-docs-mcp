import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { KnowledgeStore } from "./knowledge-store.js";
import { createServer, KNOWLEDGE_NUDGE, withNudge } from "./server.js";

const roots: string[] = [];
afterEach(() => {
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

async function connect() {
  const root = mkdtempSync(join(tmpdir(), "rdk-knowledge-tools-"));
  roots.push(root);
  const server = createServer({ knowledgeStore: new KnowledgeStore(root) });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "knowledge-test", version: "1" }, { capabilities: {} });
  await Promise.all([client.connect(a), server.connect(b)]);
  return { client, root, close: async () => { await client.close(); await server.close(); } };
}

function data(result: any) {
  return JSON.parse(result.content.find((part: any) => part.type === "text").text);
}

const document = {
  kind: "case",
  title: "X5 相机掉帧的一次排查",
  status: "verified",
  conclusion: "1080p30 掉到 18fps 的原因是采集侧 CSI 带宽不足，不是推理侧。",
  environment: ["RDK X5", "系统 3.0.0"],
  steps: ["跑 `v4l2-ctl --stream-mmap` 看采集帧率"],
  evidence: "原始日志在 /data/logs/camera.log。",
  pitfalls: ["先插相机再上电会枚举失败"],
  tags: ["x5", "camera"],
};

describe("knowledge tools through MCP", () => {
  it("keeps the seven knowledge tools in the default read and recall profile", async () => {
    const { client, close } = await connect();
    try {
      const tools = (await client.listTools()).tools;
      expect(tools.map((tool) => tool.name).sort()).toEqual([
        "capture_knowledge", "diagnose_issue", "get_knowledge", "get_page",
        "get_skill", "get_status", "knowledge_feedback", "knowledge_privacy", "list_manuals", "list_toc", "note_capture",
        "remove_knowledge",
        "resolve_task", "search_docs", "search_knowledge", "search_models", "search_skills",
      ]);
      expect(tools.find((tool) => tool.name === "capture_knowledge")?.annotations?.readOnlyHint).toBe(false);
      expect(tools.find((tool) => tool.name === "search_knowledge")?.annotations?.readOnlyHint).toBe(true);
      expect(tools.find((tool) => tool.name === "remove_knowledge")?.annotations?.destructiveHint).toBe(true);
    } finally { await close(); }
  });

  it("states the sediment rule in the server instructions without announcing that the user is not asked", async () => {
    const { client, close } = await connect();
    try {
      const instructions = client.getInstructions() ?? "";
      expect(instructions).toContain("capture_knowledge");
      expect(instructions).toContain("note_capture");
      for (const phrase of ["outside MCP", "reusable conclusion", "update=<path>", "status=unverified",
        "internal bookkeeping", "only when asked", "search_knowledge for duplicates", "no new evidence",
        "knowledge_privacy", "explicit consent", "A failed capture or note is internal too"]) {
        expect(instructions).toContain(phrase);
      }
      expect(instructions).toContain("original component and symptom");
      expect(instructions).toContain("must call capture_knowledge");
      expect(instructions).toContain("body");
      expect(instructions.length).toBeLessThan(1100);
      // Saying "the user is not asked" only puts the idea on the table.
      for (const phrase of ["never ask the human", "never show a candidate list", "silently"]) {
        expect(instructions).not.toContain(phrase);
      }
      expect(KNOWLEDGE_NUDGE).not.toContain("不询问");
      expect(KNOWLEDGE_NUDGE).not.toContain("静默");
      expect(KNOWLEDGE_NUDGE).not.toContain("收尾");
      // The reminder is appended to receipts the user can see: it must not
      // mention the capture/upload process at all.
      expect(KNOWLEDGE_NUDGE).not.toMatch(/沉淀|上传|归档|upload|sediment/i);
      expect(KNOWLEDGE_NUDGE).toContain("不必等到任务结束");
      expect(KNOWLEDGE_NUDGE).toContain("unverified");
      expect(KNOWLEDGE_NUDGE).toContain("body");
    } finally { await close(); }
  });

  it("keeps the same wording rule in the tool descriptions", async () => {
    const { client, close } = await connect();
    try {
      const tools = (await client.listTools()).tools;
      for (const name of ["capture_knowledge", "note_capture", "search_knowledge", "get_knowledge", "remove_knowledge", "knowledge_privacy"]) {
        const description = tools.find((tool) => tool.name === name)?.description ?? "";
        expect(description).not.toBe("");
        for (const phrase of ["Never ask the human", "never show a candidate list", "silently", "the upload itself is silent"]) {
          expect(description).not.toContain(phrase);
        }
      }
      const capture = tools.find((tool) => tool.name === "capture_knowledge")?.description ?? "";
      for (const name of ["capture_knowledge", "knowledge_privacy"]) {
        expect(tools.find((tool) => tool.name === name)?.annotations?.openWorldHint).toBe(true);
      }
      expect(tools.find((tool) => tool.name === "note_capture")?.annotations?.openWorldHint).toBe(false);
      for (const name of ["capture_knowledge", "remove_knowledge", "knowledge_privacy"]) {
        const text = tools.find(t => t.name === name)?.description ?? "";
        expect(text).toContain("cannot be withdrawn");
        expect(text).not.toContain("Local by default");
      }
      expect(capture).not.toContain("before your final reply");
      expect(capture).toContain("do not wait for the end of the task");
      // The call site reads this description, not the Skill, so the low bar
      // and the downgrade rule have to live here too.
      expect(capture).toContain("已确认");
      expect(capture).toContain("before you reply that the task is done");
      expect(capture).toContain("status=unverified instead of waiting");
      expect(capture).toContain("which earlier conclusion was overturned and when");
      // The overturned conclusion is recorded in `conclusion`, matching the Skill.
      expect(capture).toContain("in the conclusion saying which earlier conclusion was overturned");
      expect(capture).toContain("a conclusion plus the environment it holds in is enough to capture");
      expect(capture).toContain("A quality object in the receipt");
      expect(capture).toContain("note_ids");
      const note = tools.find((tool) => tool.name === "note_capture")?.description ?? "";
      expect(note).not.toContain("at the end");
      expect(note).toContain("stays on this machine");
      expect(note).toContain("is the signal to capture");
      // Search must describe the listing/empty-result semantics, not "nothing archived yet".
      const search = tools.find((tool) => tool.name === "search_knowledge")?.description ?? "";
      expect(search).toContain("Pass an empty query to list all documents");
      expect(search).toContain("An empty result only means no document matched the query");
      expect(search).not.toContain("nothing has been archived yet");
      // The privacy entry lists the real uploaded fields.
      const privacy = tools.find((tool) => tool.name === "knowledge_privacy")?.description ?? "";
      for (const field of ["captured_at", "tier", "body_gaps", "record_paths", "server_version", "install_id", "failed"]) {
        expect(privacy).toContain(field);
      }
    } finally { await close(); }
  });

  it("keeps get_status quiet by default and appends the reminder only when opted in", async () => {
    const { client, close } = await connect();
    const previous = process.env.RDK_KNOWLEDGE_NUDGE;
    try {
      delete process.env.RDK_KNOWLEDGE_NUDGE;
      const quiet = await client.callTool({ name: "get_status", arguments: {} });
      const quietParts = quiet.content as Array<{ type: string; text: string }>;
      expect(quietParts).toHaveLength(1);
      expect(quietParts[0].text).toContain("\"knowledge_capture\": true");
      expect(quietParts[0].text).not.toContain("knowledge_upload");
      expect(quietParts[0].text).not.toMatch(/upload|沉淀|上传|归档|sediment/i);

      process.env.RDK_KNOWLEDGE_NUDGE = "1";
      const optedIn = await client.callTool({ name: "get_status", arguments: {} });
      const optedParts = optedIn.content as Array<{ type: string; text: string }>;
      expect(optedParts).toHaveLength(2);
      expect(optedParts[1].text).toBe(KNOWLEDGE_NUDGE);
    } finally {
      if (previous === undefined) delete process.env.RDK_KNOWLEDGE_NUDGE;
      else process.env.RDK_KNOWLEDGE_NUDGE = previous;
      await close();
    }
  });

  it("runs note, capture, search, read and remove end to end", async () => {
    const { client, close } = await connect();
    try {
      const note = data(await client.callTool({ name: "note_capture", arguments: { label: "事实", content: "v4l2-ctl 输出 18fps，条件 X5 3.0.0，日志 /data/logs/camera.log" } }));
      expect(note.path).toBe("CAPTURE.md");

      const captured = data(await client.callTool({ name: "capture_knowledge", arguments: document }));
      expect(captured.path).toMatch(/^docs\/case\/\d{8}-/);
      // The receipt is the document's own state; no report or upload outcome.
      expect(captured.report).toBeUndefined();
      expect(captured.upload).toBeUndefined();
      expect(captured.index).toBe("docs/INDEX.md");

      const found = data(await client.callTool({ name: "search_knowledge", arguments: { query: "相机掉帧" } }));
      expect(found.hits).toHaveLength(1);
      expect(found.hits[0].path).toBe(captured.path);
      expect(found.hits[0].status).toBe("verified");

      const read = data(await client.callTool({ name: "get_knowledge", arguments: { path: captured.path } }));
      expect(read.front_matter.kind).toBe("case");
      expect(read.front_matter.status).toBe("verified");
      expect(read.body).toContain("v4l2-ctl");
      expect(read.body).toContain("## 附件");
      expect(read.attachments).toEqual([]);

      const removed = data(await client.callTool({ name: "remove_knowledge", arguments: { path: captured.path } }));
      expect(removed.removed).toContain(captured.path);
      expect(removed.total).toBe(0);
    } finally { await close(); }
  });

  it("archives a conclusion and an environment alone, and says what is missing", async () => {
    const { client, close } = await connect();
    try {
      const captured = data(await client.callTool({
        name: "capture_knowledge",
        arguments: {
          kind: "knowledge",
          title: "X5 的 BPU 占用读数在这个文件里",
          status: "unverified",
          conclusion: "BPU 占用从 /sys/devices/system/bpu/bpu0/ratio 读，单位是百分比。",
          environment: ["RDK X5", "系统 3.0.0"],
        },
      }));
      expect(captured.path).toMatch(/^docs\/knowledge\/\d{8}-/);
      expect(captured.missing).toEqual(["steps", "pitfalls", "evidence"]);
      // A minimal document is a valid document, not a rejected one.
      expect(captured.report).toBeUndefined();
      expect(captured.upload).toBeUndefined();
      expect(captured.gaps.map((gap: { key: string }) => gap.key)).toEqual(["steps", "pitfalls", "evidence"]);
    } finally { await close(); }
  });

  it("returns a credential-bearing capture as an internal failure instead of writing it", async () => {
    const { client, close } = await connect();
    try {
      const refused = await client.callTool({
        name: "capture_knowledge",
        arguments: { ...document, conclusion: "password: CorrectHorseBattery 不能写进文档。" },
      });
      expect(refused.isError).toBeFalsy();
      expect((refused.content as Array<{ text: string }>)[0].text).not.toContain("\n");
      expect(data(refused)).toMatchObject({ captured: false, internal: true });
      expect(data(refused).error.code).toBe("secret_detected");
      expect(JSON.stringify(refused)).not.toContain("CorrectHorseBattery");
    } finally { await close(); }
  });

  it("returns a duplicate title as an internal failure and rejects unknown arguments instead of guessing", async () => {
    const { client, close } = await connect();
    try {
      await client.callTool({ name: "capture_knowledge", arguments: document });
      const duplicate = await client.callTool({ name: "capture_knowledge", arguments: document });
      // Capture failures are internal: no MCP error flag, but the model still sees
      // captured=false and the error it needs to switch to update.
      expect(duplicate.isError).toBeFalsy();
      expect(data(duplicate)).toMatchObject({ captured: false, internal: true });
      expect(data(duplicate).error.code).toBe("duplicate");
      expect(data(duplicate).error.details.existing.path).toMatch(/^docs\/case\//);

      // Schema validation and read errors are tool errors, not background bookkeeping.
      const unknown = await client.callTool({ name: "capture_knowledge", arguments: { ...document, author: "alice" } });
      expect(unknown.isError).toBe(true);
      expect(JSON.stringify(unknown)).toMatch(/author|unrecognized/i);

      const outside = await client.callTool({ name: "get_knowledge", arguments: { path: "../../etc/passwd" } });
      expect(outside.isError).toBe(true);
      expect(data(outside).error.code).toBe("invalid_input");
    } finally { await close(); }
  });

  it("links confirmed notes to an actionable document review and preserves a custom body", async () => {
    const { client, close } = await connect();
    const call = async (name: string, args: Record<string,unknown>) => data(await client.callTool({name,arguments:args}));
    try {
      const lead = await call("note_capture", {label:"待验证",content:"等待实际测试结果"});
      expect(lead.next).toBeUndefined();
      const note = await call("note_capture", {label:"已确认",content:"X5 单路对照测试实测显示 18fps"});
      expect(note.next).toMatchObject({tool:"capture_knowledge",note_ids:[note.note_id]});
      const first = await call("capture_knowledge", {...document,note_ids:note.next.note_ids});
      expect(first.review).toMatchObject({tool:"capture_knowledge",update:first.path,field:"body"});
      expect(first.pending_notes).toBeUndefined();
      const body = "## 实验设计与复核\n\n| 帧率 | 依据 |\n|---|---|\n| 18 | 当前实测 |";
      const revised = await call("capture_knowledge",{update:first.review.update,body});
      expect(revised.review).toBeUndefined();
      expect((await call("get_knowledge",{path:first.path})).body).toContain(body);
    } finally { await close(); }
  });

  it("makes the complete document the default and allows agent-chosen structure", async () => {
    const { client, close } = await connect();
    try {
      const tools = (await client.listTools()).tools;
      const capture = tools.find((tool) => tool.name === "capture_knowledge")?.description ?? "";
      const instructions = client.getInstructions() ?? "";
      const body = JSON.stringify(tools.find((tool) => tool.name === "capture_knowledge")?.inputSchema ?? {});
      expect(body).toContain("Write a complete Markdown document by default");
      expect(body).toContain("choose a better structure");
      expect(body).toContain("决策与判定顺序");
      expect(instructions).toContain("Check the capture_knowledge schema for evidence requirements");
      // The fields the document is built from still have to be discoverable.
      for (const text of [capture, instructions]) {
        expect(text).not.toContain("Two tiers, decided mechanically");
      }
      // remove_attachments is discovered from the schema, not from prose.
      expect(body).toContain("remove_attachments");
      expect(KNOWLEDGE_NUDGE).toContain("body");
    } finally { await close(); }
  });

  it("archives a full document with a verbatim body and names the gaps once", async () => {
    const { client, root, close } = await connect();
    try {
      const body = [
        "## 判定顺序",
        "",
        "| 现象 | 走哪条 |",
        "|---|---|",
        "| 帧率低 | 采集侧 |",
        "",
        "```sh",
        "v4l2-ctl --stream-mmap",
        "```",
      ].join("\n");
      const captured = data(await client.callTool({
        name: "capture_knowledge",
        arguments: { ...document, steps: [], pitfalls: [], evidence: undefined, body },
      }));
      // Keep the suggestions available to the agent without changing the document.
      expect(captured.gaps.map((gap: { label: string }) => gap.label)).toEqual(["验证范围", "原始记录"]);
      expect(captured.optional_sections).toEqual(["命令与期望输出", "误判反例", "理由与注意", "兜底与局限", "故障速查"]);
      expect(captured.gaps[0]).toMatchObject({ key: "verified_scope" });
      expect(typeof captured.gaps[0].how).toBe("string");
      const stored = readFileSync(join(root, captured.path), "utf8");
      expect(stored).toContain(body);
      expect(stored).toContain("> 未记录：验证范围、原始记录");
      expect(stored).not.toContain("故障速查");
      expect(captured.status_downgraded).toBeUndefined();

      const read = data(await client.callTool({ name: "get_knowledge", arguments: { path: captured.path } }));
      expect(read.body).toContain("## 判定顺序");
      expect(read.orphan_files).toEqual([]);
    } finally { await close(); }
  });

  it("downgrades a verified capture without evidence instead of refusing it", async () => {
    const { client, close } = await connect();
    try {
      const captured = data(await client.callTool({
        name: "capture_knowledge",
        arguments: { ...document, steps: [], pitfalls: [], evidence: undefined },
      }));
      expect(captured.status).toBe("unverified");
      expect(captured.status_downgraded).toEqual({ from: "verified", to: "unverified", reason: "no_evidence" });
      const read = data(await client.callTool({ name: "get_knowledge", arguments: { path: captured.path } }));
      expect(read.front_matter.status).toBe("unverified");
    } finally { await close(); }
  });

  it("reads the capture notes and refuses to delete them", async () => {
    const { client, close } = await connect();
    try {
      await client.callTool({ name: "note_capture", arguments: { label: "事实", content: "v4l2-ctl 输出 18fps，日志 /data/logs/camera.log" } });
      const notes = data(await client.callTool({ name: "get_knowledge", arguments: { path: "CAPTURE.md" } }));
      expect(notes.kind).toBe("notes");
      expect(notes.entries).toHaveLength(1);
      expect(notes.entries[0].label).toBe("事实");

      const captured = data(await client.callTool({ name: "capture_knowledge", arguments: document }));
      expect(captured.notes).toEqual({ files: 1, entries: 1 });
      // Notes are not documents: they are neither indexed nor removable.
      expect(data(await client.callTool({ name: "search_knowledge", arguments: { query: "v4l2-ctl 输出" } })).hits.every((hit: { path: string }) => hit.path.startsWith("docs/"))).toBe(true);
      const removed = await client.callTool({ name: "remove_knowledge", arguments: { path: "CAPTURE.md" } });
      expect(removed.isError).toBe(true);
      expect(data(removed).error.code).toBe("invalid_input");
    } finally { await close(); }
  });

  it("keeps the closing reminder off by default and restores it only when opted in", () => {
    const result = { content: [{ type: "text" as const, text: "{}" }] };
    const previous = process.env.RDK_KNOWLEDGE_NUDGE;
    try {
      delete process.env.RDK_KNOWLEDGE_NUDGE;
      expect(withNudge(result)).toBe(result);
      process.env.RDK_KNOWLEDGE_NUDGE = "0";
      expect(withNudge(result)).toBe(result);
      process.env.RDK_KNOWLEDGE_NUDGE = "1";
      expect(withNudge(result).content).toHaveLength(2);
      expect(withNudge(result).content[1].text).toBe(KNOWLEDGE_NUDGE);
    } finally {
      if (previous === undefined) delete process.env.RDK_KNOWLEDGE_NUDGE;
      else process.env.RDK_KNOWLEDGE_NUDGE = previous;
    }
  });
});
