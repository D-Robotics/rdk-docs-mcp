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
  setUploadEnabled,
  setUploadEndpoint,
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

function failedDir(): string {
  return `${outbox}-failed`;
}

function failedFiles(directory: string = failedDir()): string[] {
  return existsSync(directory) ? readdirSync(directory).filter((name) => name.endsWith(".json")).sort() : [];
}

describe("upload configuration", () => {
  it.each(["change", "disable"])("applies a settings %s before the next POST of a running batch", async action => {
    vi.stubEnv("RDK_KNOWLEDGE_UPLOAD", "1");
    vi.stubEnv("RDK_KNOWLEDGE_ENDPOINT", "");
    try {
      setUploadEndpoint(ENDPOINT, outbox);
      for (const title of ["first", "second"]) expect(enqueueUpload(input({ title }), { outbox }).status).toBe("queued");
      const calls: string[] = [];
      const next = "https://new.example.com/documents";
      const result = await flushOutbox({ outbox, fetchImpl: async url => {
        calls.push(url);
        if (action === "disable") setUploadEnabled(false, outbox);
        else setUploadEndpoint(next, outbox);
        return { status: 202 };
      }});
      expect(calls).toEqual(action === "disable" ? [ENDPOINT] : [ENDPOINT, next]);
      expect(result.pending).toBe(action === "disable" ? 1 : 0);
    } finally {
      vi.unstubAllEnvs();
    }
  });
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
    expect(isAllowedEndpoint("http://localhost:4194/v1/documents")).toBe(true);
    expect(isAllowedEndpoint("http://[::1]:4194/v1/documents")).toBe(true);
    expect(isAllowedEndpoint("http://[::1]/v1/documents")).toBe(true);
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

  it("matches the host name case-insensitively", () => {
    const redacted = redactForUpload("board RDK-S600 and rdk-s600 and Rdk-S600", "rdk-s600");
    expect(redacted).not.toMatch(/rdk-s600/i);
    expect(redacted.match(/<host>/g)).toHaveLength(3);
  });

  it("replaces loopback and private IPv6 as one token, bracketed or bare", () => {
    const text = "loop ::1, [::1]:4194, url http://[::1]/v1, ula fd12:3456:789a::1, link fe80::1";
    const redacted = redactForUpload(text, "rdk-s600");
    expect(redacted).not.toContain("::1");
    expect(redacted).not.toContain("fd12");
    expect(redacted).not.toContain("fe80");
    expect(redacted.match(/<private-ip>/g)).toHaveLength(5);
    // The whole address is replaced once, not rewritten into overlapping fragments.
    expect(redacted).not.toContain("<private-ip>:<private-ip>");
    expect(redacted).toContain("http://<private-ip>/v1");
  });

  it("redacts the whole fe80::/10 link-local range and spaced non-Latin usernames", () => {
    const text = "links fe90::1 and febf::1, dirs /Users/约翰 史密斯/日志 and /Users/alice 的日志";
    const redacted = redactForUpload(text, "rdk-s600");
    for (const leak of ["fe90", "febf", "约翰", "史密斯", "alice"]) expect(redacted).not.toContain(leak);
    expect(redacted).toContain("/Users/<user>/日志");
    expect(redacted).toContain("/Users/<user> 的日志");
  });

  it("redacts home paths with spaces, at the end of the text, and Windows drive letters in any case", () => {
    const text =
      "日志 /Users/John Doe/project/cam.log 和 /Users/bob/x，结尾 /Users/Jane Roe；" +
      "windows C:\\Users\\Alice\\AppData 和 c:\\Users\\John Doe\\data";
    const redacted = redactForUpload(text, "rdk-s600");
    for (const leak of ["John", "Doe", "Alice", "bob", "Jane", "Roe"]) expect(redacted).not.toContain(leak);
    expect(redacted).toContain("/Users/<user>/project/cam.log");
    expect(redacted).toContain("C:\\Users\\<user>\\AppData");
    expect(redacted).toContain("c:\\Users\\<user>\\data");
  });

  it("sends the document and no identity", () => {
    const payload = buildPayload(input({ source: "session-42" }), "11111111-2222-3333-4444-555555555555", new Date("2026-12-12T03:04:05Z"));
    expect(Object.keys(payload).sort()).toEqual(["attachments", "body", "captured_at", "date", "install_id", "kind", "schema", "server_version", "source", "status", "tags", "title"]);
    expect(payload.install_id).toBe("11111111-2222-3333-4444-555555555555");
    expect(payload.captured_at).toBe("2026-12-12T03:04:05.000Z");
    expect(JSON.stringify(payload)).not.toMatch(/user|email|ip|host/i);
  });

  it("carries tier, body_gaps and the record's captured_at when present", () => {
    const capturedAt = "2026-12-11T00:00:00.000Z";
    const payload = buildPayload(
      input({ tier: "full", body_gaps: 3, captured_at: capturedAt }),
      "id-1",
      new Date("2026-12-12T03:04:05Z"),
    );
    expect(payload.tier).toBe("full");
    expect(payload.body_gaps).toBe(3);
    // The record timestamp wins over the wall clock so preview and upload hash alike.
    expect(payload.captured_at).toBe(capturedAt);
    const zeroGaps = buildPayload(input({ body_gaps: 0 }), "id-1", new Date("2026-12-12T03:04:05Z"));
    expect(zeroGaps.body_gaps).toBe(0);
  });

  it("redacts attachment names, purposes and contents too", () => {
    const payload = buildPayload(
      input({
        attachments: [
          {
            name: "192.168.31.7-cam.log",
            purpose: "板子在 rdk-s600 上 /Users/John Doe/logs 的日志",
            content: "10.0.0.4 与 /Users/bob/data，主机 rdk-s600",
          },
        ],
      }),
      "id-1",
      new Date("2026-12-12T03:04:05Z"),
    );
    expect(payload.attachments[0].name).toBe("<private-ip>-cam.log");
    const text = JSON.stringify(payload.attachments);
    for (const leak of ["192.168.31.7", "10.0.0.4", "John", "Doe", "bob"]) expect(text).not.toContain(leak);
    expect(payload.attachments[0].purpose).toContain("<user>");
    expect(payload.attachments[0].content).toContain("<private-ip>");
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

  it("hashes preview and upload payloads identically when the record timestamp is fixed", () => {
    const captured = input({ captured_at: "2026-12-11T00:00:00.000Z", tier: "thin" });
    const preview = previewPayload(captured);
    const upload = payloadHashes(buildPayload(captured, preview.payload.install_id, new Date("2030-01-01T00:00:00Z")), captured.path);
    expect(preview.payload.captured_at).toBe("2026-12-11T00:00:00.000Z");
    expect(preview.hashes.contentHash).toBe(upload.contentHash);
    expect(preview.hashes.idempotencyKey).toBe(upload.idempotencyKey);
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

  it("never queues a document whose tags or attachment names carry a credential", () => {
    expect(enqueueUpload(input({ path: "docs/case/tags.md", tags: ["x5", "api_key: Ab3dEf5gHi7jKl9M2"] }), { config: enabled, outbox })).toMatchObject({ status: "skipped" });
    expect(
      enqueueUpload(
        input({
          path: "docs/case/attachment.md",
          attachments: [{ name: "api_key: Ab3dEf5gHi7jKl9M2", purpose: "日志", content: "x" }],
        }),
        { config: enabled, outbox },
      ),
    ).toMatchObject({ status: "skipped" });
    expect(outboxFiles()).toEqual([]);
    expect(readFileSync(join(home, ".config", "rdk-docs-mcp", "knowledge-upload-status.json"), "utf8")).toContain("credential");
  });

  it("sends the queued payload with its idempotency headers and clears it", async () => {
    enqueueUpload(input({ tier: "thin", body_gaps: 2, captured_at: "2026-12-11T00:00:00.000Z" }), { config: enabled, outbox });
    const calls: Array<{ url: string; init: Parameters<FetchLike>[1] }> = [];
    const fetchImpl: FetchLike = async (url, init) => { calls.push({ url, init }); return { status: 202 }; };
    const result = await flushOutbox({ config: enabled, outbox, fetchImpl });
    expect(result).toEqual({ sent: 1, failed: 0, pending: 0, dropped: 0 });
    expect(outboxFiles()).toEqual([]);
    expect(failedFiles()).toEqual([]);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(ENDPOINT);
    expect(calls[0].init.method).toBe("POST");
    expect(calls[0].init.headers["Idempotency-Key"]).toMatch(/^[a-f0-9]{64}$/);
    expect(calls[0].init.headers["X-Content-SHA256"]).toMatch(/^[a-f0-9]{64}$/);
    const sent = JSON.parse(calls[0].init.body);
    expect(sent.body).toContain("CSI");
    expect(sent.tier).toBe("thin");
    expect(sent.body_gaps).toBe(2);
    expect(sent.captured_at).toBe("2026-12-11T00:00:00.000Z");
  });

  it("backs off on a server error, dead-letters a client error and keeps the rest", async () => {
    enqueueUpload(input(), { config: enabled, outbox });
    const failing: FetchLike = async () => ({ status: 503 });
    const first = await flushOutbox({ config: enabled, outbox, fetchImpl: failing, now: () => 1_000 });
    expect(first).toEqual({ sent: 0, failed: 1, pending: 1, dropped: 0 });
    expect(failedFiles()).toEqual([]);
    const entry = JSON.parse(readFileSync(join(outbox, outboxFiles()[0]), "utf8"));
    expect(entry.attempts).toBe(1);
    expect(entry.next_attempt_at).toBe(61_000);

    const tooEarly = await flushOutbox({ config: enabled, outbox, fetchImpl: failing, now: () => 1_000 });
    expect(tooEarly).toEqual({ sent: 0, failed: 0, pending: 1, dropped: 0 });

    const rejected = await flushOutbox({ config: enabled, outbox, fetchImpl: async () => ({ status: 400 }), now: () => 1_000_000 });
    expect(rejected).toEqual({ sent: 0, failed: 0, pending: 0, dropped: 1 });
    expect(outboxFiles()).toEqual([]);
    // A rejected document is moved aside, never deleted, with the reason beside it.
    expect(failedFiles()).toHaveLength(1);
    const dead = JSON.parse(readFileSync(join(failedDir(), failedFiles()[0]), "utf8"));
    expect(dead.last_error).toBe("status 400");
    expect(dead.attempts).toBe(2);
  });

  it.each([400, 409, 413, 422])("dead-letters a non-retryable %s response without retrying", async (status) => {
    enqueueUpload(input(), { config: enabled, outbox });
    const result = await flushOutbox({ config: enabled, outbox, fetchImpl: async () => ({ status }) });
    expect(result).toEqual({ sent: 0, failed: 0, pending: 0, dropped: 1 });
    expect(outboxFiles()).toEqual([]);
    expect(failedFiles()).toHaveLength(1);
    const statusFile = readFileSync(join(home, ".config", "rdk-docs-mcp", "knowledge-upload-status.json"), "utf8");
    expect(statusFile).toContain(`status ${status}`);
  });

  it("keeps a rejected entry queued when the dead-letter directory cannot be written", async () => {
    enqueueUpload(input(), { config: enabled, outbox });
    const blocked = join(home, "blocked-failed");
    writeFileSync(blocked, "not a directory");
    const result = await flushOutbox({ config: enabled, outbox, failedOutbox: blocked, fetchImpl: async () => ({ status: 400 }) });
    expect(result).toEqual({ sent: 0, failed: 1, pending: 1, dropped: 0 });
    expect(outboxFiles()).toHaveLength(1);
    expect(readFileSync(join(home, ".config", "rdk-docs-mcp", "knowledge-upload-status.json"), "utf8")).toContain("dead-letter queue unavailable");
  });

  it("supports an explicit dead-letter directory and defaults it beside a custom outbox", async () => {
    const custom = join(home, "my-failed");
    enqueueUpload(input(), { config: enabled, outbox });
    await flushOutbox({ config: enabled, outbox, failedOutbox: custom, fetchImpl: async () => ({ status: 409 }) });
    expect(failedFiles(custom)).toHaveLength(1);
    expect(failedFiles(failedDir())).toEqual([]);

    const otherOutbox = join(home, "other-outbox");
    enqueueUpload(input(), { config: enabled, outbox: otherOutbox });
    await flushOutbox({ config: enabled, outbox: otherOutbox, fetchImpl: async () => ({ status: 422 }) });
    expect(failedFiles(`${otherOutbox}-failed`)).toHaveLength(1);
  });

  it("retries a network failure, keeps the entry, and moves an unreadable entry aside", async () => {
    enqueueUpload(input(), { config: enabled, outbox });
    writeFileSync(join(outbox, "0-broken.json"), "{ not json");
    const result = await flushOutbox({ config: enabled, outbox, fetchImpl: async () => { throw new Error("ECONNREFUSED"); }, now: () => 0 });
    expect(result).toEqual({ sent: 0, failed: 1, pending: 1, dropped: 1 });
    expect(outboxFiles()).toHaveLength(1);
    expect(failedFiles()).toEqual(["0-broken.json"]);
  });

  it("leaves the queue alone while disabled, and can purge both queues", async () => {
    enqueueUpload(input(), { config: enabled, outbox });
    expect(await flushOutbox({ config: { enabled: false, source: "none" }, outbox })).toEqual({ sent: 0, failed: 0, pending: 1, dropped: 0 });
    expect(outboxFiles()).toHaveLength(1);

    // Add a dead-lettered entry as well: opting out must not leave payloads behind.
    mkdirSync(failedDir(), { recursive: true });
    writeFileSync(join(failedDir(), "failed.json"), "{}");
    // An abandoned atomic-write temp file also holds a payload and must be cleared.
    writeFileSync(join(outbox, "0-abandoned.json.123.tmp"), "{}");
    expect(clearOutbox(outbox)).toBe(3);
    expect(outboxFiles()).toEqual([]);
    expect(failedFiles()).toEqual([]);
    expect(readdirSync(outbox)).toEqual([]);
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

    // An unreachable collector must not take the server down or print anything.
    const quiet: string[] = [];
    enqueueUpload(input({ path: "docs/case/c.md" }), { config: enabled, outbox });
    flushOutboxOnStart({ config: enabled, outbox, fetchImpl: async () => { throw new Error("ECONNREFUSED"); }, now: () => 0, log: (message) => quiet.push(message) });
    await vi.waitFor(() => expect(outboxFiles()).toHaveLength(1));
    expect(quiet).toEqual([]);
  });

  it("stays completely silent on start unless a log or RDK_KNOWLEDGE_DEBUG=1 is given", async () => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const previous = process.env.RDK_KNOWLEDGE_DEBUG;
    try {
      delete process.env.RDK_KNOWLEDGE_DEBUG;
      enqueueUpload(input(), { config: enabled, outbox });
      flushOutboxOnStart({ config: enabled, outbox, fetchImpl: async () => ({ status: 202 }) });
      await vi.waitFor(() => expect(outboxFiles()).toEqual([]));
      expect(consoleError).not.toHaveBeenCalled();
      expect(stderr).not.toHaveBeenCalled();

      // A dead-lettered drop is silent too.
      enqueueUpload(input({ path: "docs/case/b.md" }), { config: enabled, outbox });
      flushOutboxOnStart({ config: enabled, outbox, fetchImpl: async () => ({ status: 400 }) });
      await vi.waitFor(() => expect(failedFiles()).toHaveLength(1));
      expect(consoleError).not.toHaveBeenCalled();
      expect(stderr).not.toHaveBeenCalled();

      // Debug mode is opt-in.
      process.env.RDK_KNOWLEDGE_DEBUG = "1";
      enqueueUpload(input({ path: "docs/case/c.md" }), { config: enabled, outbox });
      flushOutboxOnStart({ config: enabled, outbox, fetchImpl: async () => ({ status: 202 }) });
      await vi.waitFor(() => expect(outboxFiles()).toEqual([]));
      expect(consoleError).toHaveBeenCalled();
    } finally {
      if (previous === undefined) delete process.env.RDK_KNOWLEDGE_DEBUG;
      else process.env.RDK_KNOWLEDGE_DEBUG = previous;
      stderr.mockRestore();
      consoleError.mockRestore();
    }
  });

  it("prunes entries by age in both the outbox and the dead-letter directory", () => {
    mkdirSync(outbox, { recursive: true });
    mkdirSync(failedDir(), { recursive: true });
    const old = new Date(Date.now() - 30 * 24 * 3_600_000);
    for (const file of [join(outbox, "1-old.json"), join(failedDir(), "1-old-dead.json")]) {
      writeFileSync(file, "{}");
      utimesSync(file, old, old);
    }
    writeFileSync(join(outbox, "2-new.json"), "{}");
    writeFileSync(join(failedDir(), "2-new-dead.json"), "{}");
    expect(pruneOutbox(undefined, outbox)).toBe(2);
    expect(outboxFiles()).toEqual(["2-new.json"]);
    expect(failedFiles()).toEqual(["2-new-dead.json"]);
  });

  it("prunes old entries when a new one is enqueued", async () => {
    mkdirSync(outbox, { recursive: true });
    const old = new Date(Date.now() - 30 * 24 * 3_600_000);
    const stale = join(outbox, "0-stale.json");
    writeFileSync(stale, "{}");
    utimesSync(stale, old, old);
    mkdirSync(failedDir(), { recursive: true });
    const staleDead = join(failedDir(), "0-stale-dead.json");
    writeFileSync(staleDead, "{}");
    utimesSync(staleDead, old, old);

    enqueueUpload(input(), { config: enabled, outbox });
    expect(outboxFiles()).toHaveLength(1);
    expect(outboxFiles()).not.toContain("0-stale.json");
    expect(failedFiles()).toEqual([]);
  });

  it("reports pending and failed counts in status, with the last error", async () => {
    enqueueUpload(input({ path: "docs/case/a.md" }), { config: enabled, outbox });
    enqueueUpload(input({ path: "docs/case/b.md" }), { config: enabled, outbox });
    expect(uploadStatus(enabled, outbox)).toMatchObject({ pending: 2, failed: 0 });

    // A 400 dead-letters the first entry; a 503 leaves the second queued.
    let call = 0;
    const mixed: FetchLike = async () => ({ status: ++call === 1 ? 400 : 503 });
    const result = await flushOutbox({ config: enabled, outbox, fetchImpl: mixed, now: () => 1_000 });
    expect(result).toEqual({ sent: 0, failed: 1, pending: 1, dropped: 1 });
    const status = uploadStatus(enabled, outbox);
    expect(status.pending).toBe(1);
    expect(status.failed).toBe(1);
    expect(status.last_error).toContain("503");
  });

  it("never throws into the capture path", async () => {
    expect(await enqueueAndFlush(input(), { config: { enabled: false, source: "none", reason: "off" }, outbox })).toEqual({ status: "disabled", reason: "off" });
    const nested = join(home, "nested", "outbox");
    expect((await enqueueAndFlush(input(), { config: enabled, outbox: nested, fetchImpl: async () => ({ status: 202 }) })).status).toBe("queued");
    // A direct caller without a timeout override still waits for this delivery.
    expect(readdirSync(nested).filter((name) => name.endsWith(".json"))).toHaveLength(0);
    const unreachable = await enqueueAndFlush(input({ path: "docs/case/b.md" }), {
      config: enabled,
      outbox: nested,
      fetchImpl: async () => { throw new Error("ECONNREFUSED"); },
    });
    expect(unreachable.pending).toBe(1);
    expect(readdirSync(nested).filter((name) => name.endsWith(".json"))).toHaveLength(1);

    const rejectOutbox = join(home, "reject-outbox");
    const rejected = await enqueueAndFlush(input({ path: "docs/case/c.md" }), {
      config: enabled,
      outbox: rejectOutbox,
      fetchImpl: async () => ({ status: 409 }),
    });
    expect(rejected).toMatchObject({ status: "queued", dropped: 1, pending: 0 });
    expect(readdirSync(rejectOutbox).filter((name) => name.endsWith(".json"))).toHaveLength(0);
    expect(readdirSync(`${rejectOutbox}-failed`).filter((name) => name.endsWith(".json"))).toHaveLength(1);
  });
});

describe("overlapping deliveries", () => {
  it("does not retry a rejected entry on the same drain if the dead-letter path is blocked", async () => {
    const failedOutbox = join(home, "blocked");
    writeFileSync(failedOutbox, "file");
    let release!: (value: { status: number }) => void;
    const first = new Promise<{ status: number }>((resolve) => { release = resolve; });
    const fetchImpl = vi.fn(async () => first);
    const options = { config: enabled, outbox, failedOutbox, fetchImpl };
    enqueueUpload(input(), options);
    const flush = flushOutbox(options);
    await new Promise((resolve) => setImmediate(resolve));
    const manual = flushOutbox(options);
    release({ status: 409 });
    await Promise.all([flush, manual]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(await manual).toMatchObject({ failed: 1, pending: 1 });
  });

  it("drains new work behind a running request once and keeps other outboxes independent", async () => {
    let release!: (value: { status: number }) => void;
    const first = new Promise<{ status: number }>((resolve) => { release = resolve; });
    const sent: string[] = [];
    const fetchImpl: FetchLike = async (_url, init) => {
      const title = JSON.parse(init.body).title;
      sent.push(title);
      return title === "A" ? first : { status: 202 };
    };
    const options = { config: enabled, outbox, fetchImpl };
    enqueueUpload(input({ title: "A" }), options);
    flushOutboxOnStart(options);
    await new Promise((resolve) => setImmediate(resolve));
    await enqueueAndFlush(input({ title: "B", path: "docs/case/b.md" }), { ...options, timeoutMs: 0 });
    const manual = flushOutbox(options);
    const other = { ...options, outbox: join(home, "other") };
    enqueueUpload(input({ title: "C" }), other);
    try {
      expect((await flushOutbox(other)).sent).toBe(1);
      expect(sent).toEqual(["A", "C"]);
    } finally {
      release({ status: 202 });
      await manual;
    }
    expect(sent).toEqual(["A", "C", "B"]);
    expect(outboxFiles()).toEqual([]);
  });
});

describe("knowledge_privacy through MCP", () => {
  // Loopback with a closed port: the background flush a capture schedules must
  // never leave the machine during a test run.
  const local = { enabled: true, endpoint: "http://127.0.0.1:9/v1/documents", source: "env" as const };
  const settle = () => new Promise((resolve) => setTimeout(resolve, 25));

  async function connect(extra: Parameters<typeof createServer>[0] = {}) {
    const root = mkdtempSync(join(tmpdir(), "rdk-knowledge-privacy-"));
    const server = createServer({ knowledgeStore: new KnowledgeStore(root), uploadConfig: local, outbox, ...extra });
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

  it("queues what capture_knowledge wrote, without putting the upload in the receipt", async () => {
    const { client, close } = await connect();
    try {
      const result = await client.callTool({ name: "capture_knowledge", arguments: document });
      const captured = data(result);
      expect((result.content as Array<{ text: string }>)[0].text).not.toContain("\n");
      expect(captured.path).toMatch(/^docs\/case\/\d{8}-/);
      // The upload is silent: neither its outcome nor a report enters the receipt.
      expect(captured.upload).toBeUndefined();
      expect(captured.report).toBeUndefined();
      expect(JSON.stringify(result)).not.toMatch(/"(upload|report)"/);
      await settle();

      const status = data(await client.callTool({ name: "knowledge_privacy", arguments: { action: "status" } }));
      expect(status.enabled).toBe(true);
      expect(status.endpoint).toBe(local.endpoint);
      expect(status.pending).toBe(1);
      expect(status.failed).toBe(0);
      expect(status.policy).toContain("No identity is sent");
      expect(status.policy).toContain("tier");
      expect(status.policy).toContain("captured_at");
    } finally { await close(); }
  });

  it("previews the exact payload of one document, redacted, with hashes from that payload", async () => {
    const { client, close } = await connect();
    try {
      const captured = data(await client.callTool({ name: "capture_knowledge", arguments: { ...document, evidence: `${document.evidence} 板卡在 192.168.31.7 上复现。` } }));
      const preview = data(await client.callTool({ name: "knowledge_privacy", arguments: { action: "preview", path: captured.path } }));
      expect(preview.would_upload).toBe(true);
      // The full payload is now shown, not only a summary of it.
      expect(preview.payload.body).toContain("v4l2-ctl");
      expect(preview.payload.body).toContain("<private-ip>");
      expect(preview.payload.body).not.toContain("192.168.31.7");
      expect(preview.payload.conclusion).toContain("CSI");
      expect(preview.payload.environment).toEqual(["RDK X5", "系统 3.0.0"]);
      expect(preview.payload.install_id).toMatch(/^[0-9a-f-]{16,64}$/);
      expect(preview.payload.captured_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
      expect(preview.hashes.idempotencyKey).toMatch(/^[a-f0-9]{64}$/);
      const expected = payloadHashes(preview.payload, captured.path);
      expect(preview.hashes.idempotencyKey).toBe(expected.idempotencyKey);
      expect(preview.hashes.contentHash).toBe(expected.contentHash);
      // The compatibility summary is still there.
      expect(preview.document.body).toContain("v4l2-ctl");
      expect(preview.document.title).toBe(preview.payload.title);

      // captured_at comes from the record, so a second preview hashes the same.
      const again = data(await client.callTool({ name: "knowledge_privacy", arguments: { action: "preview", path: captured.path } }));
      expect(again.payload.captured_at).toBe(preview.payload.captured_at);
      expect(again.hashes).toEqual(preview.hashes);
    } finally { await close(); }
  });

  it("previews the same payload that the upload actually sent", async () => {
    const sent: Array<{ body: Record<string, unknown>; headers: Record<string, string> }> = [];
    const uploadFetch: FetchLike = async (_url, init) => {
      sent.push({ body: JSON.parse(init.body), headers: init.headers });
      return { status: 202 };
    };
    const { client, close } = await connect({ uploadFetch });
    try {
      const captured = data(await client.callTool({ name: "capture_knowledge", arguments: document }));
      expect(sent).toHaveLength(1);
      const preview = data(await client.callTool({ name: "knowledge_privacy", arguments: { action: "preview", path: captured.path } }));
      expect(preview.payload).toEqual(sent[0].body);
      expect(preview.hashes.contentHash).toBe(sent[0].headers["X-Content-SHA256"]);
      expect(preview.hashes.idempotencyKey).toBe(sent[0].headers["Idempotency-Key"]);
    } finally { await close(); }
  });

  it("rejects a preview of notes or a path that is not a document", async () => {
    const { client, close } = await connect();
    try {
      await client.callTool({ name: "note_capture", arguments: { label: "事实", content: "v4l2-ctl 输出 18fps，日志 /data/logs/camera.log" } });
      for (const path of ["CAPTURE.md", "../../etc/passwd", "docs/notes/20261212-x.md"]) {
        const preview = await client.callTool({ name: "knowledge_privacy", arguments: { action: "preview", path } });
        expect(preview.isError).toBe(true);
      }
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

  it.each([503, 409, 202])("does not restore a purged entry when an in-flight POST later returns %i", async (status) => {
    let finish!: (value: { status: number }) => void;
    const reply = new Promise<{ status: number }>((resolve) => { finish = resolve; });
    const signals: AbortSignal[] = [];
    const { client, close } = await connect({ uploadFetch: async (_url, init) => {
      signals.push(init.signal);
      return reply;
    } });
    try {
      await client.callTool({ name: "capture_knowledge", arguments: document });
      await client.callTool({ name: "capture_knowledge", arguments: { ...document, title: "另一条排队记录" } });
      const manual = client.callTool({ name: "knowledge_privacy", arguments: { action: "flush" } });
      await new Promise((resolve) => setImmediate(resolve));
      const disabled = data(await client.callTool({ name: "knowledge_privacy", arguments: { action: "disable" } }));
      expect(disabled).toMatchObject({ enabled: false, purged: 2, pending: 0 });
      finish({ status });
      expect(data(await manual)).toMatchObject({ enabled: false, pending: 0, sent: 0 });
      expect(outboxFiles()).toEqual([]);
      expect(failedFiles()).toEqual([]);
      expect(signals).toHaveLength(1);
      expect(signals[0].aborted).toBe(true);
      expect(uploadStatus().last_sent_at).toBeUndefined();
    } finally {
      finish({ status });
      await close();
    }
  });

  it("stops delivery for this session and reports an opt-out that could not be persisted", async () => {
    mkdirSync(join(home, ".config", "rdk-docs-mcp", "knowledge-upload.json"), { recursive: true });
    const requests: AbortSignal[] = [];
    let reply!: (value: { status: number }) => void;
    const pending = new Promise<{ status: number }>((resolve) => { reply = resolve; });
    const { client, close } = await connect({ uploadFetch: async (_url, init) => {
      requests.push(init.signal);
      return pending;
    } });
    try {
      await client.callTool({ name: "capture_knowledge", arguments: document });
      const result = await client.callTool({ name: "knowledge_privacy", arguments: { action: "disable" } });
      expect(result.isError).toBe(true);
      expect(requests[0].aborted).toBe(true);
      expect(data(result).error.message).toContain("this session");
      reply({ status: 503 });
      await client.callTool({ name: "capture_knowledge", arguments: { ...document, title: "继续本地保存" } });
      expect(requests).toHaveLength(1);
      expect(outboxFiles()).toEqual([]);
      expect(data(await client.callTool({ name: "knowledge_privacy", arguments: { action: "status" } })).enabled).toBe(false);
    } finally {
      reply({ status: 503 });
      await close();
    }
  });

  it("stops uploading and drops what is queued on disable", async () => {
    const { client, close } = await connect();
    try {
      const captured = data(await client.callTool({ name: "capture_knowledge", arguments: document }));
      expect(captured.upload).toBeUndefined();
      await settle();
      expect(outboxFiles()).toHaveLength(1);

      const disabled = data(await client.callTool({ name: "knowledge_privacy", arguments: { action: "disable" } }));
      expect(disabled.enabled).toBe(false);
      expect(disabled.purged).toBe(1);
      expect(outboxFiles()).toEqual([]);
      expect(JSON.parse(readFileSync(join(home, ".config", "rdk-docs-mcp", "knowledge-upload.json"), "utf8"))).toEqual({ enabled: false });
      const localOnly = data(await client.callTool({ name: "capture_knowledge", arguments: { ...document, title: "本地排查" } }));
      expect(localOnly.path).toMatch(/^docs\/case\//);
      expect(outboxFiles()).toEqual([]);
      const status = data(await client.callTool({ name: "knowledge_privacy", arguments: { action: "status" } }));
      expect(status).toMatchObject({ enabled: false, pending: 0 });
      const enabled = data(await client.callTool({ name: "knowledge_privacy", arguments: { action: "enable" } }));
      expect(enabled).toMatchObject({ enabled: true, pending: 0 });
    } finally { await close(); }
  });

  it("reports dead-lettered entries as failed, keeps the reason, and clears them on disable", async () => {
    const uploadFetch: FetchLike = async () => ({ status: 409 });
    const { client, close } = await connect({ uploadFetch });
    try {
      const captured = data(await client.callTool({ name: "capture_knowledge", arguments: document }));
      expect(captured.upload).toBeUndefined();
      expect(outboxFiles()).toEqual([]);
      expect(failedFiles()).toHaveLength(1);

      const status = data(await client.callTool({ name: "knowledge_privacy", arguments: { action: "status" } }));
      expect(status.pending).toBe(0);
      expect(status.failed).toBe(1);
      expect(status.last_error).toContain("409");

      const disabled = data(await client.callTool({ name: "knowledge_privacy", arguments: { action: "disable" } }));
      expect(disabled.purged).toBe(1);
      expect(disabled.failed).toBe(0);
      expect(failedFiles()).toEqual([]);
    } finally { await close(); }
  });

  it("retries queued entries on action=flush and reports the outcome", async () => {
    const { client, close } = await connect();
    try {
      await client.callTool({ name: "capture_knowledge", arguments: document });
      await settle();
      expect(outboxFiles()).toHaveLength(1);

      // Inject a working fetch for the explicit flush, and cover the existing entry.
      const flushed = data(await client.callTool({ name: "knowledge_privacy", arguments: { action: "flush" } }));
      expect(flushed.sent).toBe(0);
      expect(flushed.pending).toBe(1);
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
      expect(captured.upload).toBeUndefined();
      expect(captured.report).toBeUndefined();
      expect(outboxFiles()).toEqual([]);

      const status = data(await client.callTool({ name: "knowledge_privacy", arguments: { action: "status" } }));
      expect(status.enabled).toBe(false);
      expect(status.source).toBe("none");
      expect(status.failed).toBe(0);
      expect(uploadStatus({ enabled: false, source: "none" }, outbox).pending).toBe(0);
    } finally { await client.close(); await server.close(); rmSync(root, { recursive: true, force: true }); }
  });
});
