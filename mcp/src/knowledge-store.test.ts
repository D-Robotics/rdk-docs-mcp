import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { INDEX_FILE, KnowledgeStore, recordPathFor, scanSecrets, slugify } from "./knowledge-store.js";
import {
  KnowledgeError,
  attachmentSchema,
  captureSchema,
  noteSchema,
  searchSchema,
  type CaptureContent,
  type CaptureInput,
} from "./knowledge-types.js";

const roots: string[] = [];
function store(): KnowledgeStore {
  const root = mkdtempSync(join(tmpdir(), "rdk-knowledge-"));
  roots.push(root);
  return new KnowledgeStore(root);
}
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}
afterEach(() => {
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

function content(overrides: Partial<CaptureContent> = {}): CaptureContent {
  return {
    kind: "method",
    title: "X5 相机掉帧的排查方法",
    status: "verified",
    conclusion: "先分清是采集侧还是推理侧掉帧：采集侧用 v4l2-ctl 直接看帧率，推理侧在 hrt_model_exec 前后各打一次时间戳。",
    environment: ["RDK X5", "系统 3.0.0", "1080p30"],
    steps: ["跑 `v4l2-ctl --stream-mmap` 看采集帧率", "在 `hrt_model_exec` 前后各打一次时间戳"],
    evidence: "原始日志落在 /data/logs/camera.log。",
    pitfalls: ["先插相机再上电会枚举失败"],
    tags: ["x5", "camera"],
    attachments: [],
    record_paths: [],
    remove_attachments: [],
    ...overrides,
  };
}

/** A minimal valid create input (what a caller sends without update). */
function createInput(overrides: Partial<CaptureInput> = {}): CaptureInput {
  return {
    kind: "method",
    title: "X5 相机掉帧的排查方法",
    status: "verified",
    conclusion: "先分清是采集侧还是推理侧掉帧：采集侧用 v4l2-ctl 直接看帧率。",
    environment: ["RDK X5"],
    steps: ["跑 `v4l2-ctl --stream-mmap` 看采集帧率"],
    evidence: "原始日志落在 /data/logs/camera.log。",
    pitfalls: ["先插相机再上电会枚举失败"],
    tags: ["x5"],
    ...overrides,
  };
}

const FULL_BODY = [
  "## 判定顺序",
  "",
  "| 现象 | 先看 | 走哪条 |",
  "|---|---|---|",
  "| 帧率低 | `v4l2-ctl` | 采集侧 |",
  "",
  "### 采集侧",
  "",
  "```sh",
  "v4l2-ctl --stream-mmap",
  "```",
  "",
  "期望输出：30fps。低于 30 就是采集侧。",
].join("\n");

/** Every section the full-document spec names, under its canonical heading. */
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

const SECTION_LABELS = ["决策与判定顺序", "命令与期望输出", "误判反例", "理由与注意", "兜底与局限", "故障速查"];

function codeOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    return error instanceof KnowledgeError ? error.code : `unexpected:${Array.isArray(error) || (error as { name?: string })?.name === "ZodError" ? "zod" : String(error)}`;
  }
  return "no-error";
}

function errorOf(run: () => unknown): KnowledgeError {
  try {
    run();
  } catch (error) {
    if (error instanceof KnowledgeError) return error;
    throw error;
  }
  throw new Error("expected a KnowledgeError");
}

function writeLegacy(
  knowledge: KnowledgeStore,
  options: { path?: string; status?: string; title?: string; source?: string; body?: string } = {},
): string {
  const legacyPath = options.path ?? "docs/case/20260101-legacy-note-a1b2c3.md";
  const directory = join(knowledge.root, legacyPath.replace(/\.md$/, ""));
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "keep.txt"), "legacy attachment\n");
  writeFileSync(
    join(knowledge.root, legacyPath),
    [
      "---",
      `title: ${options.title ?? "旧版自由正文"}`,
      "kind: case",
      `status: ${options.status ?? "unverified"}`,
      "date: 2026-01-01",
      "tags: [legacy]",
      ...(options.source ? [`source: ${options.source}`] : []),
      "---",
      "",
      options.body ?? "这篇是 0.5.x 写下的自由正文，带自己的小标题和独特标记 OLDBODY。",
      "",
      "## 附件",
      "",
      "1. `keep.txt` — 旧附件",
      "",
    ].join("\n"),
  );
  return legacyPath;
}

describe("capture schema: conditional requirements and explicit empty values", () => {
  it("requires the five core fields only when creating, and does not inject defaults", () => {
    const minimal = {
      kind: "method",
      title: "最小可用的一篇",
      status: "draft",
      conclusion: "这条结论在下面的环境里成立。",
      environment: ["RDK X5"],
    };
    const parsed = captureSchema.parse(minimal);
    expect(parsed).toMatchObject(minimal);
    // No .default([]) on optional fields: omitted stays undefined so an update
    // can tell "inherited" from "cleared".
    expect(parsed.steps).toBeUndefined();
    expect(parsed.pitfalls).toBeUndefined();
    expect(parsed.tags).toBeUndefined();
    expect(parsed.record_paths).toBeUndefined();
    expect(parsed.attachments).toBeUndefined();
    expect(parsed.remove_attachments).toBeUndefined();

    for (const key of ["kind", "title", "status", "conclusion", "environment"] as const) {
      const broken: Record<string, unknown> = { ...minimal };
      delete broken[key];
      expect(() => captureSchema.parse(broken)).toThrow();
    }
    expect(() => captureSchema.parse({ ...minimal, environment: [] })).toThrow();
    expect(() => captureSchema.parse({ ...minimal, conclusion: "太短" })).toThrow();
    expect(() => captureSchema.parse({ ...minimal, title: "   " })).toThrow();
    expect(() => captureSchema.parse({ ...minimal, extra: true })).toThrow();
    // A free-form body and the other optional fields still parse.
    expect(captureSchema.parse({ ...minimal, body: "自由正文" }).body).toBe("自由正文");
    expect(captureSchema.parse({ ...minimal, verified_scope: "A 已实测；B 未验证" }).verified_scope).toBe("A 已实测；B 未验证");
  });

  it("lets an update omit everything, and keeps explicit empty strings/arrays as clears", () => {
    expect(captureSchema.parse({ update: "docs/method/a.md" })).toEqual({ update: "docs/method/a.md" });
    expect(captureSchema.parse({ update: "docs/method/a.md", status: "unverified" }).status).toBe("unverified");
    expect(captureSchema.parse({ update: "docs/method/a.md", conclusion: "更新后的结论足够长。" }).conclusion).toBe("更新后的结论足够长。");
    // Required fields, when provided, must still be non-empty.
    expect(() => captureSchema.parse({ update: "docs/method/a.md", title: "" })).toThrow();
    expect(() => captureSchema.parse({ update: "docs/method/a.md", conclusion: "短" })).toThrow();
    expect(() => captureSchema.parse({ update: "docs/method/a.md", environment: [] })).toThrow();
    expect(() => captureSchema.parse({ update: "docs/method/a.md", status: "bogus" })).toThrow();
    // Explicit clears survive parsing (they are not turned into undefined).
    const cleared = captureSchema.parse({
      update: "docs/method/a.md",
      conditions: "",
      evidence: "",
      body: "",
      verified_scope: "",
      source: "",
      tags: [],
      steps: [],
      pitfalls: [],
      record_paths: [],
    });
    expect(cleared).toMatchObject({ conditions: "", evidence: "", body: "", verified_scope: "", source: "", tags: [], steps: [], pitfalls: [], record_paths: [] });
  });

  it("validates attachment names and keeps empty content allowed", () => {
    const ok = [
      "probe.sh",
      "my script (v2).txt",
      "日志 说明.md",
      "a,b.txt",
      "中文附件（最终版）.log",
    ];
    for (const name of ok) {
      expect(() => attachmentSchema.parse({ name, content: "", purpose: "用途" })).not.toThrow();
    }
    const bad = ["../escape.sh", "a/b.txt", "a\\b.txt", "a`b.txt", ".hidden", "..", ".", "a\nb.txt", "a\rb.txt", "a\tb.txt", "a\u0000b", ""];
    for (const name of bad) {
      expect(() => attachmentSchema.parse({ name, content: "x", purpose: "用途" })).toThrow();
    }
    expect(attachmentSchema.parse({ name: "a.txt", content: "", purpose: "用途" }).content).toBe("");
    expect(() => attachmentSchema.parse({ name: "a.txt", content: "x", purpose: "a\nb" })).not.toThrow();
  });

  it("makes search query optional (default empty) and keeps note schema", () => {
    expect(searchSchema.parse({})).toMatchObject({ query: "", limit: 5 });
    expect(searchSchema.parse({ query: "x" }).query).toBe("x");
    expect(() => searchSchema.parse({ limit: 21 })).toThrow();
    expect(noteSchema.parse({ label: "事实", content: "a\nb" }).content).toBe("a\nb");
  });
});

