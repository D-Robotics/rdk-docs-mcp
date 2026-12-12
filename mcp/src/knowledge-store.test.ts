import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { KnowledgeStore, scanSecrets, slugify, INDEX_FILE } from "./knowledge-store.js";
import { KnowledgeError, type CaptureContent } from "./knowledge-types.js";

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
    body: "先确认是采集侧还是推理侧掉帧：用 `hrt_model_exec` 前后各打一次时间戳，条件是 X5 3.0.0、1080p30。命令：`v4l2-ctl --stream-mmap`。原始日志落在 /data/logs/camera.log。",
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

  it("writes server-owned front matter, the 附件 section, attachments and the index", () => {
    const knowledge = store();
    const result = knowledge.capture(
      content({ attachments: [{ name: "probe.sh", content: "#!/bin/sh\necho probe\n", purpose: "复现脚本" }] }),
    );
    expect(result.path).toMatch(/^docs\/method\/\d{8}-[a-z0-9-]+\.md$/);
    const document = readFileSync(join(knowledge.root, result.path as string), "utf8");
    expect(document.startsWith("---\ntitle: X5 相机掉帧的排查方法\nkind: method\nstatus: verified\n")).toBe(true);
    expect(document).toContain("tags: [x5, camera]");
    expect(document.trimEnd().endsWith("## 附件\n\n1. `probe.sh` — 复现脚本")).toBe(true);
    const stem = (result.path as string).replace(/^docs\/method\//, "").replace(/\.md$/, "");
    expect(existsSync(join(knowledge.root, "docs", "method", stem, "probe.sh"))).toBe(true);
    const index = readFileSync(join(knowledge.root, "docs", "INDEX.md"), "utf8");
    expect(index).toContain("共 1 篇。");
    expect(index).toContain(`[${result.path}](method/${stem}.md)`);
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

  it("refuses credentials but accepts placeholders and prose", () => {
    const knowledge = store();
    expect(codeOf(() => knowledge.capture(content({ body: "复现步骤：先把 token: ghp_abcdefghijklmnopqrstuvwxyz1234 写进配置，再跑一次采集，条件是 X5 3.0.0，命令 v4l2-ctl，日志在 /data/logs。" })))).toBe("secret_detected");
    expect(codeOf(() => knowledge.capture(content({ body: "复现步骤：先把 token: <your-token> 写进配置，再跑一次采集，条件是 X5 3.0.0，命令 v4l2-ctl，日志在 /data/logs。" })))).toBe("no-error");
    expect(codeOf(() => knowledge.capture(content({ title: "私钥泄露排查", body: "日志里出现了 -----BEGIN RSA PRIVATE KEY----- 开头的一段，条件是 X5 3.0.0，命令 journalctl，日志在 /data/logs。" })))).toBe("secret_detected");
    expect(scanSecrets("api_key = AKIAIOSFODNN7EXAMPLE").map((finding) => finding.type)).toContain("aws_access_key");
    expect(scanSecrets("password: changeme1234")).toEqual([]);
    expect(scanSecrets("token 过期后需要重新登录")).toEqual([]);
  });

  it("rejects a body the server cannot own", () => {
    const knowledge = store();
    expect(codeOf(() => knowledge.capture(content({ body: "---\ntitle: x\n---\n正文" })))).toBe("invalid_document");
    expect(codeOf(() => knowledge.capture(content({ body: "结论先说：这样跑。\n\n## 附件\n\n无" })))).toBe("invalid_document");
    expect(codeOf(() => knowledge.capture(content({ body: "太短" })))).toBe("invalid_document");
    expect(codeOf(() => knowledge.capture(content({ body: "结论：先测 [待验证] 的那条路径，条件 X5 3.0.0，命令 v4l2-ctl，日志在 /data/logs/camera.log。" })))).toBe("invalid_document");
    expect(codeOf(() => knowledge.capture(content({ kind: "tool", body: "这个工具直接跑就行，条件是 X5 3.0.0，命令是 tool --run，日志在 /data/logs/tool.log。" })))).toBe("invalid_document");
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
        body: "现象是串口停在 u-boot 提示符。条件是 S100 1.2.0，命令是 minicom，日志在 /data/logs/boot.log。",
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
