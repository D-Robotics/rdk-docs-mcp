import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { KnowledgeStore } from "./knowledge-store.js";
import { captureQuality } from "./knowledge-quality.js";

const TODAY = "2026-12-16";

function doc(overrides: Record<string, unknown> = {}) {
  return {
    status: "verified",
    conclusion: "结论足够长的一句话。",
    environment: ["RDK X5", "系统 3.0.0"],
    conditions: "",
    verified_scope: "核心已验证：已在本机复现。",
    steps: [],
    evidence: "",
    pitfalls: [],
    body: "## 命令与期望输出\n\n```sh\npython3 probe.py\n```\n\n期望输出：`probe ok`。",
    ...overrides,
  };
}

describe("capture quality self-check", () => {
  it("accepts concrete commands and declared template placeholders", () => {
    expect(captureQuality(doc(), { today: TODAY })).toBeUndefined();
    const declared = doc({
      body: [
        "## 命令与期望输出",
        "",
        "```sh",
        "python3 <script>",
        "```",
        "",
        "占位符：`<script>` = 待排查的脚本文件。",
      ].join("\n"),
    });
    expect(captureQuality(declared, { today: TODAY })).toBeUndefined();
  });

  it("flags undefined placeholders in shell commands, including steps and evidence", () => {
    const body = doc({
      body: "## 命令与期望输出\n\n```sh\ncd <task-dir> && python3 probe.py\n```\n",
    });
    expect(captureQuality(body, { today: TODAY })?.placeholders).toMatchObject({ tokens: ["<task-dir>"] });
    const steps = doc({
      steps: ["cd <workspace> && python3 probe.py"],
      body: "## 命令与期望输出\n\n不适用。",
    });
    expect(captureQuality(steps, { today: TODAY })?.placeholders?.tokens).toEqual(["<workspace>"]);
    const evidence = doc({
      evidence: "运行 `python3 <script>` 得到 30.3 fps。",
      body: "## 命令与期望输出\n\n不适用。",
    });
    expect(captureQuality(evidence, { today: TODAY })?.placeholders?.tokens).toEqual(["<script>"]);
  });

  it("does not treat C++ templates or HTML examples as command placeholders", () => {
    const cpp = doc({
      body: "## 命令与期望输出\n\n```cpp\nstd::vector<int> xs;\n```\n\n说明：`std::vector<int>` 只是类型。",
    });
    expect(captureQuality(cpp, { today: TODAY })).toBeUndefined();
  });

  it("warns only when an explicit date differs from today", () => {
    expect(captureQuality(doc(), { today: TODAY })?.date_warning).toBeUndefined();
    expect(captureQuality(doc(), { today: TODAY, suppliedDate: TODAY })?.date_warning).toBeUndefined();
    const wrong = captureQuality(doc(), { today: TODAY, suppliedDate: "2026-05-07" });
    expect(wrong?.date_warning).toContain("2026-05-07");
    expect(wrong?.date_warning).toContain("2026-12-16");
  });

  it("flags verified documents whose scope says the core was not reproduced", () => {
    const notReproduced = doc({
      verified_scope: "修复后已通过；但本机 dash 支持 local，未能本机复现原始报错本身。",
    });
    expect(captureQuality(notReproduced, { today: TODAY })?.status_scope_warning).toContain("status=unverified");
    const prefixed = doc({ verified_scope: "核心未验证：本机未能复现原始报错。" });
    expect(captureQuality(prefixed, { today: TODAY })?.status_scope_warning).toBeDefined();
    const ciOnly = doc({
      verified_scope: "本地修复后通过；未在真实 Ubuntu CI 镜像上跑过，未验证。",
    });
    expect(captureQuality(ciOnly, { today: TODAY })?.status_scope_warning).toBeDefined();
  });

  it("does not flag partial limitations or an explicitly verified core", () => {
    const coreVerified = doc({
      verified_scope: "核心已验证：已在本机复现并修复；未涉及真实相机硬件采集路径。",
    });
    expect(captureQuality(coreVerified, { today: TODAY })).toBeUndefined();
    const boldVerified = doc({
      verified_scope: "**核心已验证：** 已在本机复现；其他环境未验证。",
    });
    expect(captureQuality(boldVerified, { today: TODAY })).toBeUndefined();
    const partial = doc({
      verified_scope: "已实测复现核心问题并修复；其他语言的可变默认参数行为未验证，本文仅针对 Python。",
    });
    expect(captureQuality(partial, { today: TODAY })).toBeUndefined();
    const unverified = doc({
      status: "unverified",
      verified_scope: "核心未验证：本机未能复现原始报错。",
    });
    expect(captureQuality(unverified, { today: TODAY })).toBeUndefined();
  });

  it("flags bare generic environment entries but accepts versioned or descriptive ones", () => {
    expect(captureQuality(doc({ environment: ["macOS/Linux"] }), { today: TODAY })?.environment_warning).toContain("macOS/Linux");
    expect(captureQuality(doc({ environment: ["macOS"] }), { today: TODAY })?.environment_warning).toContain("macOS");
    expect(captureQuality(doc({ environment: ["macOS (Darwin)"] }), { today: TODAY })?.environment_warning).toContain("macOS (Darwin)");
    expect(captureQuality(doc({ environment: ["macOS (local, /bin/sh -> GNU bash 3.2.57)"] }), { today: TODAY })).toBeUndefined();
    expect(captureQuality(doc({ environment: ["macOS 14.5", "Python 3.12"] }), { today: TODAY })).toBeUndefined();
    expect(captureQuality(doc({ environment: ["Ubuntu CI runner /bin/sh -> dash", "RDK X5"] }), { today: TODAY })).toBeUndefined();
  });
});


