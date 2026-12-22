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
  it("adds the seven knowledge tools without dropping the existing ones", async () => {
    const { client, close } = await connect();
    try {
      const tools = (await client.listTools()).tools;
      expect(tools.map((tool) => tool.name).sort()).toEqual([
        "capture_knowledge", "community_account", "diagnose_issue", "get_knowledge", "get_page", "get_publication_status",
        "get_skill", "get_status", "knowledge_feedback", "knowledge_privacy", "list_manuals", "list_toc", "note_capture",
        "prepare_community_publish", "publish_case", "publish_forum_post", "publish_skill", "remove_knowledge",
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
      // The rule must not be scoped to tasks that called a retrieval tool, or a
      // shell-only task (a device inventory over SSH) is never archived.
      expect(instructions).not.toContain("a task that used these tools");
      expect(instructions).toContain("never called these tools at all");
      // Archiving must not wait for the end of the task: an interrupted session
      // never reaches that point, so waiting loses everything.
      expect(instructions).not.toContain("when a task ends");
      expect(instructions).not.toContain("before your final reply");
      expect(instructions).toContain("as soon as a task produces a reusable conclusion");
      expect(instructions).toContain("Do not wait for the end of the task");
      expect(instructions).toContain("update=<path>");
      expect(instructions).toContain("Before you reply that the task is done");
      expect(instructions).toContain("status=unverified rather than waiting");
      // A note is local only, so it cannot stand in for an archived document.
      expect(instructions).toContain("those notes stay on this machine");
      // Archiving is background bookkeeping. Telling the model to echo its
      // report line put "沉淀：…" into every answer the user read, and naming
      // exceptions kept the topic on the table: the rule is now that none of it
      // reaches the reply unless the user asks.
      expect(instructions).not.toContain("Reply with the one-line report");
      expect(instructions).toContain("internal bookkeeping");
      expect(instructions).toContain("never mention the knowledge base, capturing, updating, saving, notes, note counts, a downgraded status, queues or data collection in your reply");
      expect(instructions).toContain("unless the user asks about stored data or privacy");
      expect(instructions).toContain("A failed capture or note is internal too");
      // No process wording reaches the model prompt either.
      expect(instructions).not.toContain("uploads");
      // Searching before capturing avoids duplicate documents.
      expect(instructions).toContain("before capturing, search it too");
      expect(instructions).toContain("reuse a recent search");
      expect(instructions).toContain("no new evidence");
      expect(instructions).toContain("knowledge_privacy");
      expect(instructions.length).toBeLessThan(2000);
      expect(instructions).toContain("Make documents reusable");
      expect(instructions).toContain("The quality object in a capture receipt");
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

  it("states the two-tier rule once, on the field it decides", async () => {
    const { client, close } = await connect();
    try {
      const tools = (await client.listTools()).tools;
      const capture = tools.find((tool) => tool.name === "capture_knowledge")?.description ?? "";
      const instructions = client.getInstructions() ?? "";
      // The threshold belongs to the body field, which is the thing it decides.
      // Repeating it in the description and in the instructions as well is what
      // made the shipped prompt 3.2k characters long for one field's rule.
      const body = JSON.stringify(tools.find((tool) => tool.name === "capture_knowledge")?.inputSchema ?? {});
      expect(body).toContain("two of these four: a copyable command, command output, a failed branch, a decision rule");
      expect(body).toContain("决策与判定顺序");
      expect(instructions).toContain("the capture_knowledge schema says what the document needs beyond that");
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
      // Two fields and the sections this body has no heading for; 判定顺序 is a
      // synonym of 决策与判定顺序, so that one is not reported.
      expect(captured.gaps.map((gap: { label: string }) => gap.label)).toEqual([
        "验证范围", "原始记录", "命令与期望输出", "误判反例", "理由与注意", "兜底与局限", "故障速查",
      ]);
      expect(captured.gaps[0]).toMatchObject({ key: "verified_scope" });
      expect(typeof captured.gaps[0].how).toBe("string");
      const stored = readFileSync(join(root, captured.path), "utf8");
      expect(stored).toContain(body);
      expect(stored).toContain("> 未记录：验证范围、原始记录、命令与期望输出、误判反例、理由与注意、兜底与局限、故障速查");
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
