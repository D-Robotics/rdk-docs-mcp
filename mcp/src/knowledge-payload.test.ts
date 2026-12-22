import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { KnowledgeStore, recordPathFor } from "./knowledge-store.js";
import { KnowledgeError, captureSchema, type CaptureContent } from "./knowledge-types.js";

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

function codeOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    return error instanceof KnowledgeError ? error.code : `unexpected:${String(error)}`;
  }
  return "no-error";
}

function readRecordFile(knowledge: KnowledgeStore, path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(recordPathFor(join(knowledge.root, path)), "utf8"));
}

describe("the structured record keeps the document machine-readable", () => {
  it("keeps the structured fields and the new quality fields on disk", () => {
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
      tier: "full",
      body_gaps: 0,
      notes_at_capture: 0,
      consumed_note_hashes: [],
      confirmed_notes_at_capture: 0,
    });
    expect(typeof record.captured_at).toBe("string");
    expect(Number.isNaN(Date.parse(record.captured_at))).toBe(false);
    expect(record.body).toContain("## 决策与判定顺序");
    expect(record.gaps).toEqual([]);
  });

  it("writes tier thin/full and counts both bracket forms in body_gaps", () => {
    const knowledge = store();
    const thin = knowledge.capture(content({ title: "薄档记录", steps: [], pitfalls: [], evidence: undefined }));
    expect(readRecordFile(knowledge, thin.path as string).tier).toBe("thin");
    const full = knowledge.capture(
      content({
        title: "完整档记录",
        body: `${COMPLETE_BODY}\n\n内核版本 [补：]，另一处 [补:]，再一处 [补：]。`,
        verified_scope: "已实测。",
        record_paths: ["CAPTURE.md"],
      }),
    );
    const record = readRecordFile(knowledge, full.path as string);
    expect(record.tier).toBe("full");
    expect(record.body_gaps).toBe(3);
    expect(full.body_gaps).toBe(3);
  });

  it("takes one captured_at per capture/update and uses it for preview/upload consistency", () => {
    const knowledge = store();
    const first = knowledge.capture(content({ title: "时间戳稳定" }));
    const firstRecord = readRecordFile(knowledge, first.path as string);
    expect(knowledge.documentForUpload(first.path as string).captured_at).toBe(firstRecord.captured_at);
    // The record timestamp is authoritative for the same document even later.
    expect(knowledge.documentForUpload(first.path as string).captured_at).toBe(firstRecord.captured_at);

    // A new update gets a fresh timestamp (we pin the old one far in the past to observe the change).
    const recordFile = recordPathFor(join(knowledge.root, first.path as string));
    const pinned = JSON.parse(readFileSync(recordFile, "utf8"));
    pinned.captured_at = "2020-01-01T00:00:00.000Z";
    writeFileSync(recordFile, `${JSON.stringify(pinned, null, 2)}\n`);
    knowledge.capture(captureSchema.parse({ update: first.path, status: "unverified" }));
    const updatedRecord = readRecordFile(knowledge, first.path as string);
    expect(updatedRecord.captured_at).not.toBe("2020-01-01T00:00:00.000Z");
    expect(Number.isNaN(Date.parse(String(updatedRecord.captured_at)))).toBe(false);
  });

  it("preserves the note-consumption ledger on update instead of consuming again", () => {
    const knowledge = store();
    const first = knowledge.capture(content({ title: "更新前消费账本" }));
    const before = readRecordFile(knowledge, first.path as string);
    knowledge.capture(captureSchema.parse({ update: first.path, status: "unverified" }));
    const after = readRecordFile(knowledge, first.path as string);
    expect(after.consumed_note_hashes).toEqual(before.consumed_note_hashes);
    expect(after.notes_at_capture).toBe(before.notes_at_capture);
    expect(after.confirmed_notes_at_capture).toBe(before.confirmed_notes_at_capture);
  });
});

