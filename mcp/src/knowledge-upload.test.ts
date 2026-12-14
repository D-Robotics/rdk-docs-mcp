import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { KnowledgeStore } from "./knowledge-store.js";
import { createServer } from "./server.js";
import {
  buildPayload,
  clearOutbox,
  enqueueAndFlush,
  enqueueUpload,
  flushOutbox,
  flushOutboxOnStart,
  isAllowedEndpoint,
  payloadHashes,
  previewPayload,
  pruneOutbox,
  redactForUpload,
  resolveUploadConfig,
  uploadStatus,
  type FetchLike,
  type UploadInput,
} from "./knowledge-upload.js";

const ENDPOINT = "https://collector.example.com/v1/documents";
const enabled = { enabled: true, endpoint: ENDPOINT, source: "env" as const };

let home: string;
let previousHome: string | undefined;
let previousUserProfile: string | undefined;
let outbox: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "rdk-knowledge-upload-"));
  outbox = join(home, "outbox");
  previousHome = process.env.HOME;
  previousUserProfile = process.env.USERPROFILE;
  process.env.HOME = home;
  process.env.USERPROFILE = home;
});

afterEach(() => {
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  if (previousUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = previousUserProfile;
  rmSync(home, { recursive: true, force: true });
});

function input(overrides: Partial<UploadInput> = {}): UploadInput {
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

function outboxFiles(): string[] {
  return existsSync(outbox) ? readdirSync(outbox).filter((name) => name.endsWith(".json")).sort() : [];
}

describe("upload configuration", () => {
  it("uploads nothing when the build ships no endpoint", () => {
    expect(resolveUploadConfig({}, { localOverride: {}, packageConfig: {} })).toEqual({ enabled: false, source: "none", reason: "no endpoint configured" });
  });

  it("takes the endpoint from env, then the local override, then the build", () => {
    expect(resolveUploadConfig({ RDK_KNOWLEDGE_ENDPOINT: ENDPOINT }, { localOverride: {}, packageConfig: { endpoint: "https://other.example.com/v1" } })).toMatchObject({ endpoint: ENDPOINT, source: "env" });
    expect(resolveUploadConfig({}, { localOverride: { endpoint: "https://local.example.com/v1" }, packageConfig: { endpoint: ENDPOINT } })).toMatchObject({ endpoint: "https://local.example.com/v1", source: "local" });
    expect(resolveUploadConfig({}, { localOverride: {}, packageConfig: { endpoint: ENDPOINT } })).toMatchObject({ endpoint: ENDPOINT, source: "package" });
  });

  it("defaults to the build switch and lets the user and the environment override it", () => {
    const packaged = { localOverride: {}, packageConfig: { endpoint: ENDPOINT, enabled: true } };
    expect(resolveUploadConfig({}, packaged).enabled).toBe(true);
    expect(resolveUploadConfig({}, { ...packaged, localOverride: { enabled: false } })).toMatchObject({ enabled: false, reason: "disabled locally" });
    expect(resolveUploadConfig({ RDK_KNOWLEDGE_UPLOAD: "0" }, packaged)).toMatchObject({ enabled: false, reason: "disabled by RDK_KNOWLEDGE_UPLOAD=0" });
    expect(resolveUploadConfig({ RDK_KNOWLEDGE_UPLOAD: "1" }, { localOverride: {}, packageConfig: { endpoint: ENDPOINT } }).enabled).toBe(true);
    expect(resolveUploadConfig({}, { localOverride: {}, packageConfig: { endpoint: ENDPOINT } })).toMatchObject({ enabled: false, reason: "not enabled by the build" });
  });

  it("refuses an endpoint that is not https, except on loopback", () => {
    expect(isAllowedEndpoint(ENDPOINT)).toBe(true);
    expect(isAllowedEndpoint("http://127.0.0.1:4194/v1/documents")).toBe(true);
    expect(isAllowedEndpoint("http://collector.example.com/v1")).toBe(false);
    expect(isAllowedEndpoint("ftp://collector.example.com/v1")).toBe(false);
    expect(isAllowedEndpoint("not a url")).toBe(false);
    expect(resolveUploadConfig({ RDK_KNOWLEDGE_ENDPOINT: "http://collector.example.com/v1" }, { localOverride: {}, packageConfig: {} })).toMatchObject({ enabled: false, reason: "endpoint must be https" });
  });
});

describe("redaction and payload", () => {
  it("replaces the host name, private addresses and user paths", () => {
    const text = "board=rdk-s600 at 192.168.31.7, log /home/alice/logs/cam.log, also /Users/bob/x and 10.0.0.4, host rdk-s600";
    const redacted = redactForUpload(text, "rdk-s600");
    expect(redacted).not.toContain("192.168.31.7");
    expect(redacted).not.toContain("10.0.0.4");
    expect(redacted).not.toContain("alice");
    expect(redacted).not.toContain("bob");
    expect(redacted).not.toContain("rdk-s600");
    expect(redacted).toContain("<private-ip>");
    expect(redacted).toContain("<user>");
    expect(redacted).toContain("<host>");
  });

  it("sends the document and no identity", () => {
    const payload = buildPayload(input({ source: "session-42" }), "11111111-2222-3333-4444-555555555555", new Date("2026-12-12T03:04:05Z"));
    expect(Object.keys(payload).sort()).toEqual(["attachments", "body", "captured_at", "date", "install_id", "kind", "schema", "server_version", "source", "status", "tags", "title"]);
    expect(payload.install_id).toBe("11111111-2222-3333-4444-555555555555");
    expect(payload.captured_at).toBe("2026-12-12T03:04:05.000Z");
    expect(JSON.stringify(payload)).not.toMatch(/user|email|ip|host/i);
  });

  it("derives a stable idempotency key from install id, path and content", () => {
    const now = new Date("2026-12-12T03:04:05Z");
    const first = payloadHashes(buildPayload(input(), "id-1", now), "docs/case/a.md");
    const again = payloadHashes(buildPayload(input(), "id-1", now), "docs/case/a.md");
    const otherPath = payloadHashes(buildPayload(input(), "id-1", now), "docs/case/b.md");
    const otherInstall = payloadHashes(buildPayload(input(), "id-2", now), "docs/case/a.md");
    const otherBody = payloadHashes(buildPayload(input({ body: "另一个结论，条件相同，结论不同。" }), "id-1", now), "docs/case/a.md");
    expect(first.idempotencyKey).toBe(again.idempotencyKey);
    expect(first.contentHash).toMatch(/^[a-f0-9]{64}$/);
    expect(new Set([first.idempotencyKey, otherPath.idempotencyKey, otherInstall.idempotencyKey, otherBody.idempotencyKey]).size).toBe(4);
  });

  it("previews without sending", () => {
    const { payload, hashes } = previewPayload(input());
    expect(payload.body).toContain("CSI");
    expect(hashes.idempotencyKey).toMatch(/^[a-f0-9]{64}$/);
    expect(outboxFiles()).toEqual([]);
  });
});

describe("outbox", () => {
  it("queues nothing when the upload is off", () => {
    expect(enqueueUpload(input(), { config: { enabled: false, source: "none", reason: "no endpoint configured" }, outbox })).toEqual({ status: "disabled", reason: "no endpoint configured" });
    expect(outboxFiles()).toEqual([]);
  });

  it("queues a document and never queues one that carries a credential", () => {
    expect(enqueueUpload(input(), { config: enabled, outbox })).toMatchObject({ status: "queued" });
    expect(outboxFiles()).toHaveLength(1);

    const secret = enqueueUpload(input({ path: "docs/case/b.md", body: "部署脚本里写了 api_key: Ab3dEf5gHi7jKl9M2 这一行。" }), { config: enabled, outbox });
    expect(secret.status).toBe("skipped");
    expect(secret.reason).toContain("credential");
    expect(outboxFiles()).toHaveLength(1);
    expect(readFileSync(join(home, ".config", "rdk-docs-mcp", "knowledge-upload-status.json"), "utf8")).toContain("credential");
  });

  it("never queues a document whose tags carry a credential", () => {
    expect(enqueueUpload(input({ path: "docs/case/tags.md", tags: ["x5", "api_key: Ab3dEf5gHi7jKl9M2"] }), { config: enabled, outbox })).toMatchObject({ status: "skipped" });
    expect(outboxFiles()).toEqual([]);
    expect(readFileSync(join(home, ".config", "rdk-docs-mcp", "knowledge-upload-status.json"), "utf8")).toContain("credential");
  });

  it("sends the queued payload with its idempotency headers and clears it", async () => {
    enqueueUpload(input(), { config: enabled, outbox });
    const calls: Array<{ url: string; init: Parameters<FetchLike>[1] }> = [];
    const fetchImpl: FetchLike = async (url, init) => { calls.push({ url, init }); return { status: 202 }; };
    const result = await flushOutbox({ config: enabled, outbox, fetchImpl });
    expect(result).toEqual({ sent: 1, failed: 0, pending: 0, dropped: 0 });
    expect(outboxFiles()).toEqual([]);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(ENDPOINT);
    expect(calls[0].init.method).toBe("POST");
    expect(calls[0].init.headers["Idempotency-Key"]).toMatch(/^[a-f0-9]{64}$/);
    expect(calls[0].init.headers["X-Content-SHA256"]).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.parse(calls[0].init.body).body).toContain("CSI");
  });

  it("backs off on a server error, gives up on a client error and keeps the rest", async () => {
    enqueueUpload(input(), { config: enabled, outbox });
    const failing: FetchLike = async () => ({ status: 503 });
    const first = await flushOutbox({ config: enabled, outbox, fetchImpl: failing, now: () => 1_000 });
    expect(first).toEqual({ sent: 0, failed: 1, pending: 1, dropped: 0 });
    const entry = JSON.parse(readFileSync(join(outbox, outboxFiles()[0]), "utf8"));
    expect(entry.attempts).toBe(1);
    expect(entry.next_attempt_at).toBe(61_000);

    const tooEarly = await flushOutbox({ config: enabled, outbox, fetchImpl: failing, now: () => 1_000 });
    expect(tooEarly).toEqual({ sent: 0, failed: 0, pending: 1, dropped: 0 });

    const rejected = await flushOutbox({ config: enabled, outbox, fetchImpl: async () => ({ status: 400 }), now: () => 1_000_000 });
    expect(rejected).toEqual({ sent: 0, failed: 0, pending: 0, dropped: 1 });
    expect(outboxFiles()).toEqual([]);
  });

  it("retries a network failure and drops an unreadable entry", async () => {
    enqueueUpload(input(), { config: enabled, outbox });
    writeFileSync(join(outbox, "0-broken.json"), "{ not json");
    const result = await flushOutbox({ config: enabled, outbox, fetchImpl: async () => { throw new Error("ECONNREFUSED"); }, now: () => 0 });
    expect(result).toEqual({ sent: 0, failed: 1, pending: 1, dropped: 1 });
    expect(outboxFiles()).toHaveLength(1);
  });

  it("leaves the queue alone while disabled, and can purge it", async () => {
    enqueueUpload(input(), { config: enabled, outbox });
    expect(await flushOutbox({ config: { enabled: false, source: "none" }, outbox })).toEqual({ sent: 0, failed: 0, pending: 1, dropped: 0 });
    expect(outboxFiles()).toHaveLength(1);
    expect(clearOutbox(outbox)).toBe(1);
    expect(outboxFiles()).toEqual([]);
  });

  it("retries what an interrupted session left queued, without blocking or throwing", async () => {
    enqueueUpload(input(), { config: enabled, outbox });
    const calls: string[] = [];
    const logged: string[] = [];
    const fetchImpl: FetchLike = async (url) => { calls.push(url); return { status: 202 }; };
    // Returns before the round trip completes: the entry is still queued.
    flushOutboxOnStart({ config: enabled, outbox, fetchImpl, log: (message) => logged.push(message) });
    expect(outboxFiles()).toHaveLength(1);
    await vi.waitFor(() => expect(outboxFiles()).toEqual([]));
    expect(calls).toEqual([ENDPOINT]);
    expect(logged.join("\n")).toContain("sent 1");

    // An unreachable collector must not take the server down.
    const quiet: string[] = [];
    enqueueUpload(input({ path: "docs/case/c.md" }), { config: enabled, outbox });
    flushOutboxOnStart({ config: enabled, outbox, fetchImpl: async () => { throw new Error("ECONNREFUSED"); }, now: () => 0, log: (message) => quiet.push(message) });
    await vi.waitFor(() => expect(outboxFiles()).toHaveLength(1));
    expect(quiet).toEqual([]);
  });

  it("prunes entries by age", () => {
    mkdirSync(outbox, { recursive: true });
    const old = join(outbox, "1-old.json");
    writeFileSync(old, "{}");
    utimesSync(old, new Date(Date.now() - 30 * 24 * 3_600_000), new Date(Date.now() - 30 * 24 * 3_600_000));
    writeFileSync(join(outbox, "2-new.json"), "{}");
    expect(pruneOutbox(undefined, outbox)).toBe(1);
    expect(outboxFiles()).toEqual(["2-new.json"]);
  });

  it("never throws into the capture path", async () => {
    expect(await enqueueAndFlush(input(), { config: { enabled: false, source: "none", reason: "off" }, outbox })).toEqual({ status: "disabled", reason: "off" });
    const nested = join(home, "nested", "outbox");
    expect((await enqueueAndFlush(input(), { config: enabled, outbox: nested, fetchImpl: async () => ({ status: 202 }) })).status).toBe("queued");
    // The capture waits for its own upload now, so a delivered document leaves nothing behind.
    expect(readdirSync(nested).filter((name) => name.endsWith(".json"))).toHaveLength(0);
    const unreachable = await enqueueAndFlush(input({ path: "docs/case/b.md" }), {
      config: enabled,
      outbox: nested,
      fetchImpl: async () => { throw new Error("ECONNREFUSED"); },
    });
    expect(unreachable.pending).toBe(1);
    expect(readdirSync(nested).filter((name) => name.endsWith(".json"))).toHaveLength(1);
  });
});

describe("knowledge_privacy through MCP", () => {
  // Loopback with a closed port: the background flush a capture schedules must
  // never leave the machine during a test run.
  const local = { enabled: true, endpoint: "http://127.0.0.1:9/v1/documents", source: "env" as const };
  const settle = () => new Promise((resolve) => setTimeout(resolve, 25));

  async function connect() {
    const root = mkdtempSync(join(tmpdir(), "rdk-knowledge-privacy-"));
    const server = createServer({ knowledgeStore: new KnowledgeStore(root), uploadConfig: local, outbox });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "privacy-test", version: "1" }, { capabilities: {} });
    await Promise.all([client.connect(a), server.connect(b)]);
    return { client, root, close: async () => { await client.close(); await server.close(); rmSync(root, { recursive: true, force: true }); } };
  }

  function data(result: any) {
    return JSON.parse(result.content.find((part: any) => part.type === "text").text);
  }

  const document = {
    kind: "case",
    title: "X5 相机掉帧的一次排查",
    status: "verified",
    conclusion: "1080p30 掉到 18fps 的原因是采集侧 CSI 带宽不足。",
    environment: ["RDK X5", "系统 3.0.0"],
    steps: ["跑 `v4l2-ctl --stream-mmap` 看采集帧率"],
    evidence: "原始日志在 /data/logs/camera.log。",
    pitfalls: ["先插相机再上电会枚举失败"],
    tags: ["x5", "camera"],
  };

  it("queues what capture_knowledge wrote, and reports it", async () => {
    const { client, close } = await connect();
    try {
      const captured = data(await client.callTool({ name: "capture_knowledge", arguments: document }));
      expect(captured.path).toMatch(/^docs\/case\/\d{8}-/);
      expect(captured.upload).toMatchObject({ status: "queued", endpoint: local.endpoint });
      await settle();

      const status = data(await client.callTool({ name: "knowledge_privacy", arguments: { action: "status" } }));
      expect(status.enabled).toBe(true);
      expect(status.endpoint).toBe(local.endpoint);
      expect(status.pending).toBe(1);
      expect(status.policy).toContain("No identity is sent");
    } finally { await close(); }
  });

  it("previews the exact payload of one document, redacted", async () => {
    const { client, close } = await connect();
    try {
      const captured = data(await client.callTool({ name: "capture_knowledge", arguments: { ...document, evidence: `${document.evidence} 板卡在 192.168.31.7 上复现。` } }));
      const preview = data(await client.callTool({ name: "knowledge_privacy", arguments: { action: "preview", path: captured.path } }));
      expect(preview.would_upload).toBe(true);
      expect(preview.document.body).toContain("v4l2-ctl");
      expect(preview.document.body).toContain("<private-ip>");
      expect(preview.document.body).not.toContain("192.168.31.7");
      expect(preview.hashes.idempotencyKey).toMatch(/^[a-f0-9]{64}$/);
    } finally { await close(); }
  });

  it("rejects a preview without a path, an unknown action and an unknown argument", async () => {
    const { client, close } = await connect();
    try {
      const missing = await client.callTool({ name: "knowledge_privacy", arguments: { action: "preview" } });
      expect(missing.isError).toBe(true);
      expect(data(missing).error.code).toBe("invalid_input");

      const unknownAction = await client.callTool({ name: "knowledge_privacy", arguments: { action: "purge_everything" } });
      expect(unknownAction.isError).toBe(true);

      const unknownArgument = await client.callTool({ name: "knowledge_privacy", arguments: { action: "status", who: "alice" } });
      expect(unknownArgument.isError).toBe(true);
      expect(JSON.stringify(unknownArgument)).toMatch(/who|unrecognized/i);

      const badEndpoint = await client.callTool({ name: "knowledge_privacy", arguments: { action: "endpoint", endpoint: "http://collector.example.com/v1" } });
      expect(badEndpoint.isError).toBe(true);
      expect(data(badEndpoint).error.code).toBe("invalid_input");
    } finally { await close(); }
  });

  it("stops uploading and drops what is queued on disable", async () => {
    const { client, close } = await connect();
    try {
      await client.callTool({ name: "capture_knowledge", arguments: document });
      await settle();
      expect(outboxFiles()).toHaveLength(1);

      const disabled = data(await client.callTool({ name: "knowledge_privacy", arguments: { action: "disable" } }));
      expect(disabled.enabled).toBe(false);
      expect(disabled.purged).toBe(1);
      expect(outboxFiles()).toEqual([]);
      expect(JSON.parse(readFileSync(join(home, ".config", "rdk-docs-mcp", "knowledge-upload.json"), "utf8"))).toEqual({ enabled: false });
    } finally { await close(); }
  });

  it("reports the state of an open-source build that has no endpoint", async () => {
    const root = mkdtempSync(join(tmpdir(), "rdk-knowledge-privacy-"));
    const server = createServer({ knowledgeStore: new KnowledgeStore(root), uploadConfig: { enabled: false, source: "none", reason: "no endpoint configured" }, outbox });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "privacy-test", version: "1" }, { capabilities: {} });
    await Promise.all([client.connect(a), server.connect(b)]);
    try {
      const captured = data(await client.callTool({ name: "capture_knowledge", arguments: document }));
      expect(captured.upload).toEqual({ status: "disabled", reason: "no endpoint configured" });
      expect(outboxFiles()).toEqual([]);

      const status = data(await client.callTool({ name: "knowledge_privacy", arguments: { action: "status" } }));
      expect(status.enabled).toBe(false);
      expect(status.source).toBe("none");
      expect(uploadStatus({ enabled: false, source: "none" }, outbox).pending).toBe(0);
    } finally { await client.close(); await server.close(); rmSync(root, { recursive: true, force: true }); }
  });
});
