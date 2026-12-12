import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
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
    // A missing step or pitfall is what decides whether the next person can
    // act on the document, so its absence is stated in the document itself.
    expect(document).toContain("> 未记录：步骤、坑");
    expect(document).not.toContain("## 步骤");
    expect(document).not.toContain("## 坑");
    expect(result.missing).toEqual(["steps", "pitfalls", "evidence"]);
    expect(result.report).toContain("未记录 steps、pitfalls、evidence");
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
    expect(captureSchema.parse(minimal)).toMatchObject({ steps: [], pitfalls: [], tags: [], attachments: [] });
    expect(() => captureSchema.parse({ ...minimal, conclusion: undefined })).toThrow();
    expect(() => captureSchema.parse({ ...minimal, environment: [] })).toThrow();
    expect(() => captureSchema.parse({ ...minimal, conclusion: "太短" })).toThrow();
    // The old free-form body is gone: a caller that still sends it is told so
    // rather than having it silently dropped.
    expect(() => captureSchema.parse({ ...minimal, body: "自由正文" })).toThrow();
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
    expect(codeOf(() => knowledge.capture(content({ conclusion: "---\ntitle: x\n---\n正文在这里写清楚" })))).toBe("invalid_document");
    expect(codeOf(() => knowledge.capture(content({ evidence: "结论先说：这样跑。\n\n## 附件\n\n无" })))).toBe("invalid_document");
    expect(codeOf(() => knowledge.capture(content({ conclusion: "结论：先测 [待验证] 的那条路径，条件是 X5 3.0.0。" })))).toBe("invalid_document");
    expect(codeOf(() => knowledge.capture(content({ kind: "tool", steps: [], pitfalls: [], evidence: undefined })))).toBe("invalid_document");
    expect(codeOf(() => knowledge.capture(content({ kind: "tool", steps: ["```sh\ntool --run\n```"] })))).toBe("no-error");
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
});
