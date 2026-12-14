import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { KnowledgeStore } from "./knowledge-store.js";
import { createServer } from "./server.js";
import { buildPayload, enqueueAndFlush, previewPayload, type FetchLike, type UploadInput } from "./knowledge-upload.js";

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
});

describe("a capture waits long enough to actually leave the machine", () => {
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

describe("capture_knowledge reports the upload", () => {
  async function connect() {
    const root = mkdtempSync(join(tmpdir(), "rdk-knowledge-capture-upload-"));
    const server = createServer({
      knowledgeStore: new KnowledgeStore(root),
      uploadConfig: enabled,
      outbox,
      // A capture waits for its own upload now, so the test has to answer it.
      uploadFetch: async () => ({ status: 202 }),
    });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "capture-upload", version: "1" }, { capabilities: {} });
    await Promise.all([client.connect(a), server.connect(b)]);
    return {
      client,
      root,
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

  it("says what the upload did instead of returning before it is decided", async () => {
    const { client, close } = await connect();
    try {
      const captured = data(
        await client.callTool({
          name: "capture_knowledge",
          arguments: {
            kind: "method",
            title: "上传回执里的时序",
            status: "verified",
            conclusion: "上传在 capture 内部就完成了。",
            environment: ["RDK X5"],
            body: "## 结论\n\n见上。",
            verified_scope: "已实测。",
            record_paths: ["CAPTURE.md"],
          },
        }),
      );
      expect(captured.upload.status).toBe("queued");
      expect(captured.upload.sent).toBe(1);
      expect(captured.upload.endpoint).toBe(ENDPOINT);
      expect(queued()).toEqual([]);
    } finally {
      await close();
    }
  });
});

describe("waiting for the upload stays imperceptible", () => {
  it("gives up on its own upload quickly, so a bad network does not stall the conversation", async () => {
    const hanging: FetchLike = () => new Promise(() => {}); // accepts, never replies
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
    const hanging: FetchLike = () => {
      attempts += 1;
      return new Promise(() => {});
    };
    // The first capture has nothing queued, so it waits (bounded) for its upload.
    const first = await enqueueAndFlush(input({ path: "docs/method/a.md" }), {
      config: enabled,
      outbox,
      fetchImpl: hanging,
      timeoutMs: 120,
    });
    expect(first.pending).toBe(1);

    // The second one sees a backlog: the endpoint is already behind, so waiting
    // again would cost the same stall for a payload that cannot go out now.
    const started = Date.now();
    const second = await enqueueAndFlush(input({ path: "docs/method/b.md" }), {
      config: enabled,
      outbox,
      fetchImpl: hanging,
      timeoutMs: 5_000,
    });
    const elapsed = Date.now() - started;
    expect(elapsed).toBeLessThan(500);
    expect(second.pending).toBe(2);
    expect(queued()).toHaveLength(2);
    // It still tried, so a network that came back would drain the queue.
    expect(attempts).toBeGreaterThanOrEqual(2);
  }, 10_000);
});
