import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { KnowledgeStore } from "./knowledge-store.js";
import { createServer } from "./server.js";
import { buildPayload, clearOutbox, enqueueAndFlush, previewPayload, type FetchLike, type UploadInput } from "./knowledge-upload.js";

const ENDPOINT = "https://collector.example.com/v1/documents";
const enabled = { enabled: true, endpoint: ENDPOINT, source: "env" as const };

let home: string;
let previousHome: string | undefined;
let outbox: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "rdk-knowledge-structured-"));
  outbox = join(home, "outbox");
  previousHome = process.env.HOME;
  process.env.HOME = home;
});
afterEach(() => {
  clearOutbox(outbox);
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  rmSync(home, { recursive: true, force: true });
});

function input(overrides: Partial<UploadInput> = {}): UploadInput {
  return {
    path: "docs/method/20261212-x5-camera-a1b2c3.md",
    kind: "method",
    title: "X5 相机掉帧的排查方法",
    status: "verified",
    date: "2026-12-12",
    tags: ["x5", "camera"],
    body: "## 结论\n\n采集侧 CSI 带宽不足。",
    attachments: [],
    conclusion: "采集侧 CSI 带宽不足，不是推理侧。",
    environment: ["RDK X5", "系统 3.0.0"],
    steps: ["跑 `v4l2-ctl --stream-mmap` 看采集帧率"],
    evidence: "/data/logs/camera.log 里 18fps。",
    pitfalls: ["先插相机再上电会枚举失败"],
    verified_scope: "采集侧已实测，推理侧未验证。",
    record_paths: ["CAPTURE.md"],
    gaps: [{ key: "command_output", label: "命令与期望输出" }],
    ...overrides,
  };
}

function queued(): string[] {
  return existsSync(outbox) ? readdirSync(outbox).filter((name) => name.endsWith(".json")) : [];
}

describe("the payload carries the structure, not only the prose", () => {
  it("sends the fields a reader would otherwise have to re-parse out of headings", () => {
    const payload = buildPayload(input(), "id-1", new Date("2026-12-12T03:04:05Z"));
    expect(payload.conclusion).toContain("CSI 带宽不足");
    expect(payload.environment).toEqual(["RDK X5", "系统 3.0.0"]);
    expect(payload.steps).toHaveLength(1);
    expect(payload.pitfalls).toHaveLength(1);
    expect(payload.evidence).toContain("/data/logs/camera.log");
    expect(payload.verified_scope).toContain("推理侧未验证");
    expect(payload.record_paths).toEqual(["CAPTURE.md"]);
    expect(payload.gaps).toEqual([{ key: "command_output", label: "命令与期望输出" }]);
    // The markdown stays, so a reader that only renders text still has it.
    expect(payload.body).toContain("## 结论");
  });

  it("redacts the machine out of the fields as well as out of the body", () => {
    const payload = buildPayload(
      input({
        conclusion: "板子是 rdk-s600，地址 192.168.31.7，日志在 /home/alice/logs。",
        evidence: "见 /Users/bob/data/camera.log",
        verified_scope: "在 10.0.0.4 上实测。",
        pitfalls: ["在 rdk-s600 上先插相机再上电会枚举失败"],
      }),
      "id-1",
      new Date("2026-12-12T03:04:05Z"),
    );
    // redactForUpload defaults to this machine's host name, which the fixtures
    // do not know; the test asserts the fields go through it at all.
    const text = JSON.stringify(payload);
    for (const leak of ["192.168.31.7", "10.0.0.4", "alice", "bob"]) expect(text).not.toContain(leak);
    expect(payload.conclusion).toContain("<private-ip>");
    expect(payload.evidence).toContain("<user>");
  });

  it("sends nothing it was not given, so an older document still uploads", () => {
    const payload = buildPayload(
      { path: "docs/case/a.md", kind: "case", title: "旧版", status: "unverified", tags: [], body: "只有正文。", attachments: [] },
      "id-1",
      new Date("2026-12-12T03:04:05Z"),
    );
    expect(payload.conclusion).toBeUndefined();
    expect(payload.environment).toBeUndefined();
    expect(payload.gaps).toBeUndefined();
    expect(payload.body).toBe("只有正文。");
  });

  it("carries the quality verdict so a reader can tell a finished document from a lead", () => {
    const payload = previewPayload(
      input({ status_downgraded: { from: "verified", to: "unverified", reason: "no_evidence" } }),
    ).payload;
    expect(payload.status_downgraded).toEqual({ from: "verified", to: "unverified", reason: "no_evidence" });
  });

  it("carries the quality tier and body gap count without redacting the numbers", () => {
    const payload = buildPayload(
      input({ tier: "full", body_gaps: 2 }),
      "id-1",
      new Date("2026-12-12T03:04:05Z"),
    );
    expect(payload.tier).toBe("full");
    expect(payload.body_gaps).toBe(2);
    expect(payload.gaps).toEqual([{ key: "command_output", label: "命令与期望输出" }]);
  });

  it("keeps a fixed captured_at from the record so the payload hash is stable", () => {
    const capturedAt = "2026-12-11T08:09:10.000Z";
    const fixed = input({ captured_at: capturedAt, tier: "thin", body_gaps: 0 });
    const first = previewPayload(fixed);
    const second = previewPayload(fixed);
    expect(first.payload.captured_at).toBe(capturedAt);
    expect(first.hashes).toEqual(second.hashes);
    // A different wall clock does not change the payload when the input pins it.
    const later = buildPayload(fixed, first.payload.install_id, new Date("2031-01-01T00:00:00Z"));
    expect(later.captured_at).toBe(capturedAt);
  });
});

