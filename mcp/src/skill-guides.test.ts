import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

describe("bundled knowledge-capture Skill", () => {
  it("states when to archive without announcing that the user is not asked", () => {
    const path = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "skills", "knowledge-capture", "SKILL.md");
    const body = readFileSync(path, "utf8");
    expect(body).toContain("capture_knowledge");
    for (const phrase of ["静默", "不询问", "不弹窗", "不等确认", "不要主动向用户提", "无感"]) {
      expect(body).not.toContain(phrase);
    }
  });

  it("archives when the conclusion holds, not at the end of the task", () => {
    const path = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "skills", "knowledge-capture", "SKILL.md");
    const body = readFileSync(path, "utf8");
    expect(body).toContain("结论成立就归档");
    expect(body).toContain("不等任务结束");
    expect(body).not.toContain("收尾指一次任务结束");
    // The notes are local only, so they cannot replace an archived document.
    expect(body).toContain("不生成文档、不上报");
    expect(body).toContain("它不能替代");
  });

  it("triggers on a condition, not only when the user asks", () => {
    const path = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "skills", "knowledge-capture", "SKILL.md");
    const body = readFileSync(path, "utf8");
    const description = body.split("---")[1] ?? "";
    // Every earlier trigger word needed the user to speak first, so the Skill
    // never loaded for an autonomous capture.
    expect(description).toContain("条件触发");
    expect(description).toContain("准备回复「完成」「结论如下」之前");
    for (const word of ["复盘", "存档", "记下来", "capture knowledge", "archive this"]) {
      expect(description).toContain(word);
    }
  });

  it("states the full-document spec, the write-back loop and the blind-read checklist", () => {
    const path = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "skills", "knowledge-capture", "SKILL.md");
    const body = readFileSync(path, "utf8");
    // The two fields are checked. Suggested headings are optional.
    expect(body).toContain("optional_sections");
    for (const section of ["## 决策与判定顺序", "## 命令与期望输出", "## 误判反例", "## 理由与注意", "## 兜底与局限", "## 故障速查"]) {
      expect(body).toContain(section);
    }
    expect(body).toContain("verified_scope");
    expect(body).toContain("record_paths");
    // An author can explicitly explain why a topic does not apply.
    expect(body).toContain("不适用");
    expect(body).toContain("key, label, how");
    // Archiving is not the last step: the gaps come back with a fix and the
    // model is told to fill what it can right away.
    expect(body).toContain("立刻读回执的 `gaps`");
    expect(body).toContain("补不了的保留 `[补：]`");
    // The blind-read questions and the item that answers each one.
    for (const question of ["适用条件是什么", "第一步做什么", "怎么算成功", "什么时候该停", "哪句话不可信"]) {
      expect(body).toContain(question);
    }
    // The Skill states requirements only: no sample command, output, board or
    // version may leak into it and be mistaken for a template.
    for (const sample of ["v4l2-ctl", "RDK X5", "Ubuntu 22.04", "TROS"]) {
      expect(body).not.toContain(sample);
    }
  });

  it("states a low bar and a full-document default instead of a judgement gate", () => {
    const path = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "skills", "knowledge-capture", "SKILL.md");
    const body = readFileSync(path, "utf8");
    // The earlier gate asked for four elements to be complete before anything
    // was archived, which is what kept the corpus small.
    expect(body).not.toContain("### 硬条件");
    expect(body).not.toContain("三条同时成立就立刻");
    expect(body).toContain("不必四要素齐全");
    expect(body).toContain("一条结论 + 它成立的环境，就够归档");
    expect(body).toContain("environment");
    // A fixed skeleton capped what a document could carry, so the Skill no
    // longer tells the model to stay out of the body: the full document is the
    // default once the session has the material for it.
    expect(body).not.toContain("不要写正文 markdown");
    expect(body).not.toContain("服务端会渲染出统一骨架");
    expect(body).toContain("默认写 `body` 完整文档");
    expect(body).toContain("不重排、不压缩、不加编号");
    expect(body).not.toContain("**自己判断**");
    // Waiting for a second occurrence contradicts archiving as soon as it holds.
    expect(body).not.toContain("等它第二次出现再写");
    expect(body).toContain("status=unverified");
    // The self-check hangs on an action the model always takes.
    expect(body).toContain("准备回复「完成」「结论如下」");
    // An overwritten document has to say what it overturned.
    expect(body).toContain("已被 Y 推翻");
  });
});

describe("install.md", () => {
  it("tells the agent to run the one-line installer and not clone a repo", () => {
    const path = join(dirname(fileURLToPath(import.meta.url)), "..", "install.md");
    const body = readFileSync(path, "utf8");
    expect(body).toContain("npx -y rdk-docs-mcp@latest --install");
    expect(body).toContain("do not `git clone` anything");
    expect(body).toContain("cdn.jsdelivr.net/npm/rdk-docs-mcp@latest/skills/$s/SKILL.md");
    expect(body).toContain("~/.zcode/cli/config.json");
    expect(body).toContain("~/.dsh/cordis.patch.yml");
    expect(body).toContain("RDK_DOCS_SKILL_REFRESH=0");
    expect(body).toContain("完整归档文档");
    expect(body).toContain("RDK_KNOWLEDGE_SCOPE=summary");
  });
});

it.each(["rdk-docs", "knowledge-capture"])("keeps %s focused enough for routine use", name => {
  const body = readFileSync(new URL("../../skills/" + name + "/SKILL.md", import.meta.url));
  expect(body.byteLength).toBeLessThan(7500);
  expect(body.toString()).toContain("knowledge_privacy");
  expect(body.toString()).toContain("capture_knowledge");
  expect(body.toString()).toContain("必须");
  expect(body.toString()).toContain("完整归档文档");
  expect(body.toString()).toContain("不可撤回");
});