function localToday(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

describe("quality on the capture receipt", () => {
  it("attaches self-check hints without blocking, and clears them after an update", () => {
    const root = mkdtempSync(join(tmpdir(), "rdk-quality-receipt-"));
    const store = new KnowledgeStore(root);
    try {
      const today = localToday();
      const created = store.capture({
        kind: "method",
        title: "质量自检回执测试",
        status: "verified",
        conclusion: "这是一个足够长的结论，用来测试质量自检回执。",
        environment: ["macOS/Linux"],
        verified_scope: "修复后通过；但本机未能复现原始报错。",
        steps: [],
        pitfalls: [],
        evidence: "",
        record_paths: [],
        tags: ["selftest"],
        body: "## 命令与期望输出\n\n```sh\ncd <task-dir> && python3 probe.py\n```\n",
        date: "2000-01-01",
      });
      expect(created.quality).toMatchObject({
        placeholders: { tokens: ["<task-dir>"] },
        date_warning: expect.stringContaining("2000-01-01"),
        status_scope_warning: expect.stringContaining("status=unverified"),
        environment_warning: expect.stringContaining("macOS/Linux"),
      });
      // Quality is a receipt hint only; it is neither stored nor part of the document.
      const record = readFileSync(join(root, "docs", "method", `${String(created.path).split("/").pop()!.replace(/\.md$/, "")}`, ".capture.json"), "utf8");
      expect(record).not.toContain('"quality":');

      const fixed = store.capture({
        update: created.path as string,
        status: "verified",
        date: today,
        environment: ["macOS 14.5", "Python 3.12"],
        verified_scope: "核心已验证：已在本机复现；未在真实 Ubuntu CI 上跑过。",
        body: "## 命令与期望输出\n\n```sh\npython3 probe.py\n```\n",
      });
      expect(fixed.quality).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps a clean capture receipt free of a quality key", () => {
    const root = mkdtempSync(join(tmpdir(), "rdk-quality-clean-"));
    const store = new KnowledgeStore(root);
    try {
      const created = store.capture({
        kind: "method",
        title: "干净回执测试",
        status: "verified",
        conclusion: "这是一个足够长的结论，用来测试干净的质量回执。",
        environment: ["RDK X5", "系统 3.0.0"],
        verified_scope: "核心已验证：已在本机复现。",
        steps: ["运行 `python3 probe.py`"],
        pitfalls: [],
        evidence: "日志 /data/logs/probe.log。",
        record_paths: ["/data/logs/probe.log"],
        tags: [],
        body: "## 命令与期望输出\n\n```sh\npython3 probe.py\n```\n",
      });
      expect(created.quality).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
