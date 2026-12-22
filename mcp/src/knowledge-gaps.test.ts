import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { KnowledgeStore, gapFields, recordPathFor, sectionSuggestions, tierOf } from "./knowledge-store.js";
import type { CaptureContent } from "./knowledge-types.js";

const roots: string[] = [];
function store(): KnowledgeStore {
  const root = mkdtempSync(join(tmpdir(), "rdk-knowledge-gaps-"));
  roots.push(root);
  return new KnowledgeStore(root);
}
afterEach(() => {
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

const SECTION_KEYS = ["decision_order", "command_output", "misjudgement", "reasons", "fallback", "troubleshooting"] as const;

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
    title: "缺口测试的一篇",
    status: "verified",
    conclusion: "先分清是采集侧还是推理侧掉帧，再分别验证。",
    environment: ["RDK X5"],
    steps: ["跑 `v4l2-ctl --stream-mmap` 看采集帧率"],
    evidence: "原始日志落在 /data/logs/camera.log。",
    pitfalls: ["先插相机再上电会枚举失败"],
    tags: ["x5"],
    attachments: [],
    record_paths: ["CAPTURE.md"],
    remove_attachments: [],
    ...overrides,
  };
}

describe("shared gap fixture (TS side; Python reads the same file)", () => {
  const fixture = JSON.parse(
    readFileSync(new URL("./fixtures/knowledge-gap-cases.json", import.meta.url), "utf8"),
  ) as {
    cases: Array<{
      name: string;
      body: string;
      document: {
        tier: "thin" | "full";
        verified_scope: string | null;
        record_paths: string[];
        steps: string[];
        pitfalls: string[];
        evidence: string | null;
      };
      expected_section_gaps: string[];
      expected_gap_keys: string[];
    }>;
  };

  it("covers all six sections, synonyms, negation, empty sections and fences", () => {
    expect(fixture.cases.length).toBeGreaterThanOrEqual(18);
    for (const testCase of fixture.cases) {
      const { document } = testCase;
      const built: CaptureContent = {
        kind: "method",
        title: testCase.name,
        status: "unverified",
        conclusion: "这是一个足够长的结论用于共享 fixture 测试。",
        environment: ["RDK X5"],
        steps: document.steps ?? [],
        pitfalls: document.pitfalls ?? [],
        ...(document.evidence ? { evidence: document.evidence } : {}),
        ...(document.verified_scope ? { verified_scope: document.verified_scope } : {}),
        record_paths: document.record_paths ?? [],
        tags: [],
        attachments: [],
        remove_attachments: [],
        ...(testCase.body ? { body: testCase.body } : {}),
      };
      expect(tierOf(built), testCase.name).toBe(document.tier);
      const gaps = gapFields(built);
      expect(gaps.map((gap) => gap.key), testCase.name).toEqual(testCase.expected_gap_keys);
      expect(
        sectionSuggestions(built).map((section) => section.key),
        testCase.name,
      ).toEqual(testCase.expected_section_gaps);
      for (const gap of gaps) expect(gap.how.length, testCase.name).toBeGreaterThan(0);
    }
  });
});

describe("gap lists, tiers and rendering", () => {
  it("reports nothing for a complete full document and nothing for a filled thin document", () => {
    const knowledge = store();
    const full = knowledge.capture(content({ title: "无缺口完整档", body: COMPLETE_BODY, verified_scope: "已实测。", record_paths: ["CAPTURE.md"] }));
    expect(full.gaps).toEqual([]);
    expect(full.missing).toBeUndefined();
    expect(readFileSync(join(knowledge.root, full.path as string), "utf8")).not.toContain("未记录");
    const fullRecord = JSON.parse(readFileSync(recordPathFor(join(knowledge.root, full.path as string)), "utf8"));
    expect(fullRecord.tier).toBe("full");
    expect(fullRecord.gaps).toEqual([]);

    // Thin checks only steps/pitfalls/evidence: verified_scope and record_paths
    // are not gaps for a thin document.
    const thin = knowledge.capture(
      content({ title: "无缺口薄档", steps: ["步骤一"], pitfalls: ["坑一"], evidence: "证据日志", verified_scope: undefined, record_paths: [] }),
    );
    expect(thin.gaps).toEqual([]);
    expect(thin.missing).toBeUndefined();
    expect(thin.status_downgraded).toBeUndefined();
    expect(JSON.parse(readFileSync(recordPathFor(join(knowledge.root, thin.path as string)), "utf8")).tier).toBe("thin");
  });

  it("names the same full-document gaps in the document, the receipt and the upload", () => {
    const knowledge = store();
    const result = knowledge.capture(
      content({ title: "缺多节的一篇", body: "## 现象\n\n掉帧。\n\n## 处理\n\n换线。", verified_scope: undefined, record_paths: [] }),
    );
    const expected = ["verified_scope", "record_paths"];
    expect(result.optional_sections).toHaveLength(SECTION_KEYS.length);
    expect(result.gaps.map((gap: { key: string }) => gap.key)).toEqual(expected);
    expect(result.missing).toBeUndefined();
    const labels = result.gaps.map((gap: { label: string }) => gap.label);
    const line = `> 未记录：${labels.join("、")}`;
    const stored = readFileSync(join(knowledge.root, result.path as string), "utf8");
    expect(stored).toContain(line);
    expect(knowledge.documentForUpload(result.path as string).body).toContain(line);
    expect(knowledge.documentForUpload(result.path as string).gaps!.map((gap) => gap.key)).toEqual(expected);
  });

  it("counts both [补：] and [补:] in body_gaps and treats both as downgrade markers", () => {
    const knowledge = store();
    const marked = knowledge.capture(
      content({
        title: "正文两种冒号标记",
        body: `${COMPLETE_BODY}\n\n内核版本 [补：]，另一处 [补:]。`,
        verified_scope: "已实测。",
        record_paths: ["CAPTURE.md"],
      }),
    );
    expect(marked.body_gaps).toBe(2);
    expect(marked.status_downgraded).toEqual({ from: "verified", to: "unverified", reason: "marker" });
    const clean = knowledge.capture(
      content({ title: "正文没有标记", body: COMPLETE_BODY, verified_scope: "已实测。", record_paths: ["CAPTURE.md"] }),
    );
    expect(clean.body_gaps).toBeUndefined();
    expect(clean.status).toBe("verified");
  });
});

