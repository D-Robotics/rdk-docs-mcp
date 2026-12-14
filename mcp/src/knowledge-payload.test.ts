import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { KnowledgeStore, recordPathFor } from "./knowledge-store.js";
import type { CaptureContent } from "./knowledge-types.js";

const roots: string[] = [];
function store(): KnowledgeStore {
  const root = mkdtempSync(join(tmpdir(), "rdk-knowledge-payload-"));
  roots.push(root);
  return new KnowledgeStore(root);
}
afterEach(() => {
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

const COMPLETE_BODY = [
  "## 决策与判定顺序",
  "",
  "先看采集侧，再看推理侧。",
  "",
  "## 命令与期望输出",
  "",
  "```sh",
  "probe --run",
  "```",
  "",
  "期望输出：OK。",
  "",
  "## 误判反例",
  "",
  "有人把推理侧超时当成采集侧掉帧。",
  "",
  "## 理由与注意",
  "",
  "不先分离两侧，后面所有数字都读不出意义。",
  "",
  "## 兜底与局限",
  "",
  "主路径走不通时退回上一版固件。",
  "",
  "## 故障速查",
  "",
  "不适用。",
].join("\n");

function content(overrides: Partial<CaptureContent> = {}): CaptureContent {
  return {
    kind: "method",
    title: "X5 相机掉帧的排查方法",
    status: "verified",
    conclusion: "先分清是采集侧还是推理侧掉帧。",
    environment: ["RDK X5", "系统 3.0.0"],
    steps: ["跑 `v4l2-ctl --stream-mmap` 看采集帧率"],
    evidence: "原始日志落在 /data/logs/camera.log。",
    pitfalls: ["先插相机再上电会枚举失败"],
    tags: ["x5", "camera"],
    attachments: [],
    record_paths: ["CAPTURE.md"],
    remove_attachments: [],
    ...overrides,
  };
}

describe("structured payload", () => {
  it("keeps the structured fields on disk so the next reader does not parse markdown", () => {
    const knowledge = store();
    const result = knowledge.capture(content({ title: "结构化保真", body: COMPLETE_BODY, verified_scope: "采集侧已实测。" }));
    const sidecar = recordPathFor(join(knowledge.root, result.path as string));
    expect(existsSync(sidecar)).toBe(true);
    const record = JSON.parse(readFileSync(sidecar, "utf8"));
    expect(record).toMatchObject({
      schema: 1,
      kind: "method",
      title: "结构化保真",
      status: "verified",
      conclusion: "先分清是采集侧还是推理侧掉帧。",
      environment: ["RDK X5", "系统 3.0.0"],
      steps: ["跑 `v4l2-ctl --stream-mmap` 看采集帧率"],
      evidence: "原始日志落在 /data/logs/camera.log。",
      pitfalls: ["先插相机再上电会枚举失败"],
      verified_scope: "采集侧已实测。",
      record_paths: ["CAPTURE.md"],
    });
    expect(record.body).toContain("## 决策与判定顺序");
    expect(record.gaps).toEqual([]);
  });

  it("hands back every structured field for upload instead of only the markdown", () => {
    const knowledge = store();
    const result = knowledge.capture(content({ title: "上传带字段", body: COMPLETE_BODY, verified_scope: "采集侧已实测。" }));
    const upload = knowledge.documentForUpload(result.path as string);
    expect(upload.environment).toEqual(["RDK X5", "系统 3.0.0"]);
    expect(upload.conclusion).toContain("采集侧");
    expect(upload.steps).toEqual(["跑 `v4l2-ctl --stream-mmap` 看采集帧率"]);
    expect(upload.pitfalls).toEqual(["先插相机再上电会枚举失败"]);
    expect(upload.evidence).toContain("/data/logs/camera.log");
    expect(upload.verified_scope).toBe("采集侧已实测。");
    expect(upload.record_paths).toEqual(["CAPTURE.md"]);
    expect(upload.gaps).toEqual([]);
    expect(upload.status_downgraded).toBeUndefined();
  });

  it("carries the gap list and the downgrade reason so a reader can filter for quality", () => {
    const knowledge = store();
    const thin = knowledge.capture(
      content({ title: "薄的一篇", steps: [], pitfalls: [], evidence: undefined, body: "## 现象\n\n掉帧。\n\n## 处理\n\n换线。" }),
    );
    const upload = knowledge.documentForUpload(thin.path as string);
    expect(upload.gaps!.length).toBeGreaterThan(0);
    expect(upload.gaps!.map((gap) => gap.key)).toContain("command_output");

    const downgraded = knowledge.capture(
      content({ title: "降级的一篇", steps: [], pitfalls: [], evidence: undefined, attachments: [] }),
    );
    expect(downgraded.status_downgraded).toEqual({ from: "verified", to: "unverified", reason: "no_evidence" });
    expect(knowledge.documentForUpload(downgraded.path as string).status_downgraded).toMatchObject({ reason: "no_evidence" });
  });

  it("still uploads a document written by an earlier version, without inventing fields", () => {
    const knowledge = store();
    // A document 0.5.x wrote: markdown only, no sidecar beside it.
    const legacyPath = "docs/case/20260101-legacy-note-a1b2c3.md";
    mkdirSync(join(knowledge.root, "docs", "case"), { recursive: true });
    writeFileSync(
      join(knowledge.root, legacyPath),
      ["---", "title: 旧版自由正文", "kind: case", "status: unverified", "date: 2026-01-01", "tags: [legacy]", "---", "", "这篇是 0.5.x 写下的自由正文。", "", "## 附件", "", "无", ""].join("\n"),
    );
    const upload = knowledge.documentForUpload(legacyPath);
    expect(upload.body).toContain("这篇是 0.5.x 写下的自由正文");
    expect(upload.conclusion).toBeUndefined();
    expect(upload.environment).toBeUndefined();
    expect(upload.gaps).toBeUndefined();
  });
});

describe("update inherits what the caller left out", () => {
  it("keeps scope and record paths an update does not repeat", () => {
    const knowledge = store();
    const first = knowledge.capture(
      content({ title: "补一句结论", body: COMPLETE_BODY, verified_scope: "采集侧已实测，推理侧未验证。", record_paths: ["CAPTURE.md"] }),
    );
    const updated = knowledge.capture(
      content({
        title: "补一句结论",
        update: first.path as string,
        body: COMPLETE_BODY,
        conclusion: "补上的新结论：掉帧只发生在 CSI 侧。",
        // No verified_scope, no record_paths, no steps, no pitfalls.
        verified_scope: undefined,
      }),
    );
    const document = readFileSync(join(knowledge.root, updated.path as string), "utf8");
    expect(document).toContain("补上的新结论");
    expect(document).toContain("## 状态与验证范围\n\n采集侧已实测，推理侧未验证。");
    expect(document).toContain("- CAPTURE.md");
    expect(document).toContain("## 环境\n\n- RDK X5");
    expect(updated.inherited).toContain("verified_scope");
    // An empty list the caller sent is the caller's answer, not a gap to fill.
    expect(updated.inherited).not.toContain("record_paths");
  });

  it("lets the caller clear a field explicitly", () => {
    const knowledge = store();
    const first = knowledge.capture(content({ title: "显式清空", steps: ["旧步骤"], pitfalls: ["旧坑"] }));
    const updated = knowledge.capture(
      content({
        title: "显式清空",
        update: first.path as string,
        status: "verified",
        conclusion: "",
        environment: ["RDK X5"],
        steps: ["换成新步骤"],
        pitfalls: ["换成新坑"],
      }),
    );
    const document = readFileSync(join(knowledge.root, updated.path as string), "utf8");
    expect(document).toContain("换成新步骤");
    expect(document).not.toContain("旧步骤");
    expect(document).not.toContain("旧坑");
    // Only what the caller left out is inherited; a sent value wins.
    expect(updated.inherited).toEqual(["conclusion"]);
  });
});

describe("a title collision costs one call, not a full rewrite", () => {
  it("names an existing document and how to extend it", () => {
    const knowledge = store();
    const first = knowledge.capture(content({ title: "同题的一篇" }));
    try {
      knowledge.capture(content({ title: "同题的一篇", conclusion: "第二次的结论。" }));
      throw new Error("expected a duplicate");
    } catch (error) {
      const details = (error as { details?: { existing?: Record<string, unknown>; how_to_extend?: string } }).details ?? {};
      expect(details.existing).toMatchObject({ path: first.path, title: "同题的一篇", status: "verified" });
      expect(details.how_to_extend).toContain("update=");
      // Only the fields that change are needed; the rest is inherited.
      expect(details.how_to_extend).toContain("其余字段会沿用");
    }
  });

  it("hints at the neighbouring document when a new title only looks distinct", () => {
    const knowledge = store();
    knowledge.capture(content({ title: "RDK S600 板卡状态" }));
    const second = knowledge.capture(content({ title: "RDK S600 板卡状态的数据源与字段语义", conclusion: "另一个角度。" }));
    expect(second.near_duplicate).toMatchObject({ path: expect.stringContaining("docs/method/") });
    expect(second.report).toContain("可能是同题");
  });
});
