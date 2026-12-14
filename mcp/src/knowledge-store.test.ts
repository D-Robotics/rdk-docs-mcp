import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { KnowledgeStore, scanSecrets, slugify, INDEX_FILE } from "./knowledge-store.js";
import { KnowledgeError, captureSchema, type CaptureContent } from "./knowledge-types.js";

const roots: string[] = [];
function store(): KnowledgeStore {
  const root = mkdtempSync(join(tmpdir(), "rdk-knowledge-"));
  roots.push(root);
  return new KnowledgeStore(root);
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
    return error instanceof KnowledgeError ? error.code : `unexpected:${String(error)}`;
  }
  return "no-error";
}

describe("knowledge store", () => {
  it("reports the index path with forward slashes on every platform", () => {
    // The model passes this path back to get_knowledge; a Windows separator
    // would not resolve there.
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
    const document = readFileSync(join(knowledge.root, result.path as string), "utf8");
    expect(document.startsWith("---\ntitle: X5 相机掉帧的排查方法\nkind: method\nstatus: verified\n")).toBe(true);
    expect(document).toContain("tags: [x5, camera]");
    // The skeleton is the server's, in a fixed order, so a reader always
    // knows where the environment and the command are.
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
    // A missing step, pitfall or evidence is what decides whether the next
    // person can act on the document, so its absence is stated in the document
    // itself — and the receipt, the document and the upload all say the same.
    expect(document).toContain("> 未记录：步骤、坑、证据");
    expect(document).not.toContain("## 步骤");
    expect(document).not.toContain("## 坑");
    expect(result.missing).toEqual(["steps", "pitfalls", "evidence"]);
    expect(result.gaps.map((gap: { label: string }) => gap.label)).toEqual(["步骤", "坑", "证据"]);
    expect(result.gaps.map((gap: { key: string }) => gap.key)).toEqual(["steps", "pitfalls", "evidence"]);
    expect(result.gaps[0].how).toContain("body");
    expect(result.report).toContain("未记录 steps、pitfalls、evidence");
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

  it("requires a conclusion and an environment, and nothing else", () => {
    const minimal = {
      kind: "method",
      title: "最小可用的一篇",
      status: "draft",
      conclusion: "这条结论在下面的环境里成立。",
      environment: ["RDK X5"],
    };
    expect(captureSchema.parse(minimal)).toMatchObject({ steps: [], pitfalls: [], tags: [], attachments: [], record_paths: [], remove_attachments: [] });
    expect(() => captureSchema.parse({ ...minimal, conclusion: undefined })).toThrow();
    expect(() => captureSchema.parse({ ...minimal, environment: [] })).toThrow();
    expect(() => captureSchema.parse({ ...minimal, conclusion: "太短" })).toThrow();
    // A free-form body is a first-class field again, and the four new fields
    // are optional: an old caller that sends none of them still parses.
    expect(captureSchema.parse({ ...minimal, body: "自由正文" }).body).toBe("自由正文");
    expect(captureSchema.parse({ ...minimal, verified_scope: "A 已实测；B 未验证" }).verified_scope).toBe("A 已实测；B 未验证");
    // A key the server does not know is still refused rather than dropped.
    expect(() => captureSchema.parse({ ...minimal, author: "alice" })).toThrow();
  });

  it("refuses a duplicate title and replaces the document only through update", () => {
    const knowledge = store();
    const first = knowledge.capture(content());
    expect(codeOf(() => knowledge.capture(content({ status: "unverified" })))).toBe("duplicate");
    const updated = knowledge.capture(content({ status: "unverified", update: first.path as string }));
    expect(updated.updated).toBe(true);
    expect(updated.total).toBe(1);
    expect(readFileSync(join(knowledge.root, first.path as string), "utf8")).toContain("status: unverified");
  });

  it("refuses credentials in any field but accepts placeholders and prose", () => {
    const knowledge = store();
    const secret = "复现步骤：先把 token: ghp_abcdefghijklmnopqrstuvwxyz1234 写进配置，再跑一次采集。";
    expect(codeOf(() => knowledge.capture(content({ conclusion: secret })))).toBe("secret_detected");
    expect(codeOf(() => knowledge.capture(content({ steps: [secret] })))).toBe("secret_detected");
    expect(codeOf(() => knowledge.capture(content({ pitfalls: [secret] })))).toBe("secret_detected");
    expect(codeOf(() => knowledge.capture(content({ environment: ["token: ghp_abcdefghijklmnopqrstuvwxyz1234"] })))).toBe("secret_detected");
    expect(codeOf(() => knowledge.capture(content({ conclusion: "复现步骤：先把 token: <your-token> 写进配置，再跑一次采集。" })))).toBe("no-error");
    expect(codeOf(() => knowledge.capture(content({ title: "私钥泄露排查", conclusion: "日志里出现了 -----BEGIN RSA PRIVATE KEY----- 开头的一段。" })))).toBe("secret_detected");
    expect(scanSecrets("api_key = AKIAIOSFODNN7EXAMPLE").map((finding) => finding.type)).toContain("aws_access_key");
    expect(scanSecrets("password: changeme1234")).toEqual([]);
    expect(scanSecrets("token 过期后需要重新登录")).toEqual([]);
  });

  it("rejects content the server cannot own", () => {
    const knowledge = store();
    expect(codeOf(() => knowledge.capture(content({ title: "A", conclusion: "---\ntitle: x\n---\n正文在这里写清楚" })))).toBe("invalid_document");
    expect(codeOf(() => knowledge.capture(content({ title: "B", evidence: "结论先说：这样跑。\n\n## 附件\n\n无" })))).toBe("invalid_document");
    // The body belongs to the caller, the front matter and the 附件 table do not.
    expect(codeOf(() => knowledge.capture(content({ title: "C", body: "---\ntitle: x\n---\n正文在这里写清楚" })))).toBe("invalid_document");
    expect(codeOf(() => knowledge.capture(content({ title: "D", body: "正文先说结论。\n\n## 附件\n\n无" })))).toBe("invalid_document");
    expect(codeOf(() => knowledge.capture(content({ title: "E", kind: "tool", steps: [], pitfalls: [], evidence: undefined })))).toBe("invalid_document");
    expect(codeOf(() => knowledge.capture(content({ title: "F", kind: "tool", steps: ["```sh\ntool --run\n```"] })))).toBe("no-error");
    // A fenced block in the body is runnable source for a tool document too.
    expect(codeOf(() => knowledge.capture(content({ title: "G", kind: "tool", steps: [], pitfalls: [], evidence: undefined, body: "```sh\ntool --run\n```" })))).toBe("no-error");
  });

  it("downgrades a verified document instead of refusing it", () => {
    const knowledge = store();
    // A gap must never cost the document: verified with nothing behind it is
    // written as unverified, and the receipt says why.
    const thin = knowledge.capture(content({ title: "没有证据的一篇", steps: [], pitfalls: [], evidence: undefined }));
    expect(thin.status).toBe("unverified");
    expect(thin.status_downgraded).toEqual({ from: "verified", to: "unverified", reason: "no_evidence" });
    expect(readFileSync(join(knowledge.root, thin.path as string), "utf8")).toContain("status: unverified");
    expect(readFileSync(join(knowledge.root, INDEX_FILE), "utf8")).toContain("| unverified |");
    expect(thin.report).toContain("状态已从 verified 降为 unverified（无证据）");

    // A marker in the fields says the author has not verified it either.
    const marked = knowledge.capture(content({ title: "带标记的一篇", conclusion: "结论：先测 [待验证] 的那条路径，条件是 X5 3.0.0。" }));
    expect(marked.status).toBe("unverified");
    expect(marked.status_downgraded).toEqual({ from: "verified", to: "unverified", reason: "marker" });

    const missing = knowledge.capture(content({ title: "缺环境值的一篇", environment: ["RDK X5", "[补：] 内核版本"] }));
    expect(missing.status_downgraded).toEqual({ from: "verified", to: "unverified", reason: "marker" });

    // Declaring an unverified path is what verified_scope is for: it is not a
    // marker and never downgrades.
    const scoped = knowledge.capture(content({ title: "声明范围的一篇", verified_scope: "A 路径已实测；B 路径未验证，仅按文档推断。" }));
    expect(scoped.status).toBe("verified");
    expect(scoped.status_downgraded).toBeUndefined();

    // A fenced block in the body is something to check against, so it counts.
    const coded = knowledge.capture(content({ title: "正文带命令的一篇", steps: [], pitfalls: [], evidence: undefined, body: FULL_BODY }));
    expect(coded.status).toBe("verified");
    expect(coded.status_downgraded).toBeUndefined();
  });

  it("keeps every write inside the root", () => {
    const knowledge = store();
    expect(codeOf(() => knowledge.capture(content({ attachments: [{ name: "../escape.sh", content: "x", purpose: "越界" }] })))).toBe("invalid_input");
    expect(codeOf(() => knowledge.read("../../etc/passwd"))).toBe("invalid_input");
    expect(codeOf(() => knowledge.remove("docs/../INDEX.md"))).toBe("invalid_input");
    expect(codeOf(() => knowledge.read("/etc/passwd"))).toBe("invalid_input");
    expect(codeOf(() => knowledge.capture(content({ update: "docs/case/missing.md" })))).toBe("not_found");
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
    expect(knowledge.search({ query: "hrt_model_exec", limit: 5 }).hits[0].snippet).toContain("hrt_model_exec");
    expect(knowledge.search({ query: "完全不相关的词", limit: 5 }).hits).toHaveLength(0);
  });

  it("appends notes and isolates sessions", () => {
    const knowledge = store();
    const first = knowledge.note({ label: "事实", content: "v4l2-ctl 输出 30fps，条件 X5 3.0.0，日志 /data/logs/camera.log" });
    expect(first.path).toBe("CAPTURE.md");
    knowledge.note({ label: "坑", content: "先插相机再上电会枚举失败" });
    const log = readFileSync(join(knowledge.root, "CAPTURE.md"), "utf8");
    expect(log).toContain("[事实]");
    expect(log).toContain("[坑]");
    const scoped = knowledge.note({ label: "待验证", content: "换 SDK 版本后可能恢复", session: "s-42", topic: "camera" });
    expect(scoped.path).toMatch(/^CAPTURE\/\d{8}-\d{6}_camera-[a-z0-9]+_s-42\.md$/);
    expect(existsSync(join(knowledge.root, scoped.path as string))).toBe(true);
  });

  it("removes a document with its attachments and rebuilds the index", () => {
    const knowledge = store();
    const kept = knowledge.capture(content());
    const removed = knowledge.capture(content({ title: "临时结论", attachments: [{ name: "a.txt", content: "x", purpose: "证据" }] }));
    const result = knowledge.remove(removed.path as string);
    expect(result.removed).toContain(removed.path);
    expect(result.total).toBe(1);
    expect(existsSync(join(knowledge.root, removed.path as string))).toBe(false);
    expect(readFileSync(join(knowledge.root, "docs", "INDEX.md"), "utf8")).toContain(kept.path as string);
    expect(codeOf(() => knowledge.remove(removed.path as string))).toBe("not_found");
  });

  it("derives a stable, collision-resistant file stem from the title", () => {
    expect(slugify("X5 相机掉帧")).toMatch(/^x5-[a-f0-9]{6}$/);
    expect(slugify("X5 相机掉帧")).toBe(slugify("x5 相机掉帧！"));
    expect(slugify("纯中文标题")).toMatch(/^note-[a-f0-9]{6}$/);
    expect(slugify("纯中文标题")).not.toBe(slugify("另一个纯中文标题"));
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
    // The caller's headings, table and fenced block survive byte for byte: no
    // renumbering, no flattening into a list.
    expect(document).toContain(FULL_BODY);
    expect(document).toContain("| 现象 | 先看 | 走哪条 |");
    expect(document).toContain("```sh\nv4l2-ctl --stream-mmap\n```");
    expect([...document.matchAll(/^## (.+)$/gm)].map((match) => match[1])).toEqual([
      "结论", "环境", "适用条件", "状态与验证范围", "步骤", "证据", "坑", "判定顺序", "原始记录", "附件",
    ]);
    expect(document).toContain("## 状态与验证范围\n\n采集侧已实测；推理侧未验证。");
    expect(document).toContain("## 原始记录\n\n- CAPTURE.md\n- /data/logs/camera.log");
    expect(document.indexOf("## 坑")).toBeLessThan(document.indexOf("## 判定顺序"));
    expect(document.indexOf("## 判定顺序")).toBeLessThan(document.indexOf("## 原始记录"));
    // The synonym 判定顺序 counts as 决策与判定顺序; the five sections this body
    // has no heading for are named, and the fields are already there.
    expect(result.gaps.map((gap: { label: string }) => gap.label)).toEqual(SECTION_LABELS.slice(1));
    expect(result.missing).toBeUndefined();
    expect(document).toContain(`> 未记录：${SECTION_LABELS.slice(1).join("、")}`);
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

  it("names the same gaps in the document, the receipt and the upload", () => {
    const knowledge = store();
    const thin = knowledge.capture(
      content({
        title: "有缺口的一篇",
        steps: [],
        pitfalls: [],
        evidence: undefined,
        body: "## 现象\n\n掉帧。\n\n## 处理\n\n换线。",
      }),
    );
    // The eight items of the full-document spec: two fields and six sections.
    expect(thin.gaps.map((gap: { label: string }) => gap.label)).toEqual(["验证范围", "原始记录", ...SECTION_LABELS]);
    expect(thin.gaps.every((gap: { how: string }) => gap.how.length > 0)).toBe(true);
    const line = `> 未记录：验证范围、原始记录、${SECTION_LABELS.join("、")}`;
    const stored = readFileSync(join(knowledge.root, thin.path as string), "utf8");
    expect(stored).toContain(line);
    expect(knowledge.documentForUpload(thin.path as string).body).toContain(line);

    const full = knowledge.capture(
      content({
        title: "无缺口的一篇",
        body: COMPLETE_BODY,
        verified_scope: "采集侧已实测。",
        record_paths: ["CAPTURE.md"],
      }),
    );
    expect(full.gaps).toEqual([]);
    const fullDocument = readFileSync(join(knowledge.root, full.path as string), "utf8");
    expect(fullDocument).not.toContain("未记录");
    expect(knowledge.documentForUpload(full.path as string).body).not.toContain("未记录");
  });

  it("counts a section by its heading, accepts the synonyms and honours 不适用", () => {
    const knowledge = store();
    const result = knowledge.capture(
      content({
        title: "同义词与不适用",
        body: [
          "## 何时用哪条",
          "",
          "先看 A，再看 B。",
          "",
          "## 命令与判据",
          "",
          "```sh",
          "probe --run",
          "```",
          "",
          "## 常见误判",
          "",
          "把 B 当成 A。",
          "",
          "## 注意事项",
          "",
          "不照做会读错数。",
          "",
          "## 局限与边界",
          "",
          "换板子不成立。",
          "",
          "## 排错",
          "",
          "本文不涉及。",
        ].join("\n"),
        verified_scope: "A 已实测。",
        record_paths: ["CAPTURE.md"],
      }),
    );
    // Every section is present under a synonym, and a section that says 不适用
    // is satisfied rather than reported for ever.
    expect(result.gaps).toEqual([]);
    // A word inside a fenced block is not a heading.
    const commented = knowledge.capture(
      content({
        title: "代码块里的注释",
        body: ["## 决策与判定顺序", "", "```sh", "# 故障速查", "probe --run", "```"].join("\n"),
        verified_scope: "A 已实测。",
        record_paths: ["CAPTURE.md"],
      }),
    );
    expect(commented.gaps.map((gap: { label: string }) => gap.label)).toEqual(SECTION_LABELS.slice(1));
  });

  it("counts the markers the body still carries", () => {
    const knowledge = store();
    const marked = knowledge.capture(
      content({
        title: "正文还带着补字标记",
        body: `${COMPLETE_BODY}\n\n内核版本 [补：]，另一处 [补：]。`,
        verified_scope: "A 已实测。",
        record_paths: ["CAPTURE.md"],
      }),
    );
    expect(marked.body_gaps).toBe(2);
    const clean = knowledge.capture(
      content({ title: "正文没有标记", body: COMPLETE_BODY, verified_scope: "A 已实测。", record_paths: ["CAPTURE.md"] }),
    );
    expect(clean.body_gaps).toBeUndefined();
  });

  it("refuses a credential in the body or the scope statement", () => {
    const knowledge = store();
    const secret = "部署脚本里写了 api_key: Ab3dEf5gHi7jKl9M2 这一行。";
    expect(codeOf(() => knowledge.capture(content({ title: "正文含凭证", body: `## 部署\n\n${secret}` })))).toBe("secret_detected");
    expect(codeOf(() => knowledge.capture(content({ title: "范围含凭证", verified_scope: secret })))).toBe("secret_detected");
    expect(codeOf(() => knowledge.capture(content({ title: "记录路径含凭证", record_paths: [secret] })))).toBe("secret_detected");
  });

  it("reads notes, reports them in the receipt and never folds them into a document", () => {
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
    expect(result.notes.paths).toContain("CAPTURE.md");
    expect(result.notes.paths).toContain(scoped.path as string);
    expect(result.notes.entries).toBe(2);
    // Notes are material, never text the server splices into a document.
    const document = readFileSync(join(knowledge.root, result.path as string), "utf8");
    expect(document).not.toContain("XYZNOTE");
    expect(document).not.toContain("XYZNOTE2");
    // Notes are not indexed and cannot be deleted.
    expect(knowledge.search({ query: "XYZNOTE", limit: 5 }).hits).toHaveLength(0);
    expect(codeOf(() => knowledge.remove("CAPTURE.md"))).toBe("invalid_input");
    expect(codeOf(() => knowledge.remove(scoped.path as string))).toBe("invalid_input");
    expect(existsSync(join(knowledge.root, "CAPTURE.md"))).toBe(true);
  });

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
    expect(updated.report).toContain("保留旧附件 old.log");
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
    expect(trashed.report).toContain("已移入 .trash old.log");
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

  it("reads and updates documents written by earlier versions", () => {
    const knowledge = store();
    const legacyPath = "docs/case/20260101-legacy-note-a1b2c3.md";
    mkdirSync(join(knowledge.root, "docs", "case", "20260101-legacy-note-a1b2c3"), { recursive: true });
    writeFileSync(join(knowledge.root, "docs", "case", "20260101-legacy-note-a1b2c3", "keep.txt"), "legacy attachment\n");
    writeFileSync(
      join(knowledge.root, legacyPath),
      [
        "---",
        "title: 旧版自由正文",
        "kind: case",
        "status: unverified",
        "date: 2026-01-01",
        "tags: [legacy]",
        "---",
        "",
        "这篇是 0.5.x 写下的自由正文，带自己的小标题。",
        "",
        "## 附件",
        "",
        "1. `keep.txt` — 旧附件",
        "",
      ].join("\n"),
    );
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

    // Replacing it keeps what was already archived beside it.
    const updated = knowledge.capture(
      content({ kind: "case", title: "旧版自由正文", status: "unverified", update: legacyPath, steps: [], pitfalls: [], evidence: undefined }),
    );
    expect(updated.updated).toBe(true);
    expect(updated.attachments_kept).toEqual(["docs/case/20260101-legacy-note-a1b2c3/keep.txt"]);
    expect(readFileSync(join(knowledge.root, legacyPath), "utf8")).toContain("1. `keep.txt` — 旧附件");
  });
});

describe("the library index stays correct while staying cheap", () => {
  it("reads a second document back into the duplicate check and the index", () => {
    const knowledge = store();
    knowledge.capture(content({ title: "第一篇文档", evidence: "唯一标记 AAA111 在这篇里。" }));
    knowledge.capture(content({ title: "第二篇文档", evidence: "唯一标记 BBB222 在这篇里。" }));
    expect(knowledge.list().map((document) => document.title).sort()).toEqual(["第一篇文档", "第二篇文档"]);
    expect(readFileSync(join(knowledge.root, INDEX_FILE), "utf8")).toContain("第二篇文档");
    // The second document is searchable, not just a file on disk.
    expect(knowledge.search({ query: "BBB222", limit: 5 }).hits).toHaveLength(1);
    expect(knowledge.search({ query: "AAA111", limit: 5 }).hits).toHaveLength(1);
  });

  it("picks up an edit made outside the tool and an explicit re-walk", () => {
    const knowledge = store();
    const first = knowledge.capture(content({ title: "会被外部改的一篇", evidence: "旧标记 CCC333 在正文里。" }));
    expect(knowledge.search({ query: "DDD444", limit: 5 }).hits).toHaveLength(0);

    const absolute = join(knowledge.root, first.path as string);
    writeFileSync(absolute, readFileSync(absolute, "utf8").replace("CCC333", "DDD444"));
    // Same inode, new mtime: the signature check is what catches it.
    const now = new Date();
    utimesSync(absolute, now, now);
    expect(knowledge.search({ query: "DDD444", limit: 5 }).hits).toHaveLength(1);

    // A file dropped in from outside needs an explicit walk, by design: the tool
    // may not assume it is the only writer, but it may not rescan on every call.
    mkdirSync(join(knowledge.root, "docs", "case"), { recursive: true });
    writeFileSync(
      join(knowledge.root, "docs", "case", "20260101-external.md"),
      ["---", "title: 外部放进来的一篇", "kind: case", "status: draft", "date: 2026-01-01", "tags: []", "---", "", "正文。", ""].join("\n"),
    );
    knowledge.invalidate();
    expect(knowledge.list().map((document) => document.title)).toContain("外部放进来的一篇");
  });

  it("stops listing a document it removed", () => {
    const knowledge = store();
    const first = knowledge.capture(content({ title: "删掉的一篇" }));
    knowledge.capture(content({ title: "留下的一篇" }));
    knowledge.remove(first.path as string);
    expect(knowledge.list().map((document) => document.title)).toEqual(["留下的一篇"]);
    expect(knowledge.search({ query: "删掉", limit: 5 }).hits).toHaveLength(0);
  });
});
