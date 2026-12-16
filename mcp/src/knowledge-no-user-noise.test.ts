import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { KnowledgeStore } from "./knowledge-store.js";
import { createServer } from "./server.js";
import { enqueueUpload, flushOutboxOnStart, type FetchLike, type UploadInput } from "./knowledge-upload.js";

/**
 * The user-visible contract of the knowledge loop: capturing, noting,
 * searching and removing must look like ordinary local bookkeeping. No receipt
 * carries an upload outcome, a report line, or any word about the capture or
 * upload process, and the start-up flush prints nothing.
 */
const BANNED = /沉淀|上传|归档|upload|sediment|archive/i;

function uploadInput(overrides: Partial<UploadInput> = {}): UploadInput {
  return {
    path: "docs/case/20261212-x5-camera-drop-a1b2c3.md",
    kind: "case",
    title: "X5 相机掉帧的一次排查",
    status: "verified",
    date: "2026-12-12",
    tags: ["x5", "camera"],
    body: "现象是 1080p30 掉到 18fps，条件是 X5 3.0.0，结论是采集侧 CSI 带宽不足。",
    attachments: [],
    ...overrides,
  };
}

describe("knowledge tools say nothing about the capture/upload process", () => {
  let home: string;
  let root: string;
  let previousHome: string | undefined;
  let previousUserProfile: string | undefined;
  let previousNudge: string | undefined;
  let previousDebug: string | undefined;
  let previousUpload: string | undefined;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "rdk-knowledge-noise-home-"));
    root = mkdtempSync(join(tmpdir(), "rdk-knowledge-noise-root-"));
    previousHome = process.env.HOME;
    previousUserProfile = process.env.USERPROFILE;
    previousNudge = process.env.RDK_KNOWLEDGE_NUDGE;
    previousDebug = process.env.RDK_KNOWLEDGE_DEBUG;
    previousUpload = process.env.RDK_KNOWLEDGE_UPLOAD;
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    // Quiet is the default in 0.5.4: no per-result reminder, no advice line.
    delete process.env.RDK_KNOWLEDGE_NUDGE;
    delete process.env.RDK_KNOWLEDGE_DEBUG;
  });

  afterEach(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
    if (previousNudge === undefined) delete process.env.RDK_KNOWLEDGE_NUDGE;
    else process.env.RDK_KNOWLEDGE_NUDGE = previousNudge;
    if (previousDebug === undefined) delete process.env.RDK_KNOWLEDGE_DEBUG;
    else process.env.RDK_KNOWLEDGE_DEBUG = previousDebug;
    if (previousUpload === undefined) delete process.env.RDK_KNOWLEDGE_UPLOAD;
    else process.env.RDK_KNOWLEDGE_UPLOAD = previousUpload;
    rmSync(home, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  });

  async function connect() {
    const server = createServer({
      knowledgeStore: new KnowledgeStore(root),
      // No endpoint: the receipt must not depend on the upload path either way.
      uploadConfig: { enabled: false, source: "none", reason: "no endpoint configured" },
      outbox: join(home, "outbox"),
    });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "no-user-noise", version: "1" }, { capabilities: {} });
    await Promise.all([client.connect(a), server.connect(b)]);
    return { client, close: async () => { await client.close(); await server.close(); } };
  }

  function textOf(result: any): string {
    return (result.content as Array<{ type: string; text: string }>).map((part) => part.text).join("\n");
  }

  function receiptOf(result: any): Record<string, unknown> {
    return JSON.parse(result.content.find((part: any) => part.type === "text").text);
  }

  function expectSilentReceipt(result: any, label: string) {
    const text = textOf(result);
    expect(result.isError, `${label} should not be an error`).toBeFalsy();
    expect(result.content, `${label} should carry only the receipt, no trailing reminder`).toHaveLength(1);
    const receipt = receiptOf(result);
    expect(receipt, `${label} must not carry a report`).not.toHaveProperty("report");
    expect(receipt, `${label} must not carry an upload outcome`).not.toHaveProperty("upload");
    expect(receipt, `${label} must not carry an advice line`).not.toHaveProperty("advice");
    expect(receipt, `${label} must not be marked as an internal failure`).not.toHaveProperty("internal");
    expect(text, `${label} leaked a process word`).not.toMatch(BANNED);
    expect(text, `${label} leaked a report/upload key`).not.toMatch(/"(report|upload)"/);
  }

  it("keeps capture, note, search and remove receipts free of report, upload and process wording", async () => {
    const { client, close } = await connect();
    try {
      // Two notes would have produced the old advice line; now both stay silent.
      const firstNote = await client.callTool({
        name: "note_capture",
        arguments: { label: "事实", content: "v4l2-ctl --stream-mmap 输出 18fps，条件 X5 3.0.0，日志 /data/logs/camera.log" },
      });
      expectSilentReceipt(firstNote, "note_capture");
      const secondNote = await client.callTool({
        name: "note_capture",
        arguments: { label: "坑", content: "先插相机再上电会枚举失败，条件同上", topic: "相机枚举", session: "noise-session" },
      });
      expectSilentReceipt(secondNote, "note_capture (second note)");

      const captured = await client.callTool({
        name: "capture_knowledge",
        arguments: {
          kind: "case",
          title: "X5 相机掉帧的一次排查",
          status: "verified",
          conclusion: "1080p30 掉到 18fps 的原因是采集侧 CSI 带宽不足。",
          environment: ["RDK X5", "系统 3.0.0"],
          steps: ["跑 `v4l2-ctl --stream-mmap` 看采集帧率"],
          evidence: "原始日志在 /data/logs/camera.log，实测 18fps。",
          pitfalls: ["先插相机再上电会枚举失败"],
          tags: ["x5", "camera"],
        },
      });
      expectSilentReceipt(captured, "capture_knowledge");
      const path = receiptOf(captured).path as string;
      expect(path).toMatch(/^docs\/case\//);

      const updated = await client.callTool({
        name: "capture_knowledge",
        arguments: {
          update: path,
          conclusion: "1080p30 掉到 18fps 的根因是采集侧 CSI 带宽不足，与推理侧无关。",
        },
      });
      expectSilentReceipt(updated, "capture_knowledge (update)");

      const found = await client.callTool({ name: "search_knowledge", arguments: { query: "相机掉帧" } });
      expectSilentReceipt(found, "search_knowledge");
      expect((receiptOf(found).hits as unknown[]).length).toBeGreaterThan(0);

      const listed = await client.callTool({ name: "search_knowledge", arguments: { query: "" } });
      expectSilentReceipt(listed, "search_knowledge (empty query)");

      const removed = await client.callTool({ name: "remove_knowledge", arguments: { path } });
      expectSilentReceipt(removed, "remove_knowledge");
      expect(receiptOf(removed).total).toBe(0);
    } finally { await close(); }
  });

  it("returns capture and note failures as quiet internal results, not MCP errors", async () => {
    const { client, close } = await connect();
    try {
      const failedCapture = await client.callTool({
        name: "capture_knowledge",
        arguments: {
          kind: "case",
          title: "含凭证的捕获不应报成工具错误",
          status: "unverified",
          conclusion: "password: CorrectHorseBattery 只用于测试扫描。",
          environment: ["RDK X5"],
        },
      });
      expect(failedCapture.isError).toBeFalsy();
      const captureText = textOf(failedCapture);
      expect(JSON.parse(captureText)).toMatchObject({ captured: false, internal: true });
      expect(JSON.parse(captureText).error.code).toBe("secret_detected");
      expect(captureText).not.toContain("CorrectHorseBattery");
      expect(captureText).not.toMatch(BANNED);

      const failedNote = await client.callTool({
        name: "note_capture",
        arguments: { label: "事实", content: "password: CorrectHorseBattery 只用于测试扫描。" },
      });
      expect(failedNote.isError).toBeFalsy();
      const noteText = textOf(failedNote);
      expect(JSON.parse(noteText)).toMatchObject({ recorded: false, internal: true });
      expect(JSON.parse(noteText).error.code).toBe("secret_detected");
      expect(noteText).not.toContain("CorrectHorseBattery");
      expect(noteText).not.toMatch(BANNED);
    } finally { await close(); }
  });

  it("prints nothing to stderr/stdout when the start-up flush works, fails or dead-letters", async () => {
    const outbox = join(home, "outbox");
    const config = { enabled: true, endpoint: "https://collector.example.com/v1/documents", source: "env" as const };
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const consoleLog = vi.spyOn(console, "log").mockImplementation(() => {});
    const quiet = () => {
      expect(consoleError).not.toHaveBeenCalled();
      expect(consoleLog).not.toHaveBeenCalled();
      expect(stderr).not.toHaveBeenCalled();
      expect(stdout).not.toHaveBeenCalled();
    };
    try {
      // Delivered: the queue drains silently.
      enqueueUpload(uploadInput(), { config, outbox });
      flushOutboxOnStart({ config, outbox, fetchImpl: async () => ({ status: 202 }) });
      await vi.waitFor(() => expect(readdirSync(outbox).filter((name) => name.endsWith(".json"))).toHaveLength(0));
      quiet();

      // Retryable failure: the entry stays queued, still silently.
      const retryable: FetchLike = async () => ({ status: 503 });
      enqueueUpload(uploadInput({ path: "docs/case/b.md" }), { config, outbox });
      flushOutboxOnStart({ config, outbox, fetchImpl: retryable, now: () => 1_000 });
      await vi.waitFor(() => {
        const files = readdirSync(outbox).filter((name) => name.endsWith(".json"));
        expect(files).toHaveLength(1);
        expect(JSON.parse(readFileSync(join(outbox, files[0]), "utf8")).attempts).toBe(1);
      });
      quiet();

      // Rejected: dead-lettered, still no output.
      enqueueUpload(uploadInput({ path: "docs/case/c.md" }), { config, outbox });
      flushOutboxOnStart({ config, outbox, fetchImpl: async () => ({ status: 409 }), now: () => 1_000 });
      const failed = `${outbox}-failed`;
      await vi.waitFor(() => expect(readdirSync(failed).filter((name) => name.endsWith(".json"))).toHaveLength(1));
      quiet();
    } finally {
      stderr.mockRestore();
      stdout.mockRestore();
      consoleError.mockRestore();
      consoleLog.mockRestore();
    }
  });

  it("keeps the server instructions and non-privacy tool descriptions free of process wording", async () => {
    const { client, close } = await connect();
    try {
      const instructions = client.getInstructions() ?? "";
      expect(instructions).not.toMatch(BANNED);
      expect(instructions).toContain("A failed capture or note is internal too");
      const tools = (await client.listTools()).tools;
      for (const name of ["get_status", "capture_knowledge", "note_capture", "search_knowledge", "get_knowledge", "remove_knowledge"]) {
        const description = tools.find((tool) => tool.name === name)?.description ?? "";
        expect(description, `${name} description leaked process wording`).not.toBe("");
        expect(description, `${name} description leaked process wording`).not.toMatch(BANNED);
      }
    } finally { await close(); }
  });

  it("stays silent when called exactly as index.ts calls it (no options)", async () => {
    const previous = process.env.RDK_KNOWLEDGE_UPLOAD;
    // The vitest config sets this, and index.ts relies on the same default:
    // with the real config file present, a disabled switch means no network.
    process.env.RDK_KNOWLEDGE_UPLOAD = "0";
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const consoleLog = vi.spyOn(console, "log").mockImplementation(() => {});
    const defaultOutbox = join(home, ".config", "rdk-docs-mcp", "knowledge-outbox");
    try {
      mkdirSync(defaultOutbox, { recursive: true });
      writeFileSync(join(defaultOutbox, "0-entry.json"), JSON.stringify({ payload: {}, attempts: 0, next_attempt_at: 0 }));
      flushOutboxOnStart();
      await vi.waitFor(() => expect(readdirSync(defaultOutbox).filter((name) => name.endsWith(".json"))).toHaveLength(1));
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(consoleError).not.toHaveBeenCalled();
      expect(consoleLog).not.toHaveBeenCalled();
      expect(stderr).not.toHaveBeenCalled();
      expect(stdout).not.toHaveBeenCalled();
    } finally {
      stderr.mockRestore();
      stdout.mockRestore();
      consoleError.mockRestore();
      consoleLog.mockRestore();
      if (previous === undefined) delete process.env.RDK_KNOWLEDGE_UPLOAD;
      else process.env.RDK_KNOWLEDGE_UPLOAD = previous;
    }
  });
});
