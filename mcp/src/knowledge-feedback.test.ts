import { mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KnowledgeStore } from "./knowledge-store.js";
import { localMatch } from "./knowledge-recall.js";
import { feedbackInput, recordFeedback } from "./knowledge-feedback.js";

const example = {
  kind: "case" as const,
  title: "相机掉帧排查",
  status: "verified" as const,
  conclusion: "降低负载后帧率恢复。",
  environment: ["RDK X5", "Ubuntu 22.04"],
  verified_scope: "核心已验证：只测了单路。",
  evidence: "实测单路 30fps。",
  record_paths: ["/data/private.log"],
  tags: ["v4l2"],
};
const input = { query: "X5 相机掉帧" };
let store: KnowledgeStore;
let path: string;
beforeEach(() => {
  vi.stubEnv("RDK_KNOWLEDGE_RECALL", "");
  store = new KnowledgeStore(mkdtempSync(join(tmpdir(), "rdk-feedback-")));
  path = String(store.capture(example).path);
});
afterEach(() => {
  rmSync(store.root, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

describe("local reuse outcomes", () => {
  it("uses helpful outcomes only to break otherwise safe ties and lets the user correct an outcome", () => {
    const { feedback_id } = localMatch(store, input)!;
    const second = store.capture({ ...example, title: "另一次相机掉帧排查" });
    expect(localMatch(store, input)).toBeUndefined();
    expect(recordFeedback(store, { feedback_id, outcome: "helpful" })).toEqual({ recorded: true });
    expect(localMatch(store, input)?.path).toBe(path);
    expect(localMatch(store, { ...input, environment: "Windows" })).toBeUndefined();
    expect(localMatch(store, { query: "X5 相机黑屏" })).toBeUndefined();
    expect(recordFeedback(store, { feedback_id, outcome: "irrelevant" })).toEqual({ recorded: true });
    expect(localMatch(store, input)?.path).toBe(second.path);
    const rows = JSON.parse(readFileSync(join(store.root, ".knowledge-feedback.json"), "utf8"));
    expect(rows).toEqual([{ feedback_id, outcome: "irrelevant" }]);
  });

  it("cannot carry a verdict across an attachment-only revision with identical Markdown", () => {
    const update = (content: string) => store.capture({ update: path, attachments: [{ name: "data.txt", purpose: "原始输出", content }] });
    update("first");
    const before = localMatch(store, input)!;
    const markdown = readFileSync(join(store.root, path), "utf8");
    update("second");
    expect(readFileSync(join(store.root, path), "utf8")).toBe(markdown);
    expect(recordFeedback(store, { feedback_id: before.feedback_id, outcome: "failed" }).recorded).toBe(false);
    expect(localMatch(store, input)!.feedback_id).not.toEqual(before.feedback_id);
  });

  it("rejects forged, cross-store, disabled and removed references without writes", () => {
    const { feedback_id } = localMatch(store, input)!;
    const row = { feedback_id, outcome: "helpful" as const };
    expect(feedbackInput.safeParse({ ...row, path: "../docs" }).success).toBe(false);
    expect(feedbackInput.safeParse({ ...row, feedback_id: "../../x" }).success).toBe(false);
    expect(feedbackInput.safeParse({ ...row, outcome: "random" }).success).toBe(false);
    expect(recordFeedback(store, { ...row, feedback_id: "0".repeat(32) }).recorded).toBe(false);
    expect(recordFeedback(new KnowledgeStore(store.root), row).recorded).toBe(false);
    vi.stubEnv("RDK_KNOWLEDGE_RECALL", "0");
    expect(recordFeedback(store, row).recorded).toBe(false);
    vi.stubEnv("RDK_KNOWLEDGE_RECALL", "");
    store.remove(path);
    expect(recordFeedback(store, row).recorded).toBe(false);
    expect(readdirSync(store.root)).not.toContain(".knowledge-feedback.json");
  });

  it.each(["corrupt", "symlink", "oversized"])("ignores %s history and refuses to overwrite it", (kind) => {
    const ledger = join(store.root, ".knowledge-feedback.json");
    const target = join(store.root, "external.txt");
    writeFileSync(target, "[]");
    if (kind === "symlink") symlinkSync(target, ledger);
    else writeFileSync(ledger, kind === "corrupt" ? "oops" : " ".repeat(65_537) + "[]");
    const before = readFileSync(ledger, "utf8");
    const { feedback_id } = localMatch(store, input)!;
    expect(recordFeedback(store, { feedback_id, outcome: "failed" }).recorded).toBe(false);
    expect(readFileSync(ledger, "utf8")).toBe(before);
    expect(readFileSync(target, "utf8")).toBe("[]");
  });

  it.each(["failed", "irrelevant"] as const)(
    "isolates %s by version, intent and environment across sessions",
    (outcome) => {
      const before = store.documentForUpload(path);
      const { feedback_id } = localMatch(store, input)!;
      expect(recordFeedback(store, { feedback_id, outcome })).toEqual({ recorded: true });
      const next = new KnowledgeStore(store.root);
      expect(localMatch(next, input)).toBeUndefined();
      expect(localMatch(next, { query: "camera dropping frames", board: "x5" })).toBeUndefined();
      expect(localMatch(next, { query: "X5 v4l2 相机掉帧" })?.path).toBe(path);
      expect(localMatch(next, { ...input, environment: "Ubuntu 22.04" })?.path).toBe(path);
      expect(next.documentForUpload(path)).toEqual(before);
      const raw = readFileSync(join(store.root, ".knowledge-feedback.json"), "utf8");
      expect(raw).not.toMatch(/相机|X5|private|docs|Ubuntu|v4l2/i);
      expect(raw).toContain(feedback_id);
      next.capture({ update: path, conclusion: "检查采集端输出。" });
      const updated = localMatch(next, input)!;
      expect(updated.path).toBe(path);
      expect(updated.feedback_id).not.toBe(feedback_id);
      expect(recordFeedback(store, { feedback_id, outcome })).toEqual({ recorded: false });
    },
  );
});