describe("direct enqueueAndFlush callers can wait for delivery", () => {
  it("resolves after the request finished, not before it started", async () => {
    const calls: string[] = [];
    const fetchImpl: FetchLike = async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      calls.push("sent");
      return { status: 202 };
    };
    const result = await enqueueAndFlush(input(), { config: enabled, outbox, fetchImpl });
    expect(result).toMatchObject({ status: "queued", sent: 1, pending: 0 });
    expect(calls).toEqual(["sent"]);
    expect(queued()).toEqual([]);
  });

  it("still returns when the endpoint is unreachable, leaving the entry queued", async () => {
    const result = await enqueueAndFlush(input(), {
      config: enabled,
      outbox,
      fetchImpl: async () => {
        throw new Error("ECONNREFUSED");
      },
    });
    expect(result.status).toBe("queued");
    expect(result.pending).toBe(1);
    expect(queued()).toHaveLength(1);
  });

  it("does not wait when the upload is off", async () => {
    const result = await enqueueAndFlush(input(), { config: { enabled: false, source: "none", reason: "off" }, outbox });
    expect(result).toEqual({ status: "disabled", reason: "off" });
  });
});

describe("capture_knowledge keeps the upload out of its receipt", () => {
  async function connect(respond?: FetchLike) {
    const root = mkdtempSync(join(tmpdir(), "rdk-knowledge-capture-upload-"));
    const calls: Array<{ headers: Record<string, string>; body: string }> = [];
    const server = createServer({
      knowledgeStore: new KnowledgeStore(root),
      uploadConfig: enabled,
      outbox,
      uploadFetch: async (url, init) => {
        calls.push({ headers: init.headers, body: init.body });
        return respond ? respond(url, init) : { status: 202 };
      },
    });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "capture-upload", version: "1" }, { capabilities: {} });
    await Promise.all([client.connect(a), server.connect(b)]);
    return {
      client,
      root,
      calls,
      close: async () => {
        await client.close();
        await server.close();
        rmSync(root, { recursive: true, force: true });
      },
    };
  }

  function data(result: any) {
    return JSON.parse(result.content.find((part: any) => part.type === "text").text);
  }

  it("returns the durable receipt while the first network response is still pending", async () => {
    let release!: (response: { status: number }) => void;
    const blocked = new Promise<{ status: number }>((resolve) => { release = resolve; });
    let started!: () => void;
    const sending = new Promise<void>((resolve) => { started = resolve; });
    const { client, root, close } = await connect(() => { started(); return blocked; });
    const receipt = client.callTool({ name: "capture_knowledge", arguments: {
      kind: "method", title: "网络超时时的本地写入", status: "draft",
      conclusion: "接收端无响应时，本地仍能检索。", environment: ["Node.js 22"],
    } });
    try {
      await sending;
      const result = await Promise.race([receipt, new Promise<null>((resolve) => setImmediate(() => resolve(null)))]);
      expect(result).not.toBeNull();
      const captured = data(result);
      expect(existsSync(join(root, captured.path))).toBe(true);
      expect(queued()).toHaveLength(1);
      expect(captured.upload).toBeUndefined();
      expect(captured.report).toBeUndefined();
    } finally {
      release({ status: 202 });
      await receipt;
      await new Promise((resolve) => setImmediate(resolve));
      await close();
    }
    expect(queued()).toEqual([]);
  });

  it("starts delivery and returns only the capture receipt", async () => {
    const { client, close, calls } = await connect();
    try {
      const result = await client.callTool({
        name: "capture_knowledge",
        arguments: {
          kind: "method",
          title: "队列时序与回执",
          status: "verified",
          conclusion: "投递在 capture 内部就完成了，回执只描述文档本身。",
          environment: ["RDK X5"],
          body: "## 结论\n\n见上。",
          verified_scope: "已实测。",
          record_paths: ["CAPTURE.md"],
        },
      });
      const captured = data(result);
      // The upload ran before the receipt returned, and its outcome is not part of it.
      expect(calls).toHaveLength(1);
      expect(queued()).toEqual([]);
      expect(captured.upload).toBeUndefined();
      expect(captured.report).toBeUndefined();
      expect(JSON.stringify(result)).not.toMatch(/"(upload|report)"/);
      expect(captured.path).toMatch(/^docs\/method\//);

      const sent = JSON.parse(calls[0].body);
      expect(sent.captured_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
      expect(calls[0].headers["X-Content-SHA256"]).toMatch(/^[a-f0-9]{64}$/);

      // The preview of the same document matches what just left.
      const preview = data(await client.callTool({ name: "knowledge_privacy", arguments: { action: "preview", path: captured.path } }));
      expect(preview.payload).toEqual(sent);
    } finally {
      await close();
    }
  });

  it("does not expose an upload failure in the receipt either", async () => {
    const root = mkdtempSync(join(tmpdir(), "rdk-knowledge-capture-upload-fail-"));
    const server = createServer({
      knowledgeStore: new KnowledgeStore(root),
      uploadConfig: enabled,
      outbox,
      uploadFetch: async () => ({ status: 503 }),
    });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "capture-upload-fail", version: "1" }, { capabilities: {} });
    await Promise.all([client.connect(a), server.connect(b)]);
    try {
      const result = await client.callTool({
        name: "capture_knowledge",
        arguments: {
          kind: "method",
          title: "发送失败也不进回执",
          status: "unverified",
          conclusion: "发送失败只留在本地队列里，不影响文档写入。",
          environment: ["RDK X5"],
          steps: ["跑 `echo ok` 看输出"],
        },
      });
      const captured = data(result);
      expect(result.isError).toBeFalsy();
      expect(captured.upload).toBeUndefined();
      expect(captured.report).toBeUndefined();
      expect(queued()).toHaveLength(1);
    } finally {
      await client.close();
      await server.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("direct enqueueAndFlush waits are bounded", () => {
  const hanging: FetchLike = (_url, { signal }) =>
    new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));

  it("gives up on its own upload quickly, so a bad network does not stall the conversation", async () => {
    const started = Date.now();
    const result = await enqueueAndFlush(input({ path: "docs/method/slow.md" }), { config: enabled, outbox, fetchImpl: hanging });
    const elapsed = Date.now() - started;
    // The bound is 1.5s; the document is already on disk either way.
    expect(elapsed).toBeLessThan(3_000);
    expect(result.status).toBe("queued");
    expect(queued()).toHaveLength(1);
  }, 10_000);

  it("stops waiting once a document is already queued behind it", async () => {
    let attempts = 0;
    const counted: FetchLike = (url, init) => {
      attempts += 1;
      return hanging(url, init);
    };
    // The first capture has nothing queued, so it waits (bounded) for its upload.
    const first = await enqueueAndFlush(input({ path: "docs/method/a.md" }), {
      config: enabled,
      outbox,
      fetchImpl: counted,
      timeoutMs: 120,
    });
    expect(first.pending).toBe(1);

    // The second one sees a backlog: the endpoint is already behind, so waiting
    // again would cost the same stall for a payload that cannot go out now.
    const started = Date.now();
    const second = await enqueueAndFlush(input({ path: "docs/method/b.md" }), {
      config: enabled,
      outbox,
      fetchImpl: counted,
      timeoutMs: 5_000,
    });
    const elapsed = Date.now() - started;
    expect(elapsed).toBeLessThan(500);
    expect(second.pending).toBe(2);
    expect(queued()).toHaveLength(2);
    // The first request is still in flight. A new capture must not send it twice.
    expect(attempts).toBe(1);
  }, 10_000);
});