describe("document rendering, front matter and index", () => {
  it("reports the index path with forward slashes on every platform", () => {
    expect(INDEX_FILE).toBe("docs/INDEX.md");
    const knowledge = store();
    knowledge.capture(content());
    expect(knowledge.rebuildIndex().path).toBe("docs/INDEX.md");
  });

  it("writes server-owned front matter, the rendered skeleton, attachments and the index", () => {
    const knowledge = store();
    const result = knowledge.capture(
      content({ attachments: [{ name: "probe.sh", content: "#!/bin/sh\necho probe\n", purpose: "复现脚本" }] }),
    );
    expect(result.path).toMatch(/^docs\/method\/\d{8}-[a-z0-9-]+\.md$/);
    // No process-log line in the receipt any more.
    expect("report" in result).toBe(false);
    expect(result.updated).toBe(false);
    const document = readFileSync(join(knowledge.root, result.path as string), "utf8");
    expect(document.startsWith("---\ntitle: X5 相机掉帧的排查方法\nkind: method\nstatus: verified\n")).toBe(true);
    expect(document).toContain("tags: [x5, camera]");
    const sections = [...document.matchAll(/^## (.+)$/gm)].map((match) => match[1]);
    expect(sections).toEqual(["结论", "环境", "步骤", "证据", "坑", "附件"]);
    expect(document).toContain("- RDK X5\n- 系统 3.0.0\n- 1080p30");
    expect(document).toContain("1. 跑 `v4l2-ctl --stream-mmap` 看采集帧率");
    expect(document).toContain("- 先插相机再上电会枚举失败");
    expect(document.trimEnd().endsWith("## 附件\n\n1. `probe.sh` — 复现脚本")).toBe(true);
    expect(document).not.toContain("未记录");
    const stem = (result.path as string).replace(/^docs\/method\//, "").replace(/\.md$/, "");
    expect(existsSync(join(knowledge.root, "docs", "method", stem, "probe.sh"))).toBe(true);
    const index = readFileSync(join(knowledge.root, "docs", "INDEX.md"), "utf8");
    expect(index).toContain("共 1 篇。");
    expect(index).toContain(`[${result.path}](method/${stem}.md)`);
  });

  it("names the fields it did not get instead of hiding them", () => {
    const knowledge = store();
    const result = knowledge.capture(content({ steps: [], pitfalls: [], evidence: undefined }));
    const document = readFileSync(join(knowledge.root, result.path as string), "utf8");
    expect(document).toContain("> 未记录：步骤、坑、证据");
    expect(document).not.toContain("## 步骤");
    expect(document).not.toContain("## 坑");
    expect(result.missing).toEqual(["steps", "pitfalls", "evidence"]);
    expect(result.gaps.map((gap: { label: string }) => gap.label)).toEqual(["步骤", "坑", "证据"]);
    expect(result.gaps.map((gap: { key: string }) => gap.key)).toEqual(["steps", "pitfalls", "evidence"]);
    expect(result.gaps[0].how).toContain("body");
    expect(result.status_downgraded).toEqual({ from: "verified", to: "unverified", reason: "no_evidence" });
    expect(knowledge.documentForUpload(result.path as string).body).toContain("> 未记录：步骤、坑、证据");
  });

  it("leaves out a section the caller had nothing for, and keeps 附件 last", () => {
    const knowledge = store();
    const result = knowledge.capture(content({ conditions: "相机接 CSI0，供电 5V" }));
    const document = readFileSync(join(knowledge.root, result.path as string), "utf8");
    expect([...document.matchAll(/^## (.+)$/gm)].map((match) => match[1])).toEqual([
      "结论", "环境", "适用条件", "步骤", "证据", "坑", "附件",
    ]);
  });

  it("writes a free-form body verbatim, after the structured core", () => {
    const knowledge = store();
    const result = knowledge.capture(
      content({
        title: "完整档的一篇",
        conditions: "相机接 CSI0，供电 5V",
        verified_scope: "采集侧已实测；推理侧未验证。",
        record_paths: ["CAPTURE.md", "/data/logs/camera.log"],
        body: FULL_BODY,
      }),
    );
    const document = readFileSync(join(knowledge.root, result.path as string), "utf8");
    expect(document).toContain(FULL_BODY);
    expect(document).toContain("| 现象 | 先看 | 走哪条 |");
    expect([...document.matchAll(/^## (.+)$/gm)].map((match) => match[1])).toEqual([
      "结论", "环境", "适用条件", "状态与验证范围", "步骤", "证据", "坑", "判定顺序", "原始记录", "附件",
    ]);
    expect(document.indexOf("## 坑")).toBeLessThan(document.indexOf("## 判定顺序"));
    expect(document.indexOf("## 判定顺序")).toBeLessThan(document.indexOf("## 原始记录"));
    expect(result.gaps).toEqual([]);
    expect(result.optional_sections).toEqual(SECTION_LABELS.slice(1));
    expect(result.missing).toBeUndefined();
    expect(document).not.toContain("> 未记录：");
  });

  it("keeps a document without a body byte-identical to the field-only shape", () => {
    const knowledge = store();
    const result = knowledge.capture(content({ title: "骨架不变的一篇" }));
    expect(readFileSync(join(knowledge.root, result.path as string), "utf8")).toBe(
      [
        "---",
        "title: 骨架不变的一篇",
        "kind: method",
        "status: verified",
        `date: ${result.date}`,
        "tags: [x5, camera]",
        "---",
        "## 结论",
        "",
        "先分清是采集侧还是推理侧掉帧：采集侧用 v4l2-ctl 直接看帧率，推理侧在 hrt_model_exec 前后各打一次时间戳。",
        "",
        "## 环境",
        "",
        "- RDK X5",
        "- 系统 3.0.0",
        "- 1080p30",
        "",
        "## 步骤",
        "",
        "1. 跑 `v4l2-ctl --stream-mmap` 看采集帧率",
        "",
        "2. 在 `hrt_model_exec` 前后各打一次时间戳",
        "",
        "## 证据",
        "",
        "原始日志落在 /data/logs/camera.log。",
        "",
        "## 坑",
        "",
        "- 先插相机再上电会枚举失败",
        "",
        "## 附件",
        "",
        "无",
        "",
      ].join("\n"),
    );
  });

  it("folds one-line fields and keeps front matter parseable despite newlines and injection attempts", () => {
    const knowledge = store();
    const result = knowledge.capture(
      content({
        title: "正常标题\nkind: case\nsource: injected",
        source: "session-1\nkind: case",
        tags: ["ok", "bad\nkind: case"],
      }),
    );
    const raw = readFileSync(join(knowledge.root, result.path as string), "utf8");
    const frontLines = raw.split("---")[1].split("\n").map((line) => line.trim()).filter(Boolean);
    expect(frontLines.filter((line) => line.startsWith("kind: "))).toEqual(["kind: method"]);
    expect(frontLines.filter((line) => line.startsWith("source: "))).toEqual(["source: session-1 kind: case"]);
    expect(frontLines.filter((line) => line.startsWith("title: "))).toEqual(["title: 正常标题 kind: case source: injected"]);
    for (const line of frontLines) expect(line).not.toContain("\n");

    const read = knowledge.read(result.path as string);
    expect(read.front_matter).toMatchObject({
      title: "正常标题 kind: case source: injected",
      kind: "method",
      status: "verified",
      source: "session-1 kind: case",
    });
    expect(knowledge.list()).toHaveLength(1);
    expect(knowledge.list()[0].title).toBe("正常标题 kind: case source: injected");
    expect(knowledge.list()[0].tags).toEqual(["ok", "bad kind: case"]);
    expect(knowledge.search({ query: "正常标题", limit: 5 }).hits).toHaveLength(1);
    expect(readFileSync(join(knowledge.root, INDEX_FILE), "utf8")).toContain("正常标题 kind: case source: injected");
  });

  it("round-trips tags that contain commas, quotes, spaces or brackets", () => {
    const knowledge = store();
    const tags = ["a,b", 'c"d', "e f", "g]h", "简单", "x5", "x5", "  ", " padded "];
    const result = knowledge.capture(content({ title: "标签往返测试", tags }));
    expect(result.tags).toEqual(["a,b", 'c"d', "e f", "g]h", "简单", "x5", "padded"]);
    expect(knowledge.list()[0].tags).toEqual(["a,b", 'c"d', "e f", "g]h", "简单", "x5", "padded"]);
    expect(knowledge.read(result.path as string).front_matter.tags).toBe('["a,b", "c\\"d", "e f", "g]h", 简单, x5, padded]');
    expect(knowledge.documentForUpload(result.path as string).tags).toEqual(["a,b", 'c"d', "e f", "g]h", "简单", "x5", "padded"]);
    // The tag filter can still find a tag containing a comma.
    expect(knowledge.search({ query: "", tag: "a,b", limit: 5 }).hits).toHaveLength(1);
    expect(knowledge.search({ query: "", tag: "X5", limit: 5 }).hits).toHaveLength(1);
  });

  it("folds single-line list items and drops empty ones", () => {
    const knowledge = store();
    const result = knowledge.capture(
      captureSchema.parse({
        ...createInput({ title: "单行列表测试" }),
        environment: ["RDK X5\n系统 3.0.0", "   ", "1080p"],
        record_paths: ["CAPTURE.md\n第二行", "  ", "/data/logs/a.log"],
      }),
    );
    const doc = readFileSync(join(knowledge.root, result.path as string), "utf8");
    expect(doc).toContain("- RDK X5 系统 3.0.0\n- 1080p");
    expect(doc).toContain("- CAPTURE.md 第二行\n- /data/logs/a.log");
    expect(knowledge.list()[0].body).not.toContain("   ");
  });

  it("escapes pipes and newlines in the index table", () => {
    const knowledge = store();
    const result = knowledge.capture(content({ title: "a | b | c" }));
    const index = readFileSync(join(knowledge.root, "docs", "INDEX.md"), "utf8");
    const row = index.split("\n").find((line) => line.includes(result.path as string))!;
    expect(row).toContain("| a \\| b \\| c |");
    expect(row.split(/(?<!\\)\|/).filter((cell) => cell.trim().length > 0)).toHaveLength(5);
    // The document itself keeps the title as given.
    expect(knowledge.read(result.path as string).front_matter.title).toBe("a | b | c");
  });
});

describe("validation, downgrade and tool rules", () => {
  it.each([["LOG.txt", "log.txt"],["résumé.txt","re\u0301sume\u0301.txt"]])(
    "rejects portable attachment collisions before writing either file (%s / %s)", (first, alias) => {
      const knowledge = store();
      const original = { name:first, content:"original", purpose:"control" };
      const changed = { ...original, name:alias, content:"changed" };
      expect(codeOf(() => knowledge.capture(content({attachments:[original,changed]})))).toBe("invalid_input");
      expect(knowledge.list()).toHaveLength(0);
      const path = String(knowledge.capture(content({attachments:[original]})).path);
      for (const patch of [{ attachments:[changed] }, { remove_attachments:[alias] },
        { attachments:[changed], remove_attachments:[first] }]) {
        expect(codeOf(() => knowledge.capture({ update:path, ...patch }))).toBe("invalid_input");
        expect(knowledge.documentForUpload(path).attachments).toEqual([original]);
      }
    },
  );

  it("rejects control and line-separator characters in attachment names", () => {
    const knowledge = store();
    for (const bad of ["a\u0085b.txt", "a\u2028b.txt", "a\u2029b.txt"]) {
      expect(codeOf(() => knowledge.capture(content({ attachments: [{ name: bad, content: "x", purpose: "边界" }] })))).toBe("invalid_input");
    }
    expect(codeOf(() => knowledge.capture(content({ attachments: [{ name: "camera log (1).txt", content: "x", purpose: "空格与括号" }] })))).toBe("no-error");
  });

  it("rejects content the server cannot own", () => {
    const knowledge = store();
    expect(codeOf(() => knowledge.capture(content({ title: "A", conclusion: "---\ntitle: x\n---\n正文在这里写清楚" })))).toBe("invalid_document");
    expect(codeOf(() => knowledge.capture(content({ title: "B", evidence: "结论先说：这样跑。\n\n## 附件\n\n无" })))).toBe("invalid_document");
    expect(codeOf(() => knowledge.capture(content({ title: "C", body: "---\ntitle: x\n---\n正文在这里写清楚" })))).toBe("invalid_document");
    expect(codeOf(() => knowledge.capture(content({ title: "D", body: "正文先说结论。\n\n## 附件\n\n无" })))).toBe("invalid_document");
    // A fenced example of the server section, `## 附件说明`, or a non-heading
    // `##附件` (no space after the hashes) is not the server section.
    expect(codeOf(() => knowledge.capture(content({ title: "D2", body: "## 附件说明\n\n正文。\n\n```md\n## 附件\n\n无\n```" })))).toBe("no-error");
    expect(codeOf(() => knowledge.capture(content({ title: "D3", body: "##附件\n\n正文。" })))).toBe("no-error");
    // kind=tool needs runnable source: a non-empty attachment or a fenced block in body/steps.
    expect(codeOf(() => knowledge.capture(content({ title: "E", kind: "tool", steps: [], pitfalls: [], evidence: undefined })))).toBe("invalid_document");
    // An empty-content attachment is not source.
    expect(
      codeOf(() =>
        knowledge.capture(content({ title: "E2", kind: "tool", steps: [], pitfalls: [], evidence: undefined, attachments: [{ name: "empty.sh", content: "", purpose: "占位" }] })),
      ),
    ).toBe("invalid_document");
    expect(codeOf(() => knowledge.capture(content({ title: "F", kind: "tool", steps: ["```sh\ntool --run\n```"], attachments: [] })))).toBe("no-error");
    expect(codeOf(() => knowledge.capture(content({ title: "G", kind: "tool", steps: [], pitfalls: [], evidence: undefined, body: "```sh\ntool --run\n```" })))).toBe("no-error");
    expect(codeOf(() => knowledge.capture(content({ title: "H", kind: "tool", steps: [], pitfalls: [], evidence: undefined, body: "~~~sh\ntool --run\n~~~" })))).toBe("no-error");
  });

  it("downgrades a verified document instead of refusing it", () => {
    const knowledge = store();
    const thin = knowledge.capture(content({ title: "没有证据的一篇", steps: [], pitfalls: [], evidence: undefined }));
    expect(thin.status).toBe("unverified");
    expect(thin.status_downgraded).toEqual({ from: "verified", to: "unverified", reason: "no_evidence" });
    expect(readFileSync(join(knowledge.root, thin.path as string), "utf8")).toContain("status: unverified");
    expect(readFileSync(join(knowledge.root, INDEX_FILE), "utf8")).toContain("| unverified |");

    // An empty-content attachment is not evidence either.
    const emptyAttachment = knowledge.capture(
      content({ title: "空附件的一篇", steps: [], pitfalls: [], evidence: undefined, attachments: [{ name: "empty.txt", content: "", purpose: "空占位" }] }),
    );
    expect(emptyAttachment.status_downgraded).toEqual({ from: "verified", to: "unverified", reason: "no_evidence" });

    const marked = knowledge.capture(content({ title: "带标记的一篇", conclusion: "结论：先测 [待验证] 的那条路径，条件是 X5 3.0.0。" }));
    expect(marked.status).toBe("unverified");
    expect(marked.status_downgraded).toEqual({ from: "verified", to: "unverified", reason: "marker" });

    const halfColon = knowledge.capture(content({ title: "半角冒号标记", conclusion: "结论：内核版本 [补:] 还要继续确认。" }));
    expect(halfColon.status_downgraded).toEqual({ from: "verified", to: "unverified", reason: "marker" });

    const missing = knowledge.capture(content({ title: "缺环境值的一篇", environment: ["RDK X5", "[补：] 内核版本"] }));
    expect(missing.status_downgraded).toEqual({ from: "verified", to: "unverified", reason: "marker" });

    // A marker in title/source/tags is a field too.
    expect(knowledge.capture(content({ title: "标题带标记 [待验证]", evidence: "日志。" })).status_downgraded).toEqual({
      from: "verified",
      to: "unverified",
      reason: "marker",
    });
    expect(knowledge.capture(content({ title: "来源带标记", source: "session [补:]", evidence: "日志。" })).status_downgraded).toEqual({
      from: "verified",
      to: "unverified",
      reason: "marker",
    });
    expect(knowledge.capture(content({ title: "标签带标记", tags: ["[待验证]"], evidence: "日志。" })).status_downgraded).toEqual({
      from: "verified",
      to: "unverified",
      reason: "marker",
    });

    // Declaring an unverified path is what verified_scope is for: it is not a
    // marker and never downgrades.
    const scoped = knowledge.capture(content({ title: "声明范围的一篇", verified_scope: "A 路径已实测；B 路径未验证，仅按文档推断。" }));
    expect(scoped.status).toBe("verified");
    expect(scoped.status_downgraded).toBeUndefined();

    // A fenced block in the body counts as something to check against; steps alone do not.
    const coded = knowledge.capture(content({ title: "正文带命令的一篇", steps: [], pitfalls: [], evidence: undefined, body: FULL_BODY }));
    expect(coded.status).toBe("verified");
    expect(coded.status_downgraded).toBeUndefined();
    const tilde = knowledge.capture(
      content({ title: "波浪围栏的一篇", steps: [], pitfalls: [], evidence: undefined, body: "~~~sh\nprobe --run\n~~~" }),
    );
    expect(tilde.status).toBe("verified");
    const stepsOnly = knowledge.capture(
      content({ title: "只有步骤围栏的一篇", steps: ["```sh\nprobe --run\n```"], pitfalls: [], evidence: undefined }),
    );
    expect(stepsOnly.status_downgraded).toEqual({ from: "verified", to: "unverified", reason: "no_evidence" });

    // A non-empty attachment is evidence.
    const attached = knowledge.capture(
      content({ title: "有附件的一篇", steps: [], pitfalls: [], evidence: undefined, attachments: [{ name: "log.txt", content: "log line\n", purpose: "日志" }] }),
    );
    expect(attached.status).toBe("verified");
  });
});

describe("credential scanning", () => {
  it("recognises Bearer tokens, key/value assignments (pure letters or digits) and keeps placeholders clean", () => {
    const hits = (text: string) => scanSecrets(text).map((finding) => finding.type);
    expect(hits("password: \"abcdef123456\"")).toContain("credential_assignment");
    expect(hits("password: \"CorrectHorseBattery\"")).toContain("credential_assignment");
    expect(hits("api_key: \"abcdefghijklmnopqrst\"")).toContain("credential_assignment");
    expect(hits("password: \"123456789012\"")).toContain("credential_assignment");
    expect(hits("api_key: Ab3dEf5gHi7jKl9M2")).toContain("credential_assignment");
    expect(hits('{"api_key": "Ab3dEf5gHi7jKl9M2"}')).toContain("credential_assignment");
    expect(hits('"password": "CorrectHorseBattery"')).toContain("credential_assignment");
    expect(hits("token：abcdef1234567890")).toContain("credential_assignment");
    expect(hits("API_KEY=Ab3dEf5gHi7jKl9M2")).toContain("credential_assignment");
    expect(hits("SECRET_KEY=9f8e7d6c5b4a3210")).toContain("credential_assignment");
    expect(hits("CLIENT_SECRET: \"abcdefghijkl\"")).toContain("credential_assignment");
    expect(hits("X-Api-Key: abcdef1234567890")).toContain("credential_assignment");
    expect(hits("bearer: abcdef1234567890")).toContain("credential_assignment");
    expect(hits("private_key: abcdef1234567890")).toContain("credential_assignment");
    expect(hits("Authorization: Bearer abcdef1234567890")).toContain("bearer_token");
    expect(hits("Authorization: Bearer sk_live_abcdef1234567890")).toContain("bearer_token");
    expect(hits('curl -H "Authorization: Bearer abcdef1234567890" https://api.example.com/v1')).toContain("bearer_token");
    expect(hits("Bearer abcdefghijkl")).toContain("bearer_token");
    expect(hits("api_key = AKIAIOSFODNN7EXAMPLE")).toContain("aws_access_key");
    expect(hits("ghp_abcdefghijklmnopqrstuvwxyz0123")).toContain("github_token");
    expect(hits("-----BEGIN RSA PRIVATE KEY-----")).toContain("private_key");

    // No false positives for placeholders, prose, paths and URLs.
    expect(hits("password: changeme1234")).toEqual([]);
    expect(hits("token 过期后需要重新登录")).toEqual([]);
    expect(hits("token: <your-token>")).toEqual([]);
    expect(hits("your_api_key_here")).toEqual([]);
    expect(hits("xxxxxxxxxxxx")).toEqual([]);
    expect(hits("token: /data/logs/camera.log")).toEqual([]);
    expect(hits("secret: https://example.com/path")).toEqual([]);
    expect(hits("password: example-password")).toEqual([]);
    expect(hits("tokenizer: SentencePiece")).toEqual([]);
    expect(hits("password = \"correct horse battery staple\"")).toContain("credential_assignment");
    expect(hits("Authorization: Basic dXNlcjpwYXNz")).toContain("basic_auth");
    // Long keyword-only lines stay linear (the scanner runs while the root lock is held).
    const started = performance.now();
    expect(hits("token".repeat(40_000))).toEqual([]);
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it("blocks embedded camera credentials, auth cookies and literal password flags before writing", () => {
    const knowledge = store();
    for (const text of ["rtsp://camera:pw@192.168.2.3/stream", "https://viewer:a%40b@cam.example.org/",
      "curl -H 'Cookie: session_id=testabc' /", "Set-Cookie: sid=xyz; HttpOnly",
      "tool --password 'pass with space'", "tool --password=abc123", "tool --token short"]) {
      expect(codeOf(() => knowledge.capture(createInput({ attachments:[{name:"trace.txt",purpose:"测试",content:text}] }))),text)
        .toBe("secret_detected");
    }
    for (const safe of ["rtsp://camera.example.org/live","rtsp://<user>:<password>@camera/live",
      "tool --password <password>", "tool --password-stdin", "tool --token $TOKEN", "设置 Cookie 属性"]) {
      expect(scanSecrets(safe),safe).toEqual([]);
    }
  });

  it("enforces the receiver limit on retained and new attachments together before mutating files", () => {
    const knowledge = store();
    const files = Array.from({length:21}, (_, i) => ({name:i+".txt",content:"a",purpose:"观测"}));
    const { path } = knowledge.capture(createInput({ attachments:files.slice(0,20) }));
    const update = {update:String(path),attachments:[files[20]]};
    const before = knowledge.documentForUpload(String(path));
    expect(codeOf(() => knowledge.capture(update))).toBe("invalid_input");
    expect(knowledge.documentForUpload(String(path))).toEqual(before);
    knowledge.capture({...update,remove_attachments:["0.txt"]});
    expect(knowledge.documentForUpload(String(path)).attachments).toHaveLength(20);
  });

  it("refuses a credential in every local string field, attachment part, and note field", () => {
    const knowledge = store();
    const bearer = "Authorization: Bearer abcdef1234567890";
    const ghp = "ghp_abcdefghijklmnopqrstuvwxyz0123";
    const assign = "api_key: Ab3dEf5gHi7jKl9M2";
    const variants: Array<[string, CaptureInput]> = [
      ["title", createInput({ title: `凭证标题 ${ghp}` })],
      ["source", createInput({ source: assign })],
      ["tags", createInput({ tags: [ghp] })],
      ["environment", createInput({ environment: [`token: abcdef1234567890`] })],
      ["conditions", createInput({ conditions: bearer })],
      ["steps", createInput({ steps: ["password: CorrectHorseBattery"] })],
      ["evidence", createInput({ evidence: "secret: Ab3dEf5gHi7jKl9M2" })],
      ["pitfalls", createInput({ pitfalls: [assign] })],
      ["body", createInput({ body: `## 部署\n\ncurl -H "${bearer}" https://api.example.com/v1` })],
      ["verified_scope", createInput({ verified_scope: "Bearer abcdef1234567890" })],
      ["record_paths", createInput({ record_paths: [assign] })],
      ["attachment name", createInput({ attachments: [{ name: `${ghp}.txt`, content: "x", purpose: "脚本" }] })],
      ["attachment purpose", createInput({ attachments: [{ name: "a.txt", content: "x", purpose: `token: abcdef1234567890` }] })],
      ["attachment content", createInput({ attachments: [{ name: "a.txt", content: bearer, purpose: "脚本" }] })],
    ];
    variants.forEach(([, input], index) => {
      const unique = { ...input, title: `${input.title ?? "凭证"} ${index}` };
      expect(codeOf(() => knowledge.capture(unique)), JSON.stringify({ field: variants[index][0] })).toBe("secret_detected");
    });
    expect(knowledge.list()).toHaveLength(0);

    expect(codeOf(() => knowledge.note({ label: "事实", content: "password: CorrectHorseBattery" }))).toBe("secret_detected");
    expect(codeOf(() => knowledge.note({ label: "事实", content: "正常内容", topic: assign }))).toBe("secret_detected");
    expect(codeOf(() => knowledge.note({ label: "事实", content: "正常内容", topic: "camera", session: ghp }))).toBe("secret_detected");
    expect(existsSync(join(knowledge.root, "CAPTURE.md"))).toBe(false);
  });

  it("never echoes the credential value in the error", () => {
    const knowledge = store();
    const secret = "Ab3dEf5gHi7jKl9M2";
    const error = errorOf(() => knowledge.capture(createInput({ evidence: `api_key: ${secret}` })));
    expect(error.code).toBe("secret_detected");
    expect(error.message).not.toContain(secret);
    expect(JSON.stringify(error.details)).not.toContain(secret);
    expect(error.message).toContain("credential");
  });
});

describe("path and symlink safety", () => {
  it("keeps every write inside the root", () => {
    const knowledge = store();
    expect(codeOf(() => knowledge.capture(content({ attachments: [{ name: "../escape.sh", content: "x", purpose: "越界" }] })))).toBe("invalid_input");
    expect(codeOf(() => knowledge.read("../../etc/passwd"))).toBe("invalid_input");
    expect(codeOf(() => knowledge.remove("docs/../INDEX.md"))).toBe("invalid_input");
    expect(codeOf(() => knowledge.read("/etc/passwd"))).toBe("invalid_input");
    expect(codeOf(() => knowledge.read("C:\\Users\\a.md"))).toBe("invalid_input");
    expect(codeOf(() => knowledge.capture(content({ update: "docs/case/missing.md" })))).toBe("not_found");
  });

  it("only treats the five kind directories as documents", () => {
    const knowledge = store();
    mkdirSync(join(knowledge.root, "docs", "notes"), { recursive: true });
    writeFileSync(
      join(knowledge.root, "docs", "notes", "user-file.md"),
      ["---", "title: 用户文件", "kind: notes", "status: draft", "date: 2026-01-01", "tags: []", "---", "", "用户内容。", ""].join("\n"),
    );
    mkdirSync(join(knowledge.root, "docs", "notes", "user-file"), { recursive: true });
    writeFileSync(join(knowledge.root, "docs", "notes", "user-file", "keep.txt"), "keep\n");
    expect(codeOf(() => knowledge.read("docs/notes/user-file.md"))).toBe("invalid_input");
    expect(codeOf(() => knowledge.remove("docs/notes/user-file.md"))).toBe("invalid_input");
    expect(codeOf(() => knowledge.documentForUpload("docs/notes/user-file.md"))).toBe("invalid_input");
    // The user's file and its same-named directory are untouched.
    expect(existsSync(join(knowledge.root, "docs", "notes", "user-file.md"))).toBe(true);
    expect(existsSync(join(knowledge.root, "docs", "notes", "user-file", "keep.txt"))).toBe(true);
    // INDEX.md is not a document path for read/remove/upload.
    expect(codeOf(() => knowledge.read("docs/INDEX.md"))).toBe("invalid_input");
    expect(codeOf(() => knowledge.documentForUpload("docs/INDEX.md"))).toBe("invalid_input");
    expect(codeOf(() => knowledge.remove("docs/INDEX.md"))).toBe("invalid_input");
    // Notes stay readable via get_knowledge and are never removable.
    knowledge.note({ label: "事实", content: "一条笔记" });
    expect(knowledge.read("CAPTURE.md").kind).toBe("notes");
    expect(codeOf(() => knowledge.remove("CAPTURE.md"))).toBe("invalid_input");
  });

  it("refuses a kind directory that is a symlink to outside the root", () => {
    const knowledge = store();
    const outside = tempDir("rdk-knowledge-outside-");
    mkdirSync(join(knowledge.root, "docs"), { recursive: true });
    symlinkSync(outside, join(knowledge.root, "docs", "knowledge"));
    expect(codeOf(() => knowledge.capture(content({ kind: "knowledge", title: "软链逃逸" })))).toBe("invalid_input");
    expect(codeOf(() => knowledge.capture(content({ kind: "knowledge", title: "软链逃逸", update: "docs/knowledge/a.md" })))).toBe("invalid_input");
    expect(existsSync(join(outside, "docs"))).toBe(false);
    expect(existsSync(join(outside))).toBe(true);
    // Nothing was written outside and nothing is listed.
    expect(knowledge.list()).toHaveLength(0);
  });

  it("refuses to read, remove or upload a document symlinked outside the root", () => {
    const knowledge = store();
    const outside = tempDir("rdk-knowledge-outside-");
    writeFileSync(
      join(outside, "secret.md"),
      ["---", "title: 外部秘密", "kind: method", "status: verified", "date: 2026-01-01", "tags: []", "---", "", "OUTSIDE SECRET 内容。", ""].join("\n"),
    );
    mkdirSync(join(knowledge.root, "docs", "method"), { recursive: true });
    symlinkSync(join(outside, "secret.md"), join(knowledge.root, "docs", "method", "link.md"));
    expect(codeOf(() => knowledge.read("docs/method/link.md"))).toBe("invalid_input");
    expect(codeOf(() => knowledge.remove("docs/method/link.md"))).toBe("invalid_input");
    expect(codeOf(() => knowledge.documentForUpload("docs/method/link.md"))).toBe("invalid_input");
    // The outside file is untouched and search never indexes it.
    expect(readFileSync(join(outside, "secret.md"), "utf8")).toContain("OUTSIDE SECRET");
    expect(existsSync(join(knowledge.root, "docs", "method", "link.md"))).toBe(true);
    expect(knowledge.search({ query: "OUTSIDE", limit: 5 }).hits).toHaveLength(0);
    expect(knowledge.list()).toHaveLength(0);
  });

  it("refuses an attachment directory or attachment file symlinked outside the root", () => {
    const knowledge = store();
    const doc = knowledge.capture(content({ title: "附件软链测试", attachments: [{ name: "probe.sh", content: "echo probe\n", purpose: "脚本" }] }));
    const attachmentDirectory = join(knowledge.root, (doc.path as string).replace(/\.md$/, ""));
    const outside = tempDir("rdk-knowledge-outside-");
    writeFileSync(join(outside, "leak.txt"), "leak\n");
    // Replace the attachment directory with a symlink to outside.
    rmSync(attachmentDirectory, { recursive: true, force: true });
    symlinkSync(outside, attachmentDirectory);
    expect(codeOf(() => knowledge.read(doc.path as string))).toBe("invalid_input");
    expect(codeOf(() => knowledge.documentForUpload(doc.path as string))).toBe("invalid_input");
    expect(codeOf(() => knowledge.capture(captureSchema.parse({ update: doc.path as string, conclusion: "更新后的结论内容足够长。" })))).toBe("invalid_input");
    expect(codeOf(() => knowledge.remove(doc.path as string))).toBe("invalid_input");
    expect(existsSync(join(outside, "leak.txt"))).toBe(true);
    expect(existsSync(join(outside, "probe.sh"))).toBe(false);
    expect(existsSync(join(outside, ".capture.json"))).toBe(false);
    // The document itself is still there: a failed update/remove changed nothing.
    expect(existsSync(join(knowledge.root, doc.path as string))).toBe(true);
  });

  it("refuses to upload an attachment file that is a symlink to outside", () => {
    const knowledge = store();
    const outside = tempDir("rdk-knowledge-outside-");
    writeFileSync(join(outside, "secret.log"), "OUTSIDE ATTACHMENT\n");
    const doc = knowledge.capture(content({ title: "附件文件软链", attachments: [{ name: "log.txt", content: "legit log\n", purpose: "日志" }] }));
    const file = join(knowledge.root, (doc.path as string).replace(/\.md$/, ""), "log.txt");
    rmSync(file);
    symlinkSync(join(outside, "secret.log"), file);
    expect(codeOf(() => knowledge.documentForUpload(doc.path as string))).toBe("invalid_input");
    // read never reads attachment contents; it still reports the table.
    expect(knowledge.read(doc.path as string).attachments).toEqual([{ name: "log.txt", purpose: "日志" }]);
  });

  it("refuses to write notes through a CAPTURE.md symlink to outside", () => {
    const knowledge = store();
    const outside = tempDir("rdk-knowledge-outside-");
    writeFileSync(join(outside, "target.md"), "outside notes\n");
    symlinkSync(join(outside, "target.md"), join(knowledge.root, "CAPTURE.md"));
    expect(codeOf(() => knowledge.note({ label: "事实", content: "一条笔记" }))).toBe("invalid_input");
    expect(codeOf(() => knowledge.read("CAPTURE.md"))).toBe("invalid_input");
    expect(readFileSync(join(outside, "target.md"), "utf8")).toBe("outside notes\n");
  });
});

describe("update semantics", () => {
  it("inherits every omitted field when the caller sends only what changes", () => {
    const knowledge = store();
    const first = knowledge.capture(
      content({
        title: "只改状态的更新",
        conditions: "相机接 CSI0",
        evidence: "原始日志落在 /data/logs/camera.log。",
        body: FULL_BODY,
        verified_scope: "采集侧已实测。",
        record_paths: ["CAPTURE.md"],
        source: "session-1",
        date: "2026-01-02",
      }),
    );
    const updated = knowledge.capture(captureSchema.parse({ update: first.path, status: "unverified" }));
    expect(updated.updated).toBe(true);
    expect(updated.status).toBe("unverified");
    expect(updated.title).toBe("只改状态的更新");
    expect(updated.date).toBe("2026-01-02");
    expect(updated.inherited).toEqual(
      expect.arrayContaining(["kind", "title", "conclusion", "environment", "conditions", "steps", "evidence", "pitfalls", "body", "verified_scope", "record_paths", "tags", "date", "source"]),
    );
    const doc = readFileSync(join(knowledge.root, first.path as string), "utf8");
    expect(doc).toContain("status: unverified");
    expect(doc).toContain("date: 2026-01-02");
    expect(doc).toContain("source: session-1");
    expect(doc).toContain("## 适用条件\n\n相机接 CSI0");
    expect(doc).toContain("## 状态与验证范围\n\n采集侧已实测。");
    expect(doc).toContain("- CAPTURE.md");
    expect(doc).toContain("| 现象 | 先看 | 走哪条 |");
    expect(doc).toContain("- RDK X5");
    expect(updated.attachments_kept).toBeUndefined();
    const record = JSON.parse(readFileSync(recordPathFor(join(knowledge.root, first.path as string)), "utf8"));
    expect(record.status).toBe("unverified");
    expect(record.captured_at).not.toBe(first.captured_at ?? "");
  });

  it("clears an optional field with an explicit empty string or empty list", () => {
    const knowledge = store();
    const first = knowledge.capture(
      content({
        title: "显式清空",
        conditions: "相机接 CSI0",
        steps: ["旧步骤"],
        pitfalls: ["旧坑"],
        evidence: "旧证据。",
        body: FULL_BODY,
        verified_scope: "旧范围。",
        record_paths: ["CAPTURE.md"],
        tags: ["旧标签"],
        source: "旧来源",
      }),
    );
    const cleared = knowledge.capture(
      captureSchema.parse({
        update: first.path,
        conditions: "",
        steps: [],
        pitfalls: [],
        evidence: "",
        body: "",
        verified_scope: "",
        record_paths: [],
        tags: [],
        source: "",
      }),
    );
    const doc = readFileSync(join(knowledge.root, first.path as string), "utf8");
    expect(doc).not.toContain("旧步骤");
    expect(doc).not.toContain("旧坑");
    expect(doc).not.toContain("旧证据");
    expect(doc).not.toContain("旧范围");
    expect(doc).not.toContain("旧标签");
    expect(doc).not.toContain("source: 旧来源");
    expect(doc).not.toContain("## 适用条件");
    expect(doc).not.toContain("## 步骤");
    expect(doc).not.toContain("## 证据");
    expect(doc).not.toContain("## 状态与验证范围");
    expect(doc).not.toContain("## 原始记录");
    expect(cleared.tags).toEqual([]);
    expect(cleared.record_paths ?? []).toEqual([]);
    // Cleared fields are not reported as inherited; the untouched ones are.
    for (const field of ["conditions", "steps", "pitfalls", "evidence", "body", "verified_scope", "record_paths", "tags", "source"]) {
      expect(cleared.inherited).not.toContain(field);
    }
    expect(cleared.inherited).toEqual(expect.arrayContaining(["kind", "title", "status", "conclusion", "environment", "date"]));
    const record = JSON.parse(readFileSync(recordPathFor(join(knowledge.root, first.path as string)), "utf8"));
    expect(record.conditions).toBeUndefined();
    expect(record.evidence).toBeUndefined();
    expect(record.verified_scope).toBeUndefined();
    expect(record.body).toBe("");
    expect(record.steps).toEqual([]);
    expect(record.pitfalls).toEqual([]);
    expect(record.record_paths).toEqual([]);
    expect(record.tags).toEqual([]);
    expect(record.source).toBeUndefined();
    // Thin again, and with no evidence/attachment/body fence the verified status downgrades.
    expect(record.tier).toBe("thin");
    expect(cleared.status).toBe("unverified");
    expect(cleared.status_downgraded).toEqual({ from: "verified", to: "unverified", reason: "no_evidence" });
  });

  it("refuses explicitly empty required fields and missing required fields", () => {
    const knowledge = store();
    const first = knowledge.capture(content({ title: "必填字段更新" }));
    expect(codeOf(() => knowledge.capture({ update: first.path as string, title: "" } as CaptureInput))).toBe("invalid_input");
    expect(codeOf(() => knowledge.capture({ update: first.path as string, conclusion: "" } as CaptureInput))).toBe("invalid_input");
    expect(codeOf(() => knowledge.capture({ update: first.path as string, environment: [] } as CaptureInput))).toBe("invalid_input");
    expect(codeOf(() => knowledge.capture({ update: first.path as string, status: "bogus" as never } as CaptureInput))).toBe("invalid_input");
    expect(codeOf(() => knowledge.capture({} as CaptureInput))).toBe("invalid_input");
    expect(codeOf(() => knowledge.capture({ kind: "method", title: "缺环境", status: "draft", conclusion: "结论够长的一句话。" } as CaptureInput))).toBe("invalid_input");
    // The failed updates left the document untouched.
    const doc = readFileSync(join(knowledge.root, first.path as string), "utf8");
    expect(doc).toContain("title: 必填字段更新");
    expect(doc).toContain("status: verified");
  });

  it("inherits source, date, kind, title and status unless they are provided", () => {
    const knowledge = store();
    const first = knowledge.capture(content({ title: "继承五个字段", source: "session old", date: "2026-01-02", kind: "case", status: "unverified" }));
    // Only the conclusion is sent: kind/title/status/date/source all come back from the record.
    const second = knowledge.capture(captureSchema.parse({ update: first.path, conclusion: "更新后的结论足够长，来源日期类型标题都沿用。" }));
    expect(second).toMatchObject({ kind: "case", title: "继承五个字段", date: "2026-01-02", status: "unverified" });
    expect(second.inherited).toEqual(expect.arrayContaining(["kind", "title", "status", "date", "source"]));
    expect(second.inherited).not.toContain("conclusion");
    const doc = readFileSync(join(knowledge.root, first.path as string), "utf8");
    expect(doc).toContain("title: 继承五个字段");
    expect(doc).toContain("kind: case");
    expect(doc).toContain("date: 2026-01-02");
    expect(doc).toContain("source: session old");
    expect(doc).not.toContain(`date: ${new Date().toISOString().slice(0, 10)}`);
    // Path stays even when the title changes; an explicit matching kind is not "inherited".
    const renamed = knowledge.capture(captureSchema.parse({ update: first.path, title: "改过标题的一篇", kind: "case", date: "2026-02-03", source: "new source" }));
    expect(renamed.path).toBe(first.path);
    expect(renamed.title).toBe("改过标题的一篇");
    expect(renamed.date).toBe("2026-02-03");
    expect(renamed.inherited).not.toContain("title");
    expect(renamed.inherited).not.toContain("date");
    expect(renamed.inherited).not.toContain("source");
    expect(renamed.inherited).not.toContain("kind");
    const renamedDoc = readFileSync(join(knowledge.root, first.path as string), "utf8");
    expect(renamedDoc).toContain("title: 改过标题的一篇");
    expect(knowledge.list()).toHaveLength(1);
    expect(knowledge.list()[0].title).toBe("改过标题的一篇");
    // A kind that does not match the path is refused.
    expect(codeOf(() => knowledge.capture(captureSchema.parse({ update: first.path, kind: "method" })))).toBe("invalid_input");
  });

  it("refuses a title collision caused by an update and points at the existing document", () => {
    const knowledge = store();
    const first = knowledge.capture(content({ title: "甲文档", kind: "method" }));
    const second = knowledge.capture(content({ title: "乙文档", kind: "case" }));
    const error = errorOf(() => knowledge.capture(captureSchema.parse({ update: first.path, title: "乙文档" })));
    expect(error.code).toBe("duplicate");
    expect(error.details?.existing).toMatchObject({ path: second.path, kind: "case", title: "乙文档" });
    expect(String(error.details?.how_to_extend)).toContain("case");
    expect(String(error.details?.how_to_extend)).toContain("update=");
    expect(readFileSync(join(knowledge.root, first.path as string), "utf8")).toContain("title: 甲文档");
  });

  it("reports how to extend an existing document when creating a duplicate", () => {
    const knowledge = store();
    const first = knowledge.capture(content({ title: "同题的一篇", kind: "case" }));
    const error = errorOf(() => knowledge.capture(content({ title: "同题的一篇", conclusion: "第二次的结论足够长。" })));
    expect(error.code).toBe("duplicate");
    const existing = error.details?.existing as Record<string, unknown>;
    expect(existing).toMatchObject({ path: first.path, title: "同题的一篇", status: "verified" });
    expect(String(error.details?.how_to_extend)).toContain("case");
    expect(String(error.details?.how_to_extend)).toContain("update=");
    expect(String(error.details?.how_to_extend)).toContain("其余字段会沿用");
    expect(knowledge.list()).toHaveLength(1);
  });

  it("never overwrites a pre-existing file at the target path", () => {
    const knowledge = store();
    const title = "目标覆盖测试标题";
    const date = "2026-12-12";
    const target = `docs/method/${date.replace(/-/g, "")}-${slugify(title)}.md`;
    mkdirSync(join(knowledge.root, "docs", "method"), { recursive: true });
    writeFileSync(
      join(knowledge.root, target),
      ["---", "title: 完全不同的标题", "kind: method", "status: draft", "date: 2026-12-12", "tags: []", "---", "", "原始内容不要覆盖。", ""].join("\n"),
    );
    const error = errorOf(() => knowledge.capture(content({ title, date })));
    expect(["invalid_input", "duplicate"]).toContain(error.code);
    expect((error.details?.existing as Record<string, unknown> | undefined)?.title).toBe("完全不同的标题");
    const unchanged = readFileSync(join(knowledge.root, target), "utf8");
    expect(unchanged).toContain("原始内容不要覆盖");
    expect(unchanged).toContain("title: 完全不同的标题");
    expect(existsSync(recordPathFor(join(knowledge.root, target)))).toBe(false);
  });

  it("returns duplicate, not a conflict, when the pre-existing target has the same title", () => {
    const knowledge = store();
    const title = "目标同题测试";
    const date = "2026-12-12";
    const target = `docs/method/${date.replace(/-/g, "")}-${slugify(title)}.md`;
    mkdirSync(join(knowledge.root, "docs", "method"), { recursive: true });
    // Wrong declared kind in the directory: list() skips it, so only the
    // target-path read can see it.
    writeFileSync(
      join(knowledge.root, target),
      ["---", `title: ${title}`, "kind: case", "status: draft", "date: 2026-12-12", "tags: []", "---", "", "同题旧内容。", ""].join("\n"),
    );
    const error = errorOf(() => knowledge.capture(content({ title, date })));
    expect(error.code).toBe("duplicate");
    expect((error.details?.existing as Record<string, unknown> | undefined)?.path).toBe(target);
    expect(readFileSync(join(knowledge.root, target), "utf8")).toContain("同题旧内容");
  });

  it("hints at the neighbouring document when a new title only looks distinct", () => {
    const knowledge = store();
    knowledge.capture(content({ title: "RDK S600 板卡状态" }));
    const second = knowledge.capture(content({ title: "RDK S600 板卡状态的数据源与字段语义", conclusion: "另一个角度。" }));
    expect(second.near_duplicate).toMatchObject({ path: expect.stringContaining("docs/method/") });
    expect("report" in second).toBe(false);
  });
});

describe("legacy documents without a .capture.json", () => {
  it("reads, searches and uploads a markdown-only document without inventing fields", () => {
    const knowledge = store();
    const legacyPath = writeLegacy(knowledge, {});
    knowledge.rebuildIndex();
    const documents = knowledge.list();
    expect(documents).toHaveLength(1);
    expect(documents[0]).toMatchObject({ title: "旧版自由正文", status: "unverified", kind: "case" });
    expect(knowledge.search({ query: "自由正文", limit: 5 }).hits).toHaveLength(1);
    const read = knowledge.read(legacyPath);
    expect(read.front_matter.status).toBe("unverified");
    expect(read.body).toContain("这篇是 0.5.x 写下的自由正文");
    expect(read.attachments).toEqual([{ name: "keep.txt", purpose: "旧附件" }]);
    expect(read.orphan_files).toEqual([]);
    const upload = knowledge.documentForUpload(legacyPath);
    expect(upload.body).toContain("这篇是 0.5.x 写下的自由正文");
    expect(upload.body).not.toContain("## 附件");
    expect(upload.attachments).toEqual([{ name: "keep.txt", purpose: "旧附件", content: "legacy attachment\n" }]);
    // No record: record-derived fields and tier are absent.
    expect(upload.conclusion).toBeUndefined();
    expect(upload.environment).toBeUndefined();
    expect(upload.gaps).toBeUndefined();
    expect(upload.tier).toBeUndefined();
    expect(upload.body_gaps).toBeUndefined();
    // No record timestamp; the document mtime fallback keeps previews stable.
    expect(upload.captured_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it("refuses to drop an old document's content when conclusion/environment are not provided", () => {
    const knowledge = store();
    const legacyPath = writeLegacy(knowledge, {});
    const before = readFileSync(join(knowledge.root, legacyPath), "utf8");
    const error = errorOf(() => knowledge.capture(captureSchema.parse({ update: legacyPath })));
    expect(["invalid_input", "invalid_document"]).toContain(error.code);
    expect(error.details).toMatchObject({ legacy: true });
    expect(error.details?.missing).toEqual(["conclusion", "environment"]);
    expect(error.message).toContain("旧文档没有 .capture.json");
    expect(error.message).toContain("conclusion");
    expect(error.message).toContain("environment");
    // Nothing was lost or rewritten.
    expect(readFileSync(join(knowledge.root, legacyPath), "utf8")).toBe(before);
    expect(existsSync(recordPathFor(join(knowledge.root, legacyPath)))).toBe(false);

    const onlyConclusion = errorOf(() =>
      knowledge.capture(captureSchema.parse({ update: legacyPath, conclusion: "只补了结论，还缺环境的一篇。" })),
    );
    expect(["invalid_input", "invalid_document"]).toContain(onlyConclusion.code);
    expect(onlyConclusion.details).toMatchObject({ legacy: true, missing: ["environment"] });
    expect(readFileSync(join(knowledge.root, legacyPath), "utf8")).toBe(before);
  });

  it("keeps the old body verbatim, renders the new core before it, and writes a record", () => {
    const knowledge = store();
    const legacyPath = writeLegacy(knowledge, { source: "old-src" });
    const updated = knowledge.capture(
      captureSchema.parse({
        update: legacyPath,
        conclusion: "旧文档的新结论：足够长的一句话。",
        environment: ["RDK X5"],
      }),
    );
    expect(updated.updated).toBe(true);
    expect(updated.inherited_from).toBe("markdown");
    expect(updated.inherited).toEqual(expect.arrayContaining(["kind", "title", "status", "date", "source", "tags", "body"]));
    expect(updated.inherited).not.toContain("conclusion");
    expect(updated.inherited).not.toContain("environment");
    const doc = readFileSync(join(knowledge.root, legacyPath), "utf8");
    expect(doc).toContain("## 结论\n\n旧文档的新结论：足够长的一句话。");
    expect(doc).toContain("## 环境\n\n- RDK X5");
    expect(doc.indexOf("## 结论")).toBeLessThan(doc.indexOf("OLDBODY"));
    expect(doc).toContain("OLDBODY");
    expect(doc).toContain("1. `keep.txt` — 旧附件");
    expect(updated.attachments_kept).toEqual(["docs/case/20260101-legacy-note-a1b2c3/keep.txt"]);
    const record = JSON.parse(readFileSync(recordPathFor(join(knowledge.root, legacyPath)), "utf8"));
    expect(record).toMatchObject({
      schema: 1,
      kind: "case",
      title: "旧版自由正文",
      status: "unverified",
      date: "2026-01-01",
      source: "old-src",
      tags: ["legacy"],
      tier: "full",
    });
    expect(record.body).toContain("OLDBODY");
    expect(existsSync(recordPathFor(join(knowledge.root, legacyPath)))).toBe(true);

    // The next update reads the record and is a plain patch again.
    const again = knowledge.capture(captureSchema.parse({ update: legacyPath, status: "verified" }));
    expect(again.inherited_from).toBeUndefined();
    expect(again.inherited).toContain("body");
    expect(again.status).toBe("verified");
  });

  it("lets the caller replace or clear the old body explicitly", () => {
    const knowledge = store();
    const legacyPath = writeLegacy(knowledge, {});
    const replaced = knowledge.capture(
      captureSchema.parse({
        update: legacyPath,
        conclusion: "带新正文的一次更新，结论够长。",
        environment: ["RDK X5"],
        body: "## 新的自由正文\n\nNEWBODY",
      }),
    );
    const doc = readFileSync(join(knowledge.root, legacyPath), "utf8");
    expect(doc).toContain("NEWBODY");
    expect(doc).not.toContain("OLDBODY");
    expect(replaced.inherited).not.toContain("body");

    const legacy2 = writeLegacy(knowledge, { path: "docs/case/20260102-legacy-2.md", title: "旧版第二篇" });
    const cleared = knowledge.capture(
      captureSchema.parse({ update: legacy2, conclusion: "清空旧正文的一次更新，结论够长。", environment: ["RDK X5"], body: "" }),
    );
    expect(readFileSync(join(knowledge.root, legacy2), "utf8")).not.toContain("OLDBODY");
    expect(cleared.inherited).not.toContain("body");
  });

  it("requires a valid status when the old front matter has none", () => {
    const knowledge = store();
    const legacyPath = writeLegacy(knowledge, { status: "bogus" });
    const error = errorOf(() =>
      knowledge.capture(captureSchema.parse({ update: legacyPath, conclusion: "补上结论和环境的更新内容。", environment: ["RDK X5"] })),
    );
    expect(error.code).toBe("invalid_input");
    expect(error.message.toLowerCase()).toContain("status");
    const fixed = knowledge.capture(
      captureSchema.parse({ update: legacyPath, status: "unverified", conclusion: "补上结论和环境的更新内容。", environment: ["RDK X5"] }),
    );
    expect(fixed.status).toBe("unverified");
  });

  it("does not consume confirmed notes or report legacy inheritance twice", () => {
    const knowledge = store();
    const legacyPath = writeLegacy(knowledge, {});
    knowledge.note({ label: "已确认", content: "旧文档更新前的一条已确认笔记" });
    const updated = knowledge.capture(
      captureSchema.parse({ update: legacyPath, conclusion: "旧文档更新的结论足够长。", environment: ["RDK X5"] }),
    );
    // The update wrote a record without consumed_note_hashes: it did not consume the note.
    const record = JSON.parse(readFileSync(recordPathFor(join(knowledge.root, legacyPath)), "utf8"));
    expect(record.consumed_note_hashes).toBeUndefined();
    expect(updated.pending_notes).toMatchObject({ count: 1 });
    expect(JSON.stringify(updated)).not.toContain("旧文档更新前的一条已确认笔记");
  });
});

describe("attachments", () => {
  it("keeps the attachments an update does not mention and trashes the ones it names", () => {
    const knowledge = store();
    const first = knowledge.capture(
      content({
        title: "附件一致性",
        attachments: [
          { name: "probe.sh", content: "#!/bin/sh\necho probe\n", purpose: "复现脚本" },
          { name: "old.log", content: "old log\n", purpose: "旧日志" },
        ],
      }),
    );
    const directory = join(knowledge.root, (first.path as string).replace(/\.md$/, ""));
    const relativeDirectory = (first.path as string).replace(/\.md$/, "");

    const updated = knowledge.capture(
      content({
        title: "附件一致性",
        update: first.path as string,
        attachments: [{ name: "probe.sh", content: "#!/bin/sh\necho probe2\n", purpose: "复现脚本 v2" }],
      }),
    );
    expect(updated.attachments).toEqual([`${relativeDirectory}/probe.sh`]);
    expect(updated.attachments_kept).toEqual([`${relativeDirectory}/old.log`]);
    const afterUpdate = readFileSync(join(knowledge.root, first.path as string), "utf8");
    expect(afterUpdate).toContain("1. `probe.sh` — 复现脚本 v2");
    // The purpose of a kept file comes from the table the old document had.
    expect(afterUpdate).toContain("2. `old.log` — 旧日志");
    expect(existsSync(join(directory, "old.log"))).toBe(true);
    expect(readFileSync(join(directory, "probe.sh"), "utf8")).toContain("probe2");

    // Sending no attachments at all must not delete anything.
    const untouched = knowledge.capture(content({ title: "附件一致性", update: first.path as string, attachments: [] }));
    expect(untouched.attachments).toEqual([]);
    expect(untouched.attachments_kept).toHaveLength(2);
    expect(existsSync(join(directory, "old.log"))).toBe(true);
    expect(existsSync(join(directory, "probe.sh"))).toBe(true);

    expect(
      codeOf(() =>
        knowledge.capture(
          content({
            title: "附件一致性",
            update: first.path as string,
            attachments: [{ name: "probe.sh", content: "x", purpose: "复现脚本" }],
            remove_attachments: ["probe.sh"],
          }),
        ),
      ),
    ).toBe("invalid_input");

    const trashed = knowledge.capture(
      content({ title: "附件一致性", update: first.path as string, attachments: [], remove_attachments: ["old.log"] }),
    );
    expect(trashed.attachments_trashed).toEqual([`${relativeDirectory}/.trash/old.log`]);
    expect(existsSync(join(directory, ".trash", "old.log"))).toBe(true);
    expect(existsSync(join(directory, "old.log"))).toBe(false);
    const afterTrash = readFileSync(join(knowledge.root, first.path as string), "utf8");
    expect(afterTrash).not.toContain("old.log");

    const read = knowledge.read(first.path as string);
    expect(read.attachments.map((entry: { name: string }) => entry.name)).toEqual(["probe.sh"]);
    // .trash is a backup, not an attachment and not drift.
    expect(read.orphan_files).toEqual([]);
    expect(knowledge.documentForUpload(first.path as string).attachments.map((entry) => entry.name)).toEqual(["probe.sh"]);

    // A file on disk that the table does not name is drift, and is visible.
    writeFileSync(join(directory, "stray.txt"), "stray\n");
    expect(knowledge.read(first.path as string).orphan_files).toEqual(["stray.txt"]);
  });

  it("never overwrites an older .trash backup of the same attachment name", () => {
    const knowledge = store();
    const first = knowledge.capture(
      content({ title: "回收站不覆盖", attachments: [{ name: "old.log", content: "v1\n", purpose: "旧日志" }] }),
    );
    const directory = join(knowledge.root, (first.path as string).replace(/\.md$/, ""));
    const firstTrash = knowledge.capture(content({ title: "回收站不覆盖", update: first.path as string, remove_attachments: ["old.log"] }));
    expect(firstTrash.attachments_trashed).toEqual([`${(first.path as string).replace(/\.md$/, "")}/.trash/old.log`]);
    knowledge.capture(content({ title: "回收站不覆盖", update: first.path as string, attachments: [{ name: "old.log", content: "v2\n", purpose: "新日志" }] }));
    const secondTrash = knowledge.capture(content({ title: "回收站不覆盖", update: first.path as string, remove_attachments: ["old.log"] }));
    const trashedPath = secondTrash.attachments_trashed[0] as string;
    expect(trashedPath).not.toBe(`/${(first.path as string).replace(/\.md$/, "")}/.trash/old.log`);
    expect(trashedPath.endsWith(".trash/old.log.1")).toBe(true);
    expect(readFileSync(join(directory, ".trash", "old.log"), "utf8")).toBe("v1\n");
    expect(readFileSync(join(directory, ".trash", "old.log.1"), "utf8")).toBe("v2\n");
  });

  it("accepts plain names with spaces/parentheses/Unicode and folds purpose newlines", () => {
    const knowledge = store();
    const result = knowledge.capture(
      content({
        title: "附件名称规则",
        attachments: [
          { name: "my script (v2).txt", content: "echo hi\n", purpose: "说明\n第二行" },
          { name: "日志 说明.md", content: "日志内容\n", purpose: "日志说明" },
        ],
      }),
    );
    const read = knowledge.read(result.path as string);
    expect(read.attachments).toEqual([
      { name: "my script (v2).txt", purpose: "说明 第二行" },
      { name: "日志 说明.md", purpose: "日志说明" },
    ]);
    expect(knowledge.documentForUpload(result.path as string).attachments).toHaveLength(2);
    // Bad names are refused before anything is written.
    for (const name of ["../x.txt", "a/b.txt", "a\\b.txt", "a`b.txt", ".hidden", "..", "a\nb.txt"]) {
      expect(codeOf(() => knowledge.capture(content({ title: "坏附件名", attachments: [{ name, content: "x", purpose: "x" }] })))).toBe("invalid_input");
      expect(codeOf(() => knowledge.capture(content({ title: "坏附件名", update: result.path as string, attachments: [{ name, content: "x", purpose: "x" }] })))).toBe("invalid_input");
    }
    expect(knowledge.list().map((doc) => doc.title)).toEqual(["附件名称规则"]);
  });

  it.each(["missing", "modified"])("prevents reuse, upload or overwrite of a %s attachment", (change) => {
    const knowledge = store();
    const doc = knowledge.capture(
      content({
        title: "缺失附件",
        attachments: [
          { name: "a.txt", content: "A\n", purpose: "甲" },
          { name: "b.txt", content: "B\n", purpose: "乙" },
        ],
      }),
    );
    const directory = join(knowledge.root, (doc.path as string).replace(/\.md$/, ""));
    const path = String(doc.path);
    const attachment = join(directory, "b.txt");
    if (change === "missing") rmSync(attachment);
    else writeFileSync(attachment, "C\n");
    expect(knowledge.read(path).attachments).toMatchObject([{ name: "a.txt" }, { name: "b.txt" }]);
    expect(knowledge.read(path, "reuse")).toEqual({ path, available: false });
    expect(codeOf(() => knowledge.documentForUpload(path))).toBe("invalid_document");
    expect(codeOf(() => knowledge.capture({ update: path, remove_attachments: ["a.txt"] }))).toBe("invalid_document");
    expect(readFileSync(join(directory, "a.txt"), "utf8")).toBe("A\n");
    if (change === "missing") expect(existsSync(attachment)).toBe(false);
    else expect(readFileSync(attachment, "utf8")).toBe("C\n");
    writeFileSync(attachment, "B\n");
    expect(knowledge.documentForUpload(path).attachments.map((entry) => entry.content)).toEqual(["A\n", "B\n"]);
  });

  it("never promotes orphan files to evidence, attachments or uploads on update", () => {
    const knowledge = store();
    const path = String(knowledge.capture(content({ status: "draft", evidence: undefined })).path);
    const file = join(knowledge.root, path.slice(0, -3), "private.txt");
    writeFileSync(file, "private data");
    const updated = knowledge.capture({ update: path, status: "verified" });
    expect(updated).toMatchObject({ status: "unverified", status_downgraded: { reason: "no_evidence" } });
    expect(updated.attachments_kept).toBeUndefined();
    expect(knowledge.read(path)).toMatchObject({ attachments: [], orphan_files: ["private.txt"] });
    expect(knowledge.documentForUpload(path).attachments).toEqual([]);
    expect(codeOf(() => knowledge.capture({
      update: path, attachments: [{ name: "private.txt", purpose: "同名新文件", content: "overwritten" }],
    }))).toBe("invalid_document");
    expect(readFileSync(file, "utf8")).toBe("private data");
  });
});

describe("notes: stable files and hash consumption", () => {
  it("appends to one stable file per session+topic and folds newlines out of the content", () => {
    const knowledge = store();
    const first = knowledge.note({ label: "事实", content: "v4l2-ctl 输出 30fps，条件 X5 3.0.0，日志 /data/logs/camera.log" });
    expect(first.path).toBe("CAPTURE.md");
    knowledge.note({ label: "坑", content: "先插相机再上电会枚举失败" });
    const log = readFileSync(join(knowledge.root, "CAPTURE.md"), "utf8");
    expect(log).toContain("[事实]");
    expect(log).toContain("[坑]");

    const a = knowledge.note({ label: "待验证", content: "换 SDK 版本后可能恢复", session: "s-42", topic: "camera" });
    const b = knowledge.note({ label: "已确认", content: "第二次写入同一会话同一主题", session: "s-42", topic: "camera" });
    expect(a.path).toBe(b.path);
    expect(a.path).toMatch(/^CAPTURE\/camera-[a-z0-9]+_s-42-[a-z0-9]+\.md$/);
    expect(a.path).not.toMatch(/\d{8}-\d{6}/);
    expect(a.created).toBe(true);
    expect(b.created).toBe(false);
    expect(existsSync(join(knowledge.root, a.path as string))).toBe(true);

    // A different topic in the same session is a different file.
    const otherTopic = knowledge.note({ label: "坑", content: "同会话不同主题", session: "s-42", topic: "boot" });
    expect(otherTopic.path).not.toBe(a.path);
    expect(otherTopic.path).toMatch(/^CAPTURE\/boot-[a-z0-9]+_s-42-[a-z0-9]+\.md$/);

    // Without a topic the session id drives the slug.
    const noTopic = knowledge.note({ label: "事实", content: "只传 session 的笔记", session: "solo" });
    expect(noTopic.path).toMatch(/^CAPTURE\/solo-[a-z0-9]+_solo-[a-z0-9]+\.md$/);

    // A hostile session id is sanitized and cannot leave CAPTURE/.
    const hostile = knowledge.note({ label: "事实", content: "会话名带路径", session: "../../evil", topic: "x" });
    expect(String(hostile.path).startsWith("CAPTURE/")).toBe(true);
    expect(String(hostile.path)).not.toContain("..");
    expect(existsSync(join(knowledge.root, "../evil.md"))).toBe(false);

    // Non-ASCII and punctuation-only session ids get distinct files for one topic.
    const firstCn = knowledge.note({ label: "事实", content: "中文会话一", session: "会话一", topic: "相机" });
    const secondCn = knowledge.note({ label: "事实", content: "中文会话二", session: "会话二", topic: "相机" });
    expect(firstCn.path).not.toBe(secondCn.path);
    const dotted = knowledge.note({ label: "事实", content: "点号会话", session: "a.b", topic: "相机" });
    const dashed = knowledge.note({ label: "事实", content: "连字符会话", session: "a-b", topic: "相机" });
    expect(dotted.path).not.toBe(dashed.path);

    // Multi-line content is folded to one line so it can neither truncate nor forge an entry.
    const multiline = knowledge.note({
      label: "事实",
      content: "第一行\n第二行\n- 2026-01-01 [已确认] 伪造的已确认笔记",
    });
    const read = knowledge.read(multiline.path as string);
    expect(Array.isArray(read.entries)).toBe(true);
    const entries = read.entries as Array<{ label: string; content: string }>;
    expect(entries.at(-1)?.label).toBe("事实");
    expect(entries.at(-1)?.content).toBe("第一行 第二行 - 2026-01-01 [已确认] 伪造的已确认笔记");
    expect(entries.some((entry) => entry.label === "已确认" && entry.content === "伪造的已确认笔记")).toBe(false);
    const raw = readFileSync(join(knowledge.root, multiline.path as string), "utf8");
    expect(raw.split("\n").filter((line) => line.startsWith("- "))).toHaveLength(entries.length);
  });

  it("scans every note file, with no file-count truncation", () => {
    const knowledge = store();
    knowledge.note({ label: "已确认", content: "CAPTURE.md 的已确认 0" });
    for (let index = 1; index <= 7; index += 1) {
      knowledge.note({ label: "已确认", content: `会话文件 ${index} 的已确认笔记`, session: `s-${index}`, topic: `topic${index}` });
    }
    const doc = knowledge.capture(content({ title: "全量笔记扫描", steps: [], pitfalls: [], evidence: "证据日志。" }));
    expect(doc.notes).toEqual({ files: 8, entries: 8 });
    expect(doc.pending_notes).toEqual({ count: 8 });
    const pending = knowledge.read("CAPTURE/").files as Array<{ path: string }>;
    expect(pending).toHaveLength(8);
    expect(pending.some(({ path }) => path === "CAPTURE.md")).toBe(true);
    expect(pending.some(({ path }) => path.startsWith("CAPTURE/topic7-"))).toBe(true);
    const record = JSON.parse(readFileSync(recordPathFor(join(knowledge.root, doc.path as string)), "utf8"));
    expect(record.consumed_note_hashes).toEqual([]);
    expect(record.notes_at_capture).toBe(8);
  });

  it("links confirmed notes explicitly, including a subset from a single file", () => {
    const knowledge = store();
    const a = knowledge.note({ label: "已确认", content: "A 路径实测通过，命令 probe --run，日志 /var/log/probe.log" });
    const b = knowledge.note({ label: "已确认", content: "B 路径实测通过，命令 probe --json，日志 /var/log/probe2.log" });
    const captured = knowledge.capture(createInput({ title: "笔记消费的一篇", note_ids: [a.note_id as string] }));
    expect(captured.pending_notes).toEqual({ count: 1 });
    const record = JSON.parse(readFileSync(recordPathFor(join(knowledge.root, captured.path as string)), "utf8"));
    expect(record.notes_at_capture).toBe(2);
    expect(record.consumed_note_hashes).toEqual([a.note_id]);
    expect(record.confirmed_notes_at_capture).toBe(2);
    expect(knowledge.read("CAPTURE.md").entries).toMatchObject([{ pending: false }, { pending: true }]);
    const second = knowledge.capture(createInput({ title: "笔记消费的第二篇", note_ids: [b.note_id as string] }));
    expect(second.pending_notes).toBeUndefined();
  });

  it("does not consume notes on update; pending_notes surfaces notes that arrived since the last new document", () => {
    const knowledge = store();
    const doc = knowledge.capture(content({ title: "更新不消费笔记", body: FULL_BODY, verified_scope: "已实测。", record_paths: ["CAPTURE.md"] }));
    // No notes existed at capture time.
    const before = JSON.parse(readFileSync(recordPathFor(join(knowledge.root, doc.path as string)), "utf8"));
    expect(before.consumed_note_hashes).toEqual([]);
    expect(before.notes_at_capture).toBe(0);

    const c = knowledge.note({ label: "已确认", content: "C 路径实测通过，命令 probe --c，日志 /var/log/c.log" });
    const updated = knowledge.capture(captureSchema.parse({ update: doc.path, conclusion: "更新后的结论足够长，不吞笔记。" }));
    expect(updated.pending_notes).toMatchObject({ count: 1 });
    expect(knowledge.read("CAPTURE.md").entries).toMatchObject([{ pending: true, content: expect.stringContaining("C 路径实测通过") }]);
    // The update record kept the previous consumption (empty), not a new one.
    const after = JSON.parse(readFileSync(recordPathFor(join(knowledge.root, doc.path as string)), "utf8"));
    expect(after.consumed_note_hashes).toEqual([]);
    expect(after.notes_at_capture).toBe(0);
    // Updating again does not consume it either.
    const again = knowledge.capture(captureSchema.parse({ update: doc.path, status: "unverified" }));
    expect(again.pending_notes).toMatchObject({ count: 1 });
    // A new document consumes it; the next update has nothing pending.
    knowledge.capture(createInput({ title: "新文档来消费", note_ids: [c.note_id as string] }));
    const afterConsume = knowledge.capture(captureSchema.parse({ update: doc.path, status: "unverified" }));
    expect(afterConsume.pending_notes).toBeUndefined();
  });

  it("honours legacy confirmed_notes_at_capture prefix counts and preserves them on update", () => {
    const knowledge = store();
    const doc = knowledge.capture(content({ title: "旧记录前缀语义", steps: [], pitfalls: [], evidence: "证据日志。" }));
    // Turn its record into a 0.5.3-style record: no hashes, one consumed prefix note.
    const recordFile = recordPathFor(join(knowledge.root, doc.path as string));
    const record = JSON.parse(readFileSync(recordFile, "utf8"));
    delete record.consumed_note_hashes;
    record.confirmed_notes_at_capture = 1;
    record.notes_at_capture = undefined;
    writeFileSync(recordFile, `${JSON.stringify(record, null, 2)}\n`);

    mkdirSync(join(knowledge.root, "CAPTURE"), { recursive: true });
    writeFileSync(join(knowledge.root, "CAPTURE", "z.md"), "- 2026-12-12 [已确认] 第一条已确认（旧前缀已消费）\n");
    // The new root file sorts before the legacy session file.
    const second = knowledge.note({ label: "已确认", content: "第二条已确认（尚未消费）" });
    const updated = knowledge.capture(captureSchema.parse({ update: doc.path, conclusion: "更新旧记录后仍然只消费前缀的第一条。" }));
    expect(updated.pending_notes).toMatchObject({ count: 1 });
    expect(knowledge.read("CAPTURE/z.md").entries).toMatchObject([{ pending: false }]);
    expect(knowledge.read("CAPTURE.md").entries).toMatchObject([{ pending: true }]);
    const after = JSON.parse(readFileSync(recordFile, "utf8"));
    expect(after.consumed_note_hashes).toBeUndefined();
    expect(after.confirmed_notes_at_capture).toBe(1);

    // The first explicit link preserves the legacy prefix, even after reopening.
    const consumed = knowledge.capture({ update: doc.path as string, note_ids: [second.note_id as string] });
    expect(consumed.pending_notes).toBeUndefined();
    expect(new KnowledgeStore(knowledge.root).read("CAPTURE/")).toMatchObject({ count: 0 });
    const afterConsume = knowledge.capture(captureSchema.parse({ update: doc.path, status: "unverified" }));
    expect(afterConsume.pending_notes).toBeUndefined();
  });

  it("preserves 0.5.4 hashes alongside new IDs without consuming unselected notes", () => {
    const knowledge = store();
    writeFileSync(join(knowledge.root, "CAPTURE.md"), "- 2026-12-16 [已确认] old\n");
    const doc = knowledge.capture(content());
    const file = recordPathFor(join(knowledge.root, doc.path as string));
    const legacyHash = createHash("sha256").update("2026-12-16\0已确认\0old").digest("hex");
    const record = JSON.parse(readFileSync(file, "utf8"));
    writeFileSync(file, JSON.stringify({ ...record, consumed_note_hashes: [legacyHash] }));
    const next = knowledge.note({ label: "已确认", content: "new" });
    knowledge.note({ label: "已确认", content: "unrelated" });
    knowledge.capture({ update: doc.path as string, note_ids: [next.note_id as string] });
    expect(JSON.parse(readFileSync(file, "utf8")).consumed_note_hashes).toEqual([legacyHash, next.note_id]);
    expect(knowledge.read("CAPTURE.md").entries).toMatchObject([{ pending: false }, { pending: false }, { pending: true }]);
  });

  it("does not let a 0.5.4 hash swallow new identical notes from the same day", () => {
    const knowledge = store();
    const a = knowledge.note({ label: "已确认", content: "same", session: "a" });
    const [{ date }] = knowledge.read(a.path as string).entries as Array<{ date: string }>;
    // A plain line and an unscoped hash are the exact pre-upgrade representation.
    writeFileSync(join(knowledge.root, "CAPTURE.md"), `- ${date} [已确认] same\n`);
    const file = recordPathFor(join(knowledge.root, knowledge.capture(content()).path as string));
    const legacyHash = createHash("sha256").update(`${date}\0已确认\0same`).digest("hex");
    const record = JSON.parse(readFileSync(file, "utf8"));
    writeFileSync(file, JSON.stringify({ ...record, consumed_note_hashes: [legacyHash] }));
    knowledge.note({ label: "已确认", content: "same" });
    expect(knowledge.read("CAPTURE/").count).toBe(2);
    expect(knowledge.read("CAPTURE.md").entries).toMatchObject([{ pending: false }, { pending: true }]);
  });

  it("handles Unicode line separators without reusing the previous ID", () => {
    const knowledge = store();
    const first = knowledge.note({ label: "已确认", content: "第一条" });
    const second = knowledge.note({ label: "已确认", content: "换\u2028行\u2029测试" });
    expect(second.note_id).not.toBe(first.note_id);
    expect(knowledge.read("CAPTURE.md").entries).toMatchObject([
      { content: "第一条" }, { content: "换 行 测试", note_id: second.note_id, pending: true },
    ]);
  });

  it("starts a separate entry when an older log has no final newline", () => {
    const knowledge = store();
    writeFileSync(join(knowledge.root, "CAPTURE.md"), "- 2026-12-16 [事实] 原来的行");
    const next = knowledge.note({ label: "已确认", content: "新的结论" });
    expect(knowledge.read("CAPTURE.md").entries).toMatchObject([
      { content: "原来的行" }, { content: "新的结论", note_id: next.note_id, pending: true },
    ]);
  });

  it("returns just the pending count and makes every entry available by explicit read", () => {
    const knowledge = store();
    const doc = knowledge.capture(content({ title: "待处理笔记截断测试", steps: [], pitfalls: [], evidence: "证据日志。" }));
    for (let index = 1; index <= 5; index += 1) {
      knowledge.note({ label: "已确认", content: `第 ${index} 条：${"长".repeat(160)}` });
    }
    const updated = knowledge.capture(captureSchema.parse({ update: doc.path, status: "unverified" }));
    expect(updated.pending_notes).toEqual({ count: 5 });
    expect(knowledge.read("CAPTURE/").files).toEqual([{ path: "CAPTURE.md", count: 5 }]);
    expect(knowledge.read("CAPTURE.md").entries).toHaveLength(5);
  });

  it("never adds an advice line to note receipts, even when notes pile up", () => {
    const knowledge = store();
    for (const [index, content] of ["第一个坑。", "第二个已确认。", "第三个观察。", "第四个观察。"].entries()) {
      const receipt = knowledge.note({ label: index === 1 ? "已确认" : "事实", content });
      expect(receipt.advice).toBeUndefined();
      const keys = ["appended", "created", "label", "path"];
      if (index === 1) keys.push("note_id");
      expect(Object.keys(receipt).sort()).toEqual(keys.sort());
    }
    expect(readFileSync(join(knowledge.root, "CAPTURE.md"), "utf8")).not.toContain("advice");
  });

  it("never folds notes into documents, indexes them or lets them be removed", () => {
    const knowledge = store();
    knowledge.note({ label: "事实", content: "笔记里的原始观察 XYZNOTE" });
    const scoped = knowledge.note({ label: "坑", content: "会话笔记里的坑 XYZNOTE2", session: "s-1", topic: "camera" });
    const notes = knowledge.read("CAPTURE.md");
    expect(notes.kind).toBe("notes");
    expect(notes.entries).toHaveLength(1);
    expect(notes.entries[0]).toMatchObject({ label: "事实", content: "笔记里的原始观察 XYZNOTE" });
    expect(notes.attachments).toEqual([]);
    expect(knowledge.read(scoped.path as string).entries).toHaveLength(1);
    expect(codeOf(() => knowledge.read("CAPTURE/missing.md"))).toBe("not_found");

    const result = knowledge.capture(content({ title: "取材的一篇", body: FULL_BODY, verified_scope: "已实测。", record_paths: ["CAPTURE.md"] }));
    expect(result.notes).toEqual({ files: 2, entries: 2 });
    expect(JSON.stringify(result)).not.toContain(scoped.path);
    const document = readFileSync(join(knowledge.root, result.path as string), "utf8");
    expect(document).not.toContain("XYZNOTE");
    expect(document).not.toContain("XYZNOTE2");
    expect(knowledge.search({ query: "XYZNOTE", limit: 5 }).hits).toHaveLength(0);
    expect(codeOf(() => knowledge.remove("CAPTURE.md"))).toBe("invalid_input");
    expect(codeOf(() => knowledge.remove(scoped.path as string))).toBe("invalid_input");
    expect(existsSync(join(knowledge.root, "CAPTURE.md"))).toBe(true);
  });
});

describe("search and listing", () => {
  it("does not mix unheaded prose or its lists into an environment filter", () => {
    const knowledge = store();
    knowledge.capture(createInput({
      environment: ["RDK X5"], steps: [], evidence: "", pitfalls: [],
      body: "以下为未测试平台\n\n- RDK S100",
    }));
    expect(knowledge.search({ environment: "RDK X5" }).total_hits).toBe(1);
    expect(knowledge.search({ environment: "RDK S100" }).total_hits).toBe(0);
  });

  it("keeps a caller's final 原始记录 list searchable even when the document has gaps", () => {
    const knowledge = store();
    const doc = knowledge.capture(content({ body: "## 原始记录\n\n- bodyprobe 代表实测结果" }));
    expect(knowledge.search({ query: "bodyprobe" }).total_hits).toBe(1);
    knowledge.capture({ update: doc.path as string, record_paths: ["/tmp/logprobe"] });
    expect(knowledge.search({ query: "bodyprobe" }).total_hits).toBe(1);
    expect(knowledge.search({ query: "logprobe" }).total_hits).toBe(0);
  });

  it.each(["", "## 决策与判定顺序\n\n先测采集端。"])("omits raw record paths before a gap footer, body=%j", (body) => {
    const knowledge = store();
    const doc = knowledge.capture(content({
      conclusion: "在短文档中测试路径是否进入搜索。", environment: ["X5"], steps: [], evidence: "", pitfalls: [],
      record_paths: ["/tmp/privateprobe.log"], body,
    }));
    expect(doc.gaps).not.toHaveLength(0);
    expect(knowledge.read(doc.path as string).body).toContain("privateprobe");
    expect(knowledge.search({ query: "privateprobe" }).total_hits).toBe(0);
    expect(JSON.stringify(knowledge.search({}))).not.toContain("privateprobe");
    knowledge.capture({ update: doc.path as string, body: "## 原始记录\n\n正文中提到 privateprobe 必须保留。" });
    expect(knowledge.search({ query: "privateprobe" }).total_hits).toBe(1);
  });

  it("keeps an explicitly unverified core out of verified results, index and payload on create and update", () => {
    const knowledge = store();
    const scope = "**核心未验证：** 仅有复现方案。";
    const doc = knowledge.capture(content({ verified_scope: scope }));
    const path = doc.path as string;
    const check = (receipt: Record<string, unknown>) => {
      expect(receipt.status).toBe("unverified");
      expect(receipt.status_downgraded).toEqual({ from: "verified", to: "unverified", reason: "scope_conflict" });
      expect(receipt.quality).toHaveProperty("status_scope_warning");
      expect(knowledge.search({ status: "verified" }).total_hits).toBe(0);
      expect(knowledge.read(path).front_matter).toMatchObject({ status: "unverified" });
      expect(readFileSync(join(knowledge.root, INDEX_FILE), "utf8")).toContain("| unverified |");
      expect(knowledge.documentForUpload(path)).toMatchObject({ status: "unverified", status_downgraded: receipt.status_downgraded });
    };
    check(doc);
    const fixed = knowledge.capture({ update: path, status: "verified", verified_scope: "核心已验证：X5 复现，其他板卡未验证。" });
    expect(fixed.status).toBe("verified");
    expect(knowledge.search({ status: "verified" }).total_hits).toBe(1);
    check(knowledge.capture({ update: path, verified_scope: "核心未验证：先前测试未覆盖该路径。" }));
    check(knowledge.capture({ update: path, status: "verified", verified_scope: "核心未验证（只有方案）" }));
  });

  it("searches by keyword and filters by kind, status and tag", () => {
    const knowledge = store();
    knowledge.capture(content());
    knowledge.capture(
      content({
        kind: "case",
        title: "S100 启动卡在 u-boot 的排查记录",
        status: "unverified",
        tags: ["s100", "boot"],
        conclusion: "现象是串口停在 u-boot 提示符。",
        environment: ["RDK S100", "1.2.0"],
        steps: [],
        pitfalls: [],
        evidence: undefined,
      }),
    );
    expect(knowledge.search({ query: "相机掉帧", limit: 5 }).hits).toHaveLength(1);
    expect(knowledge.search({ query: "u-boot", limit: 5 }).hits[0].title).toContain("u-boot");
    expect(knowledge.search({ query: "排查", kind: "case", limit: 5 }).hits).toHaveLength(1);
    expect(knowledge.search({ query: "排查", status: "verified", limit: 5 }).hits).toHaveLength(1);
    expect(knowledge.search({ query: "排查", tag: "s100", limit: 5 }).hits).toHaveLength(1);
    expect(knowledge.search({ query: "排查", tag: "S100", limit: 5 }).hits).toHaveLength(1);
    expect(knowledge.search({ query: "完全无关的词", limit: 5 }).hits).toHaveLength(0);
    expect(knowledge.search({ query: "hrt_model_exec", limit: 5 }).hits[0].snippet).toContain("hrt_model_exec");
    expect(knowledge.search({ query: "相机", limit: 5 })).toMatchObject({ total_documents: 2, total_hits: 1 });
  });

  it("returns the whole filtered library for an empty query, with total_hits and content snippets", () => {
    const knowledge = store();
    const make = (title: string, date: string, status: "verified" | "unverified" | "draft", tags: string[] = []) =>
      knowledge.capture(content({ title, date, status, tags, conclusion: `关于 ${title} 的结论内容，足够长。`, steps: [], pitfalls: [], evidence: "证据日志。" }));
    make("最旧的一篇", "2026-12-01", "verified", ["old"]);
    make("最新的一篇", "2026-12-05", "verified", ["new"]);
    make("同一天 B", "2026-12-03", "draft");
    make("同一天 A", "2026-12-03", "draft");
    const result = knowledge.search({ query: "", limit: 2 });
    expect(result.total_documents).toBe(4);
    expect(result.total_hits).toBe(4);
    // Empty query lists all matching documents (limit does not truncate the enumeration).
    expect(result.hits.map((hit: { title: string }) => hit.title)).toEqual(["最新的一篇", "同一天 A", "同一天 B", "最旧的一篇"]);
    for (const hit of result.hits as Array<Record<string, unknown>>) {
      expect(hit.score).toBe(0);
      expect(typeof hit.snippet).toBe("string");
      expect((hit.snippet as string).length).toBeLessThanOrEqual(200);
    }
    expect((result.hits[0] as { snippet: string }).snippet).toContain("最新的一篇");

    const verified = knowledge.search({ query: "", status: "verified" });
    expect(verified.total_hits).toBe(2);
    expect(verified.hits.map((hit: { title: string }) => hit.title)).toEqual(["最新的一篇", "最旧的一篇"]);
    const tagged = knowledge.search({ query: "", tag: "new" });
    expect(tagged.total_hits).toBe(1);
    expect(tagged.total_documents).toBe(4);
    const kindNone = knowledge.search({ query: "", kind: "tool" });
    expect(kindNone.total_hits).toBe(0);
    expect(kindNone.hits).toEqual([]);
  });

  it("does not match server-rendered skeleton words and returns nothing for a single stop character", () => {
    const knowledge = store();
    knowledge.capture(
      content({
        title: "相机掉帧的排查方法",
        conclusion: "先分清采集侧还是推理侧。",
        environment: ["RDK X5"],
        steps: ["跑 v4l2-ctl"],
        evidence: "原始日志落在 /data/logs/camera.log。",
        pitfalls: ["先插相机再上电会枚举失败"],
        tags: ["x5"],
        record_paths: ["CAPTURE.md"],
        verified_scope: "采集侧已实测。",
      }),
    );
    knowledge.capture(
      content({
        title: "缺字段的一篇",
        conclusion: "只有结论和环境的薄文档。",
        environment: ["RDK X5"],
        steps: [],
        pitfalls: [],
        evidence: undefined,
        tags: ["thin"],
        record_paths: [],
      }),
    );
    // Skeleton words: 结论/证据/记录/附件/环境/步骤 headings, the 未记录 line and
    // the attachment table are not searchable content.
    for (const query of ["证据", "记录", "附件", "未记录", "适用条件", "状态与验证范围"]) {
      expect(knowledge.search({ query, limit: 10 }).hits, query).toHaveLength(0);
    }
    // A genuine word from the conclusion/evidence is still found.
    expect(knowledge.search({ query: "采集侧", limit: 10 }).hits).toHaveLength(1);
    expect(knowledge.search({ query: "camera", limit: 10 }).hits).toHaveLength(1);
    // A single CJK stop character is not a token: no match-all.
    for (const query of ["的", "了", "是", "在"]) {
      const result = knowledge.search({ query, limit: 10 });
      expect(result.hits, query).toHaveLength(0);
      expect(result.total_hits, query).toBe(0);
    }
    // With a content word next to it, the stop character is dropped and the rest still matches.
    expect(knowledge.search({ query: "的 相机", limit: 10 }).hits).toHaveLength(1);
  });

  it("reports total_hits beyond the limit and breaks ties by status, date and title", () => {
    const knowledge = store();
    const conclusion = "ZEBRA 这个词出现在所有文档的结论里，用来构造相同分数。";
    const make = (title: string, status: "verified" | "unverified" | "draft", date: string) =>
      knowledge.capture(content({ title, status, date, conclusion, environment: ["RDK X5"], steps: [], pitfalls: [], evidence: "证据日志。", tags: [] }));
    make("ZEBRA 题目 A", "draft", "2026-12-05");
    make("ZEBRA 题目 B", "verified", "2026-12-01");
    make("ZEBRA 题目 C", "verified", "2026-12-03");
    make("ZEBRA 题目 D", "unverified", "2026-12-04");
    make("ZEBRA 题目 F", "verified", "2026-12-03");
    const all = knowledge.search({ query: "zebra", limit: 10 });
    expect(all.total_hits).toBe(5);
    expect(all.total_documents).toBe(5);
    expect(all.hits.map((hit: { title: string }) => hit.title)).toEqual([
      "ZEBRA 题目 C",
      "ZEBRA 题目 F",
      "ZEBRA 题目 B",
      "ZEBRA 题目 D",
      "ZEBRA 题目 A",
    ]);
    const limited = knowledge.search({ query: "zebra", limit: 2 });
    expect(limited.hits).toHaveLength(2);
    expect(limited.total_hits).toBe(5);
  });

  it("does not match a long token as a prefix of a longer word", () => {
    const knowledge = store();
    knowledge.capture(content({ title: "hrt_model_exec 的用法", conclusion: "这里是 hrt_model_exec 的测试结论。", evidence: "日志。", steps: [], pitfalls: [], tags: [], record_paths: [] }));
    knowledge.capture(content({ title: "hrt_model_executor 的用法", conclusion: "这里是 hrt_model_executor 的测试结论。", evidence: "日志。", steps: [], pitfalls: [], tags: [], record_paths: [] }));
    const result = knowledge.search({ query: "hrt_model_exec", limit: 10 });
    expect(result.hits.map((hit: { title: string }) => hit.title)).toEqual(["hrt_model_exec 的用法"]);
  });

  it("picks up an external edit, add or delete on the next call without invalidate()", () => {
    const knowledge = store();
    const first = knowledge.capture(content({ title: "会被外部改的一篇", evidence: "旧标记 CCC333 在证据里。" }));
    expect(knowledge.search({ query: "DDD444", limit: 5 }).hits).toHaveLength(0);

    // External edit of the rendered markdown (not through the tool).
    const absolute = join(knowledge.root, first.path as string);
    writeFileSync(absolute, readFileSync(absolute, "utf8").replace("CCC333", "DDD444"));
    const now = new Date();
    utimesSync(absolute, now, now);
    expect(knowledge.search({ query: "DDD444", limit: 5 }).hits).toHaveLength(1);
    expect(knowledge.search({ query: "CCC333", limit: 5 }).hits).toHaveLength(0);

    // External new document: seen immediately, no explicit re-walk.
    mkdirSync(join(knowledge.root, "docs", "case"), { recursive: true });
    writeFileSync(
      join(knowledge.root, "docs", "case", "20260101-external.md"),
      ["---", "title: 外部放进来的一篇", "kind: case", "status: draft", "date: 2026-01-01", "tags: []", "---", "", "外部正文 EXTERNALWORD。", ""].join("\n"),
    );
    expect(knowledge.list().map((document) => document.title)).toContain("外部放进来的一篇");
    expect(knowledge.search({ query: "EXTERNALWORD", limit: 5 }).hits).toHaveLength(1);

    // External delete: gone immediately.
    rmSync(absolute);
    expect(knowledge.list().map((document) => document.title)).not.toContain("会被外部改的一篇");
    expect(knowledge.search({ query: "DDD444", limit: 5 }).hits).toHaveLength(0);

    // invalidate() remains available and harmless.
    expect(() => knowledge.invalidate()).not.toThrow();
    expect(knowledge.list()).toHaveLength(1);
  });

  it("reads a second document back into the duplicate check and the index", () => {
    const knowledge = store();
    knowledge.capture(content({ title: "第一篇文档", evidence: "唯一标记 AAA111 在这篇里。" }));
    knowledge.capture(content({ title: "第二篇文档", evidence: "唯一标记 BBB222 在这篇里。" }));
    expect(knowledge.list().map((document) => document.title).sort()).toEqual(["第一篇文档", "第二篇文档"]);
    expect(readFileSync(join(knowledge.root, INDEX_FILE), "utf8")).toContain("第二篇文档");
    expect(knowledge.search({ query: "BBB222", limit: 5 }).hits).toHaveLength(1);
    expect(knowledge.search({ query: "AAA111", limit: 5 }).hits).toHaveLength(1);
  });

  it("stops listing a document it removed", () => {
    const knowledge = store();
    const first = knowledge.capture(content({ title: "删掉的一篇" }));
    knowledge.capture(content({ title: "留下的一篇" }));
    knowledge.remove(first.path as string);
    expect(knowledge.list().map((document) => document.title)).toEqual(["留下的一篇"]);
    expect(knowledge.search({ query: "删掉", limit: 5 }).hits).toHaveLength(0);
  });

  it("runs cancellation under the lock with a validated canonical path before deleting anything", () => {
    const knowledge = store();
    const path = String(knowledge.capture(content()).path);
    const absolute = join(knowledge.root, path);
    const calls: string[] = [];
    const beforeRemove = (canonical: string) => {
      calls.push(canonical);
      expect(existsSync(join(knowledge.root, ".lock"))).toBe(true);
      expect(existsSync(absolute)).toBe(true);
      expect(existsSync(recordPathFor(absolute))).toBe(true);
      throw new Error("queue unavailable");
    };
    expect(codeOf(() => knowledge.remove("docs/method/absent.md", beforeRemove))).toBe("not_found");
    expect(() => knowledge.remove(`./${path}`, beforeRemove)).toThrow("queue unavailable");
    expect(calls).toEqual([path]);
    expect(existsSync(recordPathFor(absolute))).toBe(true);
    expect(existsSync(absolute)).toBe(true);
    expect(existsSync(join(knowledge.root, ".lock"))).toBe(false);
  });

  it("removes a document with its attachments and rebuilds the index", () => {
    const knowledge = store();
    const kept = knowledge.capture(content());
    const removed = knowledge.capture(content({ title: "临时结论", attachments: [{ name: "a.txt", content: "x", purpose: "证据" }] }));
    const result = knowledge.remove(removed.path as string);
    expect(result.removed).toContain(removed.path);
    expect(result.total).toBe(1);
    expect(existsSync(join(knowledge.root, removed.path as string))).toBe(false);
    expect(existsSync(join(knowledge.root, (removed.path as string).replace(/\.md$/, "")))).toBe(false);
    expect(readFileSync(join(knowledge.root, "docs", "INDEX.md"), "utf8")).toContain(kept.path as string);
    expect(codeOf(() => knowledge.remove(removed.path as string))).toBe("not_found");
  });
});

describe("cross-process lock and multiple store instances", () => {
  it("cleans a stale lock and releases the lock even when a capture fails", () => {
    const knowledge = store();
    const lockPath = join(knowledge.root, ".lock");
    writeFileSync(lockPath, "stale");
    const old = new Date(Date.now() - 60_000);
    utimesSync(lockPath, old, old);
    const result = knowledge.capture(content({ title: "陈旧锁清理" }));
    expect(result.path).toMatch(/^docs\/method\//);
    expect(existsSync(lockPath)).toBe(false);

    // A failing write also releases the lock.
    knowledge.capture(content({ title: "锁释放测试" }));
    expect(codeOf(() => knowledge.capture(content({ title: "锁释放测试" })))).toBe("duplicate");
    expect(existsSync(lockPath)).toBe(false);
    expect(codeOf(() => knowledge.remove("docs/method/missing.md"))).toBe("not_found");
    expect(existsSync(lockPath)).toBe(false);
    knowledge.note({ label: "事实", content: "锁释放" });
    expect(existsSync(lockPath)).toBe(false);
    knowledge.rebuildIndex();
    expect(existsSync(lockPath)).toBe(false);
  });

  it("waits for a lock held by another process and proceeds once it is released", async () => {
    const knowledge = store();
    const lockPath = join(knowledge.root, ".lock");
    writeFileSync(lockPath, JSON.stringify({ pid: 999999, at: new Date().toISOString() }));
    const child = spawn(
      process.execPath,
      ["-e", `setTimeout(() => { try { require("node:fs").unlinkSync(${JSON.stringify(lockPath)}); } catch {} }, 180);`],
      { stdio: "ignore" },
    );
    const started = Date.now();
    const result = knowledge.capture(content({ title: "等锁释放的一篇" }));
    const elapsed = Date.now() - started;
    await new Promise<void>((resolve) => child.on("exit", () => resolve()));
    expect(result.path).toMatch(/^docs\/method\//);
    expect(elapsed).toBeGreaterThanOrEqual(120);
    expect(existsSync(lockPath)).toBe(false);
  });

  it("sees writes from another store instance immediately and keeps doc/record consistent", () => {
    const root = mkdtempSync(join(tmpdir(), "rdk-knowledge-shared-"));
    roots.push(root);
    const a = new KnowledgeStore(root);
    const b = new KnowledgeStore(root);
    const first = a.capture(content({ title: "多实例共享的一篇", steps: [], pitfalls: [], evidence: "证据日志。" }));
    expect(b.list().map((document) => document.title)).toEqual(["多实例共享的一篇"]);
    expect(b.search({ query: "多实例", limit: 5 }).hits).toHaveLength(1);
    // Duplicate detection works across instances.
    expect(codeOf(() => b.capture(content({ title: "多实例共享的一篇" })))).toBe("duplicate");

    // Two instances update the same document one after the other: the later
    // patch inherits what the earlier one wrote, and doc/record never disagree.
    a.capture(captureSchema.parse({ update: first.path, conclusion: "甲实例写下的结论足够长。" }));
    b.capture(captureSchema.parse({ update: first.path, status: "unverified" }));
    const doc = readFileSync(join(root, first.path as string), "utf8");
    const record = JSON.parse(readFileSync(recordPathFor(join(root, first.path as string)), "utf8"));
    expect(doc).toContain("甲实例写下的结论足够长。");
    expect(doc).toContain("status: unverified");
    expect(record.conclusion).toBe("甲实例写下的结论足够长。");
    expect(record.status).toBe("unverified");
    expect(a.list()[0].status).toBe("unverified");

    // Two instances adding different documents both land in the shared index.
    b.capture(content({ title: "乙实例新增的一篇", evidence: "乙证据。" }));
    a.capture(content({ title: "甲实例新增的一篇", evidence: "甲证据。" }));
    const index = readFileSync(join(root, "docs", "INDEX.md"), "utf8");
    expect(index).toContain("共 3 篇。");
    expect(b.list()).toHaveLength(3);
  });
});