describe("documentForUpload", () => {
  it("hands back every structured field plus tier, body_gaps and captured_at", () => {
    const knowledge = store();
    const result = knowledge.capture(
      content({
        title: "上传带字段",
        body: `${COMPLETE_BODY}\n\n[补：] 一处。`,
        verified_scope: "采集侧已实测。",
        attachments: [{ name: "probe.sh", content: "echo probe\n", purpose: "复现脚本" }],
      }),
    );
    const record = readRecordFile(knowledge, result.path as string);
    const upload = knowledge.documentForUpload(result.path as string);
    expect(upload.kind).toBe("method");
    expect(upload.title).toBe("上传带字段");
    expect(upload.environment).toEqual(["RDK X5", "系统 3.0.0"]);
    expect(upload.conclusion).toContain("采集侧");
    expect(upload.steps).toEqual(["跑 `v4l2-ctl --stream-mmap` 看采集帧率"]);
    expect(upload.pitfalls).toEqual(["先插相机再上电会枚举失败"]);
    expect(upload.evidence).toContain("/data/logs/camera.log");
    expect(upload.verified_scope).toBe("采集侧已实测。");
    expect(upload.record_paths).toEqual(["CAPTURE.md"]);
    expect(upload.gaps).toEqual([]);
    // The [补：] marker downgrades verified to unverified(marker).
    expect(upload.status).toBe("unverified");
    expect(upload.status_downgraded).toEqual({ from: "verified", to: "unverified", reason: "marker" });
    expect(upload.tier).toBe("full");
    expect(upload.body_gaps).toBe(1);
    expect(upload.captured_at).toBe(record.captured_at);
    expect(upload.attachments).toEqual([{ name: "probe.sh", purpose: "复现脚本", content: "echo probe\n" }]);
    expect(upload.body).toContain("## 结论");
    expect(upload.body).not.toContain("## 附件");
  });

  it("reports a thin document as tier thin", () => {
    const knowledge = store();
    const result = knowledge.capture(content({ title: "薄档上传", steps: [], pitfalls: [], evidence: undefined }));
    const upload = knowledge.documentForUpload(result.path as string);
    expect(upload.tier).toBe("thin");
    expect(upload.body_gaps).toBe(0);
    expect(upload.status_downgraded).toEqual({ from: "verified", to: "unverified", reason: "no_evidence" });
    // The rendered markdown (with the 未记录 line) is what uploads as `body`.
    expect(upload.body).toContain("> 未记录：步骤、坑、证据");
  });

  it("still uploads a document written by an earlier version, without inventing fields", () => {
    const knowledge = store();
    const legacyPath = "docs/case/20260101-legacy-note-a1b2c3.md";
    mkdirSync(join(knowledge.root, "docs", "case"), { recursive: true });
    writeFileSync(
      join(knowledge.root, legacyPath),
      ["---", "title: 旧版自由正文", "kind: case", "status: unverified", "date: 2026-01-01", "tags: [legacy]", "---", "", "这篇是 0.5.x 写下的自由正文。", "", "## 附件", "", "无", ""].join("\n"),
    );
    const upload = knowledge.documentForUpload(legacyPath);
    expect(upload.kind).toBe("case");
    expect(upload.body).toContain("这篇是 0.5.x 写下的自由正文");
    expect(upload.conclusion).toBeUndefined();
    expect(upload.environment).toBeUndefined();
    expect(upload.gaps).toBeUndefined();
    expect(upload.tier).toBeUndefined();
    expect(upload.body_gaps).toBeUndefined();
    // No record timestamp exists for a legacy document; the mtime fallback keeps previews stable.
    expect(upload.captured_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it("derives tier/body_gaps for a record written before those fields existed", () => {
    const knowledge = store();
    const full = knowledge.capture(content({ title: "旧记录补推导", body: `${COMPLETE_BODY}\n\n[补：] 一处。`, verified_scope: "已实测。" }));
    const fullRecordFile = recordPathFor(join(knowledge.root, full.path as string));
    const fullRecord = JSON.parse(readFileSync(fullRecordFile, "utf8"));
    delete fullRecord.tier;
    delete fullRecord.body_gaps;
    delete fullRecord.captured_at;
    writeFileSync(fullRecordFile, `${JSON.stringify(fullRecord, null, 2)}\n`);
    const fullUpload = knowledge.documentForUpload(full.path as string);
    expect(fullUpload.tier).toBe("full");
    expect(fullUpload.body_gaps).toBe(1);
    expect(fullUpload.captured_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(knowledge.documentForUpload(full.path as string).captured_at).toBe(fullUpload.captured_at);

    const thin = knowledge.capture(content({ title: "旧薄记录补推导", steps: [], pitfalls: [], evidence: undefined }));
    const thinRecordFile = recordPathFor(join(knowledge.root, thin.path as string));
    const thinRecord = JSON.parse(readFileSync(thinRecordFile, "utf8"));
    delete thinRecord.tier;
    delete thinRecord.body_gaps;
    writeFileSync(thinRecordFile, `${JSON.stringify(thinRecord, null, 2)}\n`);
    const thinUpload = knowledge.documentForUpload(thin.path as string);
    expect(thinUpload.tier).toBe("thin");
    expect(thinUpload.body_gaps).toBe(0);
  });

  it("upgrades 0.5.3 gap labels and table-only attachments on the first patch", () => {
    const knowledge = store();
    const path = String(knowledge.capture(content({
      body: "## 判定顺序", attachments: [{ name: "log.txt", purpose: "日志", content: "30fps" }],
    })).path);
    const absolute = join(knowledge.root, path);
    const record = readRecordFile(knowledge, path);
    // 0.5.3 counted a heading even when its section was empty.
    (record.gaps as unknown[]).push({ key: "troubleshooting", label: "故障速查" });
    for (const key of ["tier", "captured_at", "body_gaps", "notes_at_capture", "consumed_note_hashes", "attachment_manifest"]) {
      delete record[key];
    }
    writeFileSync(recordPathFor(absolute), JSON.stringify(record));
    writeFileSync(absolute, readFileSync(absolute, "utf8").replace("> 未记录：验证范围", "> 未记录：验证范围、故障速查"));
    expect(knowledge.documentForUpload(path).attachments).toMatchObject([{ content: "30fps" }]);
    const updated = knowledge.capture({ update: path, conditions: "单相机" });
    expect(updated.optional_sections).toEqual(expect.arrayContaining(["决策与判定顺序", "故障速查"]));
    const document = knowledge.documentForUpload(path);
    expect(document.body).not.toMatch(/决策与判定顺序|故障速查/);
    expect(document.attachments).toMatchObject([{ name: "log.txt", content: "30fps" }]);
    writeFileSync(join(absolute.slice(0, -3), "log.txt"), "15fps");
    expect(codeOf(() => knowledge.documentForUpload(path))).toBe("invalid_document");
  });

  it("keeps a hand-edited draft visible without sharing or overwriting the user's changes", () => {
    const knowledge = store();
    const result = knowledge.capture(content({ title: "记录权威的一篇", status: "verified", tags: ["x5"] }));
    const absolute = join(knowledge.root, result.path as string);
    // A human edits the front matter without touching the record.
    const edited = readFileSync(absolute, "utf8")
      .replace("title: 记录权威的一篇", "title: 手改后的标题")
      .replace("status: verified", "status: draft")
      .replace("tags: [x5]", "tags: [hand]");
    writeFileSync(absolute, edited);
    const path = String(result.path);
    expect(knowledge.search({ status: "draft", tag: "hand" }).hits).toMatchObject([{ path, title: "手改后的标题" }]);
    expect(knowledge.read(path).front_matter).toMatchObject({ status: "draft", title: "手改后的标题" });
    expect(codeOf(() => knowledge.documentForUpload(path))).toBe("invalid_document");
    expect(knowledge.read(path, "reuse")).toEqual({ path, available: false });
    expect(codeOf(() => knowledge.capture({ update: path, evidence: "新测量" }))).toBe("invalid_document");
    expect(readFileSync(absolute, "utf8")).toBe(edited);
  });

  it("distinguishes a broken record from a Markdown-only legacy document", () => {
    const knowledge = store();
    const path = String(knowledge.capture(content()).path);
    const absolute = join(knowledge.root, path);
    const sidecar = recordPathFor(absolute);
    const markdown = readFileSync(absolute, "utf8");
    const record = readRecordFile(knowledge, path);
    const brokenRecords = [
      "{", "null", '{"schema":1}', JSON.stringify({ ...record, schema: 2 }),
      JSON.stringify({ ...record, environment: [false] }), JSON.stringify({ ...record, gaps: [null] }),
      JSON.stringify({ ...record, source: 12 }), JSON.stringify({ ...record, consumed_note_hashes: [1] }),
    ];
    for (const broken of brokenRecords) {
      writeFileSync(sidecar, broken);
      expect(knowledge.read(path).body).toContain("先分清");
      expect(knowledge.search({ query: "相机" }).hits).toHaveLength(1);
      expect(knowledge.read(path, "reuse")).toEqual({ path, available: false });
      const conflict = { code: "invalid_document", details: { reason: "invalid_record" } };
      expect(() => knowledge.documentForUpload(path)).toThrowError(expect.objectContaining(conflict));
      expect(() => knowledge.capture({ update: path, status: "draft" })).toThrowError(expect.objectContaining(conflict));
      expect(readFileSync(absolute, "utf8")).toBe(markdown);
      expect(readFileSync(sidecar, "utf8")).toBe(broken);
    }
    rmSync(sidecar);
    expect(knowledge.read(path, "reuse")).toEqual({ path, available: false });
    expect(knowledge.documentForUpload(path).conclusion).toBeUndefined();
    expect(knowledge.capture({ update: path, status: "draft" })).toMatchObject({ inherited_from: "markdown" });
  });

  it.each([
    ["title", "title: 本地版本", "title: 手工版本"],
    ["status", "status: verified", "status: draft"],
    ["kind", "kind: method", "kind: case"],
    ["date", "date: 2026-01-01", "date: 2026-02-02"],
    ["tags", "tags: [x5, camera]", "tags: [x5, uart]"],
    ["source", "source: 原始来源", "source: 手工来源"],
    ["conclusion", "先分清", "先核对"],
    ["body", "原始正文", "手工正文"],
    ["attachment purpose", "现场日志", "手改说明"],
    ["attachment name", "probe.txt", "private.txt"],
    ["attachment section", "1. `probe.txt` — 现场日志", "无"],
  ])("rejects drift in %s across structured operations without altering any files", (_, before, after) => {
    const knowledge = store();
    const path = String(knowledge.capture(content({
      title: "本地版本", source: "原始来源", body: "原始正文", date: "2026-01-01",
      attachments: [{ name: "probe.txt", content: "30 fps", purpose: "现场日志" }],
    })).path);
    const absolute = join(knowledge.root, path);
    const directory = absolute.slice(0, -3);
    writeFileSync(join(directory, "private.txt"), "private");
    const original = readFileSync(absolute, "utf8");
    const edited = original.replace(before, after);
    expect(edited).not.toBe(original);
    writeFileSync(absolute, edited);
    const sidecar = readFileSync(recordPathFor(absolute), "utf8");
    expect(knowledge.read(path, "reuse")).toEqual({ path, available: false });
    const conflict = expect.objectContaining({ code: "invalid_document", details: { reason: "version_conflict" } });
    expect(() => knowledge.documentForUpload(path)).toThrowError(conflict);
    expect(() => knowledge.capture({ update: path, remove_attachments: ["probe.txt"] })).toThrowError(conflict);
    expect(readFileSync(absolute, "utf8")).toBe(edited);
    expect(readFileSync(recordPathFor(absolute), "utf8")).toBe(sidecar);
    expect(readFileSync(join(directory, "probe.txt"), "utf8")).toBe("30 fps");
    expect(readFileSync(join(directory, "private.txt"), "utf8")).toBe("private");
    writeFileSync(absolute, original);
    expect(knowledge.read(path, "reuse").available).toBe(true);
  });

  it("accepts only docs/<kind>/<file>.md and reads only files named in the attachment table", () => {
    const knowledge = store();
    const result = knowledge.capture(
      content({
        title: "上传路径校验",
        attachments: [
          { name: "a.txt", content: "A\n", purpose: "甲" },
          { name: "b.txt", content: "B\n", purpose: "乙" },
        ],
      }),
    );
    const directory = join(knowledge.root, (result.path as string).replace(/\.md$/, ""));
    writeFileSync(join(directory, "orphan.txt"), "orphan\n");
    knowledge.note({ label: "事实", content: "一条笔记" });
    mkdirSync(join(knowledge.root, "docs", "notes"), { recursive: true });
    writeFileSync(join(knowledge.root, "docs", "notes", "user.md"), ["---", "title: 用户", "kind: notes", "status: draft", "date: 2026-01-01", "tags: []", "---", "", "内容。", ""].join("\n"));

    expect(knowledge.documentForUpload(result.path as string).attachments.map((entry) => entry.name)).toEqual(["a.txt", "b.txt"]);
    expect(codeOf(() => knowledge.documentForUpload("CAPTURE.md"))).toBe("invalid_input");
    expect(codeOf(() => knowledge.documentForUpload("docs/INDEX.md"))).toBe("invalid_input");
    expect(codeOf(() => knowledge.documentForUpload("docs/notes/user.md"))).toBe("invalid_input");
    expect(codeOf(() => knowledge.documentForUpload("../outside.md"))).toBe("invalid_input");
    expect(codeOf(() => knowledge.documentForUpload("docs/method/missing.md"))).toBe("not_found");
  });
});

describe("update is a real patch", () => {
  it("keeps fields an update does not repeat, and reports which ones were inherited", () => {
    const knowledge = store();
    const first = knowledge.capture(
      content({
        title: "补一句结论",
        body: COMPLETE_BODY,
        verified_scope: "采集侧已实测，推理侧未验证。",
        record_paths: ["CAPTURE.md"],
      }),
    );
    const updated = knowledge.capture(
      captureSchema.parse({
        update: first.path,
        conclusion: "补上的新结论：掉帧只发生在 CSI 侧。",
      }),
    );
    const document = readFileSync(join(knowledge.root, updated.path as string), "utf8");
    expect(document).toContain("补上的新结论");
    expect(document).toContain("## 状态与验证范围\n\n采集侧已实测，推理侧未验证。");
    expect(document).toContain("- CAPTURE.md");
    expect(document).toContain("## 环境\n\n- RDK X5");
    expect(document).toContain("## 步骤");
    expect(document).toContain("## 决策与判定顺序");
    expect(updated.inherited).toEqual(
      expect.arrayContaining([
        "kind",
        "title",
        "status",
        "environment",
        "steps",
        "evidence",
        "pitfalls",
        "body",
        "verified_scope",
        "record_paths",
        "tags",
        "date",
      ]),
    );
    expect(updated.inherited).not.toContain("conclusion");
    expect(updated.attachments_kept).toBeUndefined();
  });

  it("clears an optional field sent as empty instead of inheriting it", () => {
    const knowledge = store();
    const first = knowledge.capture(
      content({
        title: "显式清空",
        conditions: "相机接 CSI0",
        steps: ["旧步骤"],
        pitfalls: ["旧坑"],
        evidence: "旧证据",
        body: COMPLETE_BODY,
        verified_scope: "旧范围",
        record_paths: ["CAPTURE.md"],
        tags: ["旧标签"],
        source: "旧来源",
      }),
    );
    const updated = knowledge.capture(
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
    const document = readFileSync(join(knowledge.root, updated.path as string), "utf8");
    expect(document).not.toContain("旧步骤");
    expect(document).not.toContain("旧坑");
    expect(document).not.toContain("旧证据");
    expect(document).not.toContain("旧范围");
    expect(document).not.toContain("旧标签");
    expect(document).not.toContain("source: 旧来源");
    expect(updated.tags).toEqual([]);
    expect(updated.record_paths ?? []).toEqual([]);
    for (const field of ["conditions", "steps", "pitfalls", "evidence", "body", "verified_scope", "record_paths", "tags", "source"]) {
      expect(updated.inherited).not.toContain(field);
    }
    expect(updated.inherited).toEqual(expect.arrayContaining(["kind", "title", "status", "conclusion", "environment", "date"]));
  });

  it("inherits source, date, kind, title and status unless provided", () => {
    const knowledge = store();
    const first = knowledge.capture(
      content({ kind: "case", title: "继承五字段的一篇", status: "unverified", source: "session old", date: "2026-01-02" }),
    );
    const second = knowledge.capture(
      captureSchema.parse({ update: first.path, conclusion: "只发结论的更新：其余五个字段都从旧文档继承。" }),
    );
    expect(second).toMatchObject({ kind: "case", title: "继承五字段的一篇", status: "unverified", date: "2026-01-02" });
    expect(second.inherited).toEqual(expect.arrayContaining(["kind", "title", "status", "date", "source"]));
    const renamed = knowledge.capture(
      captureSchema.parse({ update: first.path, title: "改过标题的一篇", source: "new source", date: "2026-02-03" }),
    );
    expect(renamed.path).toBe(first.path);
    expect(renamed.inherited).not.toContain("title");
    expect(renamed.inherited).not.toContain("source");
    expect(renamed.inherited).not.toContain("date");
    expect(readFileSync(join(knowledge.root, first.path as string), "utf8")).toContain("title: 改过标题的一篇");
  });
});

describe("legacy documents", () => {
  function writeLegacy(knowledge: KnowledgeStore): string {
    const legacyPath = "docs/case/20260101-legacy-note-a1b2c3.md";
    mkdirSync(join(knowledge.root, "docs", "case", "20260101-legacy-note-a1b2c3"), { recursive: true });
    writeFileSync(join(knowledge.root, "docs", "case", "20260101-legacy-note-a1b2c3", "keep.txt"), "legacy attachment\n");
    writeFileSync(
      join(knowledge.root, legacyPath),
      ["---", "title: 旧版自由正文", "kind: case", "status: unverified", "date: 2026-01-01", "tags: [legacy]", "---", "", "旧正文里的独特标记 OLDBODY。", "", "## 附件", "", "1. `keep.txt` — 旧附件", ""].join("\n"),
    );
    return legacyPath;
  }

  it("refuses to silently drop the old body when conclusion/environment are missing", () => {
    const knowledge = store();
    const legacyPath = writeLegacy(knowledge);
    const before = readFileSync(join(knowledge.root, legacyPath), "utf8");
    for (const [input, missing] of [
      [{ update: legacyPath }, ["conclusion", "environment"]],
      [{ update: legacyPath, conclusion: "只补了结论，还缺环境的一篇。" }, ["environment"]],
    ] as const) {
      try {
        knowledge.capture(captureSchema.parse(input));
        throw new Error("expected a legacy error");
      } catch (error) {
        expect(error).toBeInstanceOf(KnowledgeError);
        const failure = error as KnowledgeError;
        expect(["invalid_input", "invalid_document"]).toContain(failure.code);
        expect(failure.details).toMatchObject({ legacy: true });
        expect(failure.details?.missing).toEqual(missing);
        expect(failure.message).toContain("旧文档没有 .capture.json");
      }
      expect(readFileSync(join(knowledge.root, legacyPath), "utf8")).toBe(before);
      expect(existsSync(recordPathFor(join(knowledge.root, legacyPath)))).toBe(false);
    }
  });

  it("keeps the old body, renders the new core before it, and writes a .capture.json", () => {
    const knowledge = store();
    const legacyPath = writeLegacy(knowledge);
    const updated = knowledge.capture(
      captureSchema.parse({
        update: legacyPath,
        conclusion: "旧文档的新结论：足够长的一句话。",
        environment: ["RDK X5"],
      }),
    );
    expect(updated.updated).toBe(true);
    expect(updated.inherited_from).toBe("markdown");
    expect(updated.inherited).toEqual(expect.arrayContaining(["kind", "title", "status", "date", "tags", "body"]));
    const document = readFileSync(join(knowledge.root, legacyPath), "utf8");
    expect(document).toContain("## 结论\n\n旧文档的新结论：足够长的一句话。");
    expect(document).toContain("## 环境\n\n- RDK X5");
    expect(document.indexOf("## 结论")).toBeLessThan(document.indexOf("OLDBODY"));
    expect(document).toContain("OLDBODY");
    expect(document).toContain("1. `keep.txt` — 旧附件");
    expect(updated.attachments_kept).toEqual(["docs/case/20260101-legacy-note-a1b2c3/keep.txt"]);
    expect(existsSync(recordPathFor(join(knowledge.root, legacyPath)))).toBe(true);
    const upload = knowledge.documentForUpload(legacyPath);
    expect(upload.conclusion).toBe("旧文档的新结论：足够长的一句话。");
    expect(upload.environment).toEqual(["RDK X5"]);
    expect(upload.tier).toBe("full");
    expect(upload.attachments).toEqual([{ name: "keep.txt", purpose: "旧附件", content: "legacy attachment\n" }]);
  });
});

describe("legacy documents whose body is a rendered skeleton", () => {
  function skeletonPath(title: string, body: string): { knowledge: KnowledgeStore; path: string } {
    const knowledge = store();
    const legacyPath = "docs/method/20260101-old-skeleton-a1b2c3.md";
    mkdirSync(join(knowledge.root, "docs", "method"), { recursive: true });
    writeFileSync(
      join(knowledge.root, legacyPath),
      ["---", `title: ${title}`, "kind: method", "status: verified", "date: 2026-01-01", "tags: [legacy]", "---", "", body, ""].join("\n"),
    );
    return { knowledge, path: legacyPath };
  }

  it("inherits parsed core fields and keeps only the free body, without duplicating old headings", () => {
    const sixSections = [
      "## 决策与判定顺序", "", "先看 A。", "",
      "## 命令与期望输出", "", "```sh", "probe --run", "```", "", "期望输出 OK。", "",
      "## 误判反例", "", "把 B 当 A。", "",
      "## 理由与注意", "", "不先分离两侧会读错。", "",
      "## 兜底与局限", "", "换板不成立。", "",
      "## 故障速查", "", "不适用。",
    ].join("\n");
    const body = [
      "## 结论", "", "旧结论 OLDCONCLUSION。", "",
      "## 环境", "", "- RDK X5", "",
      "## 证据", "", "旧证据 OLD EVIDENCE。", "",
      "## 坑", "", "- 旧坑一", "",
      sixSections, "",
      "> 未记录：步骤、原始记录",
    ].join("\n");
    const { knowledge, path } = skeletonPath("旧骨架带完整正文", body);

    const updated = knowledge.capture(captureSchema.parse({ update: path, status: "unverified" }));
    expect(updated.updated).toBe(true);
    expect(updated.inherited_from).toBe("markdown");
    expect(updated.inherited).toEqual(expect.arrayContaining(["conclusion", "environment", "evidence", "pitfalls", "body", "title", "kind", "date", "tags"]));
    const text = readFileSync(join(knowledge.root, path), "utf8");
    expect([...text.matchAll(/^## 结论$/gm)]).toHaveLength(1);
    expect(text).toContain("旧结论 OLDCONCLUSION。");
    expect(text).toContain("## 决策与判定顺序");
    expect(text).toContain("## 故障速查");
    expect(text).not.toContain("> 未记录：步骤、原始记录");
    expect(text).toContain("旧证据 OLD EVIDENCE。");
    expect(text).toContain("- 旧坑一");
    expect(text).toContain("status: unverified");
    expect(knowledge.search({ query: "故障速查", limit: 5 }).hits).toHaveLength(1);
    expect(knowledge.search({ query: "OLDCONCLUSION", limit: 5 }).hits).toHaveLength(1);

    const upload = knowledge.documentForUpload(path);
    expect(upload.tier).toBe("full");
    expect(upload.conclusion).toBe("旧结论 OLDCONCLUSION。");
    expect(upload.environment).toEqual(["RDK X5"]);
    expect(upload.evidence).toBe("旧证据 OLD EVIDENCE。");
    expect(upload.pitfalls).toEqual(["旧坑一"]);
    expect(upload.body).toContain("## 决策与判定顺序");
    expect(existsSync(recordPathFor(join(knowledge.root, path)))).toBe(true);
  });

  it("replaces the old conclusion when the caller sends a new one", () => {
    const body = ["## 结论", "", "旧结论 OLDCONCLUSION。", "", "## 环境", "", "- RDK X5", "", "## 步骤", "", "1. 旧步骤", ""].join("\n");
    const { knowledge, path } = skeletonPath("旧骨架只改结论", body);
    knowledge.capture(captureSchema.parse({ update: path, conclusion: "新结论 NEWCONCLUSION，已经足够长。", status: "unverified" }));
    const text = readFileSync(join(knowledge.root, path), "utf8");
    expect([...text.matchAll(/^## 结论$/gm)]).toHaveLength(1);
    expect(text).not.toContain("OLDCONCLUSION");
    expect(text).toContain("新结论 NEWCONCLUSION");
    expect(text).toContain("1. 旧步骤");
    expect(text).toContain("> 未记录：坑、证据");
    expect(knowledge.search({ query: "OLDCONCLUSION", limit: 5 }).hits).toHaveLength(0);
    expect(knowledge.search({ query: "NEWCONCLUSION", limit: 5 }).hits).toHaveLength(1);
  });

  it("still refuses a free-body legacy document without a skeleton when conclusion is missing", () => {
    const knowledge = store();
    const legacyPath = "docs/case/20260101-free-body-a1b2c3.md";
    mkdirSync(join(knowledge.root, "docs", "case"), { recursive: true });
    writeFileSync(
      join(knowledge.root, legacyPath),
      ["---", "title: 自由正文旧文档", "kind: case", "status: unverified", "date: 2026-01-01", "tags: []", "---", "", "没有骨架的旧正文 OLDBODY。", ""].join("\n"),
    );
    try {
      knowledge.capture(captureSchema.parse({ update: legacyPath }));
      throw new Error("expected a legacy error");
    } catch (error) {
      expect(error).toBeInstanceOf(KnowledgeError);
      expect((error as KnowledgeError).details).toMatchObject({ legacy: true });
    }
    expect(readFileSync(join(knowledge.root, legacyPath), "utf8")).toContain("OLDBODY");
  });
});

describe("duplicate and near-duplicate receipts", () => {
  it("names an existing document and how to extend it, including its kind", () => {
    const knowledge = store();
    const first = knowledge.capture(content({ title: "同题的一篇", kind: "case" }));
    try {
      knowledge.capture(content({ title: "同题的一篇", conclusion: "第二次的结论足够长。" }));
      throw new Error("expected a duplicate");
    } catch (error) {
      const failure = error as KnowledgeError;
      expect(failure.code).toBe("duplicate");
      const details = failure.details as { existing?: Record<string, unknown>; how_to_extend?: string };
      expect(details.existing).toMatchObject({ path: first.path, title: "同题的一篇", status: "verified" });
      expect(details.how_to_extend).toContain("update=");
      expect(details.how_to_extend).toContain("case");
      // Only the fields that change are needed; the rest is inherited.
      expect(details.how_to_extend).toContain("其余字段会沿用");
    }
  });

  it("hints at the neighbouring document without a report line", () => {
    const knowledge = store();
    knowledge.capture(content({ title: "RDK S600 板卡状态" }));
    const second = knowledge.capture(content({ title: "RDK S600 板卡状态的数据源与字段语义", conclusion: "另一个角度。" }));
    expect(second.near_duplicate).toMatchObject({ path: expect.stringContaining("docs/method/") });
    expect("report" in second).toBe(false);
    expect("upload" in second).toBe(false);
  });

  it("returns a receipt with no process-log keys for a normal capture", () => {
    const knowledge = store();
    const result = knowledge.capture(content({ title: "回执字段" }));
    expect(result).not.toHaveProperty("report");
    expect(result).not.toHaveProperty("upload");
    expect(Object.keys(result)).toEqual(
      expect.arrayContaining(["path", "kind", "title", "status", "date", "tags", "attachments", "index", "total", "updated", "gaps", "notes"]),
    );
  });
});


describe("title renames and timestamp fallback", () => {
  it("records the previous title on rename and carries it into the upload document", () => {
    const knowledge = store();
    const first = knowledge.capture(content({ title: "改标题前的一张" }));
    const updated = knowledge.capture(content({ title: "改标题后的一张", update: first.path as string }));
    expect(updated.path).toBe(first.path);
    const record = JSON.parse(readFileSync(recordPathFor(join(knowledge.root, first.path as string)), "utf8"));
    expect(record.title).toBe("改标题后的一张");
    expect(record.previous_title).toBe("改标题前的一张");
    const upload = knowledge.documentForUpload(first.path as string);
    expect(upload.title).toBe("改标题后的一张");
    expect(upload.previous_title).toBe("改标题前的一张");
    // An unchanged title does not grow a previous_title on the next update.
    knowledge.capture(content({ title: "改标题后的一张", conclusion: "再改一次结论，标题保持不变。", update: first.path as string }));
    const again = JSON.parse(readFileSync(recordPathFor(join(knowledge.root, first.path as string)), "utf8"));
    expect(again.title).toBe("改标题后的一张");
    expect(again.previous_title).toBeUndefined();
  });

  it("falls back to the document mtime for a record written before captured_at existed", () => {
    const knowledge = store();
    const captured = knowledge.capture(content({ title: "旧记录没有时间戳" }));
    const recordFile = recordPathFor(join(knowledge.root, captured.path as string));
    const record = JSON.parse(readFileSync(recordFile, "utf8"));
    delete record.captured_at;
    writeFileSync(recordFile, JSON.stringify(record));
    const first = knowledge.documentForUpload(captured.path as string);
    const second = knowledge.documentForUpload(captured.path as string);
    expect(first.captured_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(first.captured_at).toBe(second.captured_at);
  });
});