describe("fenced code and the server-owned 附件 section", () => {
  it("allows a fenced example of the 附件 section and leaves 附件说明 in the body", () => {
    const knowledge = store();
    const body = [
      "## 附件说明",
      "",
      "这里解释附件怎么写，不是服务端的附件段。",
      "",
      "```md",
      "## 附件",
      "",
      "1. `demo.txt` — 示例",
      "```",
      "",
      "正文结束。",
    ].join("\n");
    const result = knowledge.capture(
      content({
        title: "围栏里的附件示例",
        body,
        verified_scope: "已实测。",
        record_paths: ["CAPTURE.md"],
        attachments: [{ name: "real.txt", content: "真实附件内容\n", purpose: "真附件" }],
      }),
    );
    const document = readFileSync(join(knowledge.root, result.path as string), "utf8");
    // The fenced example survives verbatim in the body.
    expect(document).toContain("1. `demo.txt` — 示例");
    expect(document).toContain("## 附件说明");
    // The server's own 附件 section is the last one and lists only the real attachment.
    expect(document.trimEnd().endsWith("## 附件\n\n1. `real.txt` — 真附件")).toBe(true);
    const read = knowledge.read(result.path as string);
    expect(read.attachments).toEqual([{ name: "real.txt", purpose: "真附件" }]);
    expect(read.orphan_files).toEqual([]);
    expect(String(read.body)).toContain("1. `demo.txt` — 示例");
    const upload = knowledge.documentForUpload(result.path as string);
    expect(upload.attachments.map((entry) => entry.name)).toEqual(["real.txt"]);
    expect(upload.body).toContain("1. `demo.txt` — 示例");
    expect(upload.body).not.toContain("1. `real.txt` — 真附件");
  });

  it("rejects a top-level 附件 heading outside fences", () => {
    const knowledge = store();
    expect(
      (() => {
        try {
          knowledge.capture(content({ title: "顶层附件段", body: "正文。\n\n## 附件\n\n1. `x.txt` — 越权" }));
          return "no-error";
        } catch (error) {
          return (error as { code?: string }).code;
        }
      })(),
    ).toBe("invalid_document");
    expect(knowledge.list()).toHaveLength(0);
  });

  it("treats the last top-level 附件 section with a table as the server section when reading", () => {
    const knowledge = store();
    const path = "docs/case/20260101-two-attachments.md";
    mkdirSync(join(knowledge.root, "docs", "case"), { recursive: true });
    writeFileSync(
      join(knowledge.root, path),
      [
        "---",
        "title: 两个附件段",
        "kind: case",
        "status: draft",
        "date: 2026-01-01",
        "tags: []",
        "---",
        "",
        "## 结论",
        "",
        "先这样。",
        "",
        "## 附件",
        "",
        "1. `first.txt` — 第一段",
        "",
        "## 中间一节",
        "",
        "中间内容。",
        "",
        "## 附件",
        "",
        "1. `last.txt` — 最后一段",
        "",
      ].join("\n"),
    );
    const read = knowledge.read(path);
    expect(read.attachments).toEqual([{ name: "last.txt", purpose: "最后一段" }]);
    // The last section is the server-owned one; the earlier example stays in the body.
    expect(String(read.body)).toContain("1. `first.txt` — 第一段");
  });

  it("recognises tilde fences and unclosed fences in gap detection", () => {
    const knowledge = store();
    const tilde = knowledge.capture(
      content({
        title: "波浪围栏假标题",
        body: "~~~md\n## 决策与判定顺序\n\n先看 A。\n\n## 命令与期望输出\n\n命令。\n~~~",
        verified_scope: undefined,
        record_paths: [],
      }),
    );
    expect(tilde.gaps.map((gap: { key: string }) => gap.key)).toEqual(["verified_scope", "record_paths"]);
    expect(tilde.optional_sections).toHaveLength(SECTION_KEYS.length);
    const unclosed = knowledge.capture(
      content({
        title: "未闭合围栏假标题",
        body: "```md\n## 决策与判定顺序\n\n先看 A。",
        verified_scope: undefined,
        record_paths: [],
      }),
    );
    expect(unclosed.gaps.map((gap: { key: string }) => gap.key)).toEqual(["verified_scope", "record_paths"]);
    expect(unclosed.optional_sections).toHaveLength(SECTION_KEYS.length);
  });
});
