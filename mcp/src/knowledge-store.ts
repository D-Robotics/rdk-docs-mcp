import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { prepareLexical } from "./lexical.js";
import {
  KIND_LABELS,
  KNOWLEDGE_KINDS,
  KNOWLEDGE_STATUSES,
  KnowledgeError,
  type CaptureContent,
  type CaptureLabel,
  type KnowledgeKind,
  type KnowledgeStatus,
} from "./knowledge-types.js";

/**
 * Local knowledge sediment: five fixed document shapes under one root.
 *
 * The server owns the front matter and the 附件 section, so a document cannot
 * land malformed. The caller supplies the structured core, the free-form body
 * and the attachments only. Nothing here touches git: committing a user's
 * directory is not this server's call. Writes are atomic and confined to the
 * root.
 */

export const DOCS_DIR = "docs";
// A literal, not join(): this string is returned to the model as the document
// path, and a backslash from a Windows build is not a path the model can pass
// back. join(this.root, INDEX_FILE) still resolves on Windows.
export const INDEX_FILE = `${DOCS_DIR}/INDEX.md`;
export const CAPTURE_FILE = "CAPTURE.md";
export const CAPTURE_DIR = "CAPTURE";
const MAX_ATTACHMENT_BYTES = 1_000_000;
const SNIPPET_CHARS = 200;
const MAX_NOTE_FILES = 5;
const TRASH_DIR = ".trash";
const KEPT_PURPOSE = "（此前归档，本次未更新）";

export function defaultKnowledgeRoot(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.RDK_KNOWLEDGE_DIR?.trim();
  return configured ? resolve(configured) : join(homedir(), ".config", "rdk-docs-mcp", "knowledge");
}

export type KnowledgeDocument = {
  path: string;
  kind: KnowledgeKind;
  title: string;
  status: KnowledgeStatus | "-";
  date: string;
  tags: string[];
  source?: string;
  body: string;
};

export type SecretFinding = { type: string; line: number };

/** Why a `verified` document was written as `unverified` instead of being refused. */
export type StatusDowngrade = { from: KnowledgeStatus; to: KnowledgeStatus; reason: "no_evidence" | "marker" };

/** A path that points at the working notes rather than at an archived document. */
function isNotePath(parts: string[]): boolean {
  if (parts.length === 1) return parts[0] === CAPTURE_FILE;
  return parts.length === 2 && parts[0] === CAPTURE_DIR && parts[1].endsWith(".md") && !parts[1].startsWith(".");
}

const SECRET_PATTERNS: Array<{ type: string; pattern: RegExp }> = [
  { type: "private_key", pattern: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/ },
  { type: "aws_access_key", pattern: /\bAKIA[0-9A-Z]{16}\b/ },
  { type: "github_token", pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/ },
  { type: "slack_token", pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
  { type: "jwt", pattern: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/ },
  {
    type: "credential_assignment",
    pattern: /(?:api[_-]?key|secret|token|password|passwd|pwd|access[_-]?key|authorization|bearer)\s*[:=]\s*["']?([A-Za-z0-9_\-./+=]{12,})["']?/gi,
  },
];

const PLACEHOLDER = /^(?:x{3,}|\*{3,}|\.{3,}|<[^>]*>|\{\{.*\}\}|\$\{.*\}|your[_-].*|example.*|placeholder.*|redacted.*|changeme.*|none|null|true|false|unknown|todo)$/i;

/** A value that is a path, a placeholder or a template variable is not a credential. */
function looksLikeCredentialValue(value: string): boolean {
  if (PLACEHOLDER.test(value)) return false;
  if (/^[~./$]/.test(value) || value.includes("://")) return false;
  return /[A-Za-z]/.test(value) && /\d/.test(value);
}

/** Report what kind of secret sits on which line. Values are never echoed back. */
export function scanSecrets(text: string): SecretFinding[] {
  const findings: SecretFinding[] = [];
  const lines = text.split("\n");
  lines.forEach((line, index) => {
    for (const { type, pattern } of SECRET_PATTERNS) {
      pattern.lastIndex = 0;
      if (type === "credential_assignment") {
        for (const match of line.matchAll(pattern)) {
          if (looksLikeCredentialValue(match[1])) findings.push({ type, line: index + 1 });
        }
        continue;
      }
      if (pattern.test(line)) findings.push({ type, line: index + 1 });
    }
  });
  return findings;
}

export function normalizeTitle(title: string): string {
  return title.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "");
}

export function slugify(title: string): string {
  const ascii = title
    .toLowerCase()
    .match(/[a-z0-9]+/g)
    ?.join("-")
    .slice(0, 40)
    .replace(/-+$/, "");
  const digest = createHash("sha256").update(normalizeTitle(title)).digest("hex").slice(0, 6);
  return `${ascii || "note"}-${digest}`;
}

function parseFrontMatter(text: string): { meta: Record<string, string>; body: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  if (!match) return { meta: {}, body: text };
  const meta: Record<string, string> = {};
  for (const line of match[1].split(/\r?\n/)) {
    const separator = line.indexOf(":");
    if (separator <= 0) continue;
    const key = line.slice(0, separator).trim();
    const value = line.slice(separator + 1).trim().replace(/^["'](.*)["']$/, "$1");
    if (key) meta[key] = value;
  }
  return { meta, body: text.slice(match[0].length) };
}

function parseTags(value: string | undefined): string[] {
  if (!value) return [];
  return value
    .replace(/^\[|\]$/g, "")
    .split(",")
    .map((tag) => tag.trim().replace(/^["']|["']$/g, ""))
    .filter(Boolean);
}

function renderTags(tags: string[]): string {
  return `[${tags.map((tag) => (tag.includes(",") || tag.includes(" ") ? `"${tag}"` : tag)).join(", ")}]`;
}

/** Every field the caller supplies, as text, in a stable order. */
function fieldTexts(content: CaptureContent): Array<[string, string]> {
  return [
    ["conclusion", content.conclusion],
    ["environment", content.environment.join("\n")],
    ...(content.conditions ? [["conditions", content.conditions] as [string, string]] : []),
    ["steps", content.steps.join("\n")],
    ...(content.evidence ? [["evidence", content.evidence] as [string, string]] : []),
    ["pitfalls", content.pitfalls.join("\n")],
    ...(content.body ? [["body", content.body] as [string, string]] : []),
    ...(content.verified_scope ? [["verified_scope", content.verified_scope] as [string, string]] : []),
    ["record_paths", (content.record_paths ?? []).join("\n")],
  ];
}

/**
 * One gap the server can decide on its own. This table drives the detection,
 * the gap line in the document, the receipt and the uploaded body at once, so
 * the three can never drift apart in wording.
 */
export type GapSpec = { key: string; label: string; how: string };

/** The gaps of a document that has no body: the structured fields it left out. */
const FIELD_GAPS: Record<string, GapSpec> = {
  steps: { key: "steps", label: "步骤", how: "把跑过的命令连同期望输出写进 body" },
  pitfalls: { key: "pitfalls", label: "坑", how: "写清谁在什么时候把什么判错了" },
  evidence: { key: "evidence", label: "证据", how: "贴实测输出原文，或给出数据／日志路径" },
  verified_scope: { key: "verified_scope", label: "验证范围", how: "补 verified_scope：哪条路径已实测、哪条未验证" },
  record_paths: { key: "record_paths", label: "原始记录", how: "补 record_paths：会话笔记、日志、数据落点" },
};

/**
 * The six sections a full document carries, with the canonical heading and the
 * wordings that count as the same section. Detection is a plain `includes` on
 * the heading text — no semantic matching, so the answer is deterministic. A
 * section that exists and says 不适用 is satisfied: a short document that has
 * no failure mode to look up must not be nagged for ever.
 */
const BODY_SECTIONS: Array<GapSpec & { names: string[] }> = [
  {
    key: "decision_order",
    label: "决策与判定顺序",
    how: "在 body 加一节「## 决策与判定顺序」：先看什么、再看什么、什么条件走哪条",
    names: ["决策与判定顺序", "判定顺序", "何时用哪条"],
  },
  {
    key: "command_output",
    label: "命令与期望输出",
    how: "在 body 加一节「## 命令与期望输出」：每条命令跑完应该输出什么、输出不对意味着什么",
    names: ["命令与期望输出", "命令与判据", "验证命令"],
  },
  {
    key: "misjudgement",
    label: "误判反例",
    how: "在 body 加一节「## 误判反例」：谁在什么时候把什么判错了、错在哪",
    names: ["误判反例", "常见误判", "反例"],
  },
  {
    key: "reasons",
    label: "理由与注意",
    how: "在 body 加一节「## 理由与注意」：关键步骤为什么不能省、不照做会怎样",
    names: ["理由与注意", "注意事项", "为什么"],
  },
  {
    key: "fallback",
    label: "兜底与局限",
    how: "在 body 加一节「## 兜底与局限」：主路径走不通怎么办、这套做法何时不成立",
    names: ["兜底与局限", "局限与边界", "何时该停"],
  },
  {
    key: "troubleshooting",
    label: "故障速查",
    how: "在 body 加一节「## 故障速查」：现象 → 原因 → 处理；这篇确实没有可查的故障就写「不适用」",
    names: ["故障速查", "排错", "常见故障"],
  },
];

/** Headings of a body, with fenced code removed so a shell comment is not a heading. */
function bodyHeadings(body: string): string[] {
  const withoutCode = body.replace(/```[\s\S]*?```/g, "\n");
  return [...withoutCode.matchAll(/^#{1,6}[ \t]+(.+)$/gm)].map((match) => match[1].trim());
}

/**
 * Which of the fields a reader needs to act on are absent. A free-form body
 * already carries them, so a document that has one reports nothing missing.
 */
export function missingFields(content: CaptureContent): string[] {
  if (content.body) return [];
  const missing: string[] = [];
  if (content.steps.length === 0) missing.push("steps");
  if (content.pitfalls.length === 0) missing.push("pitfalls");
  if (!content.evidence) missing.push("evidence");
  return missing;
}

/**
 * The gaps named in the document, in the receipt and in the uploaded body.
 * Without a body these are the missing fields; with a body they are the eight
 * items of the full-document spec: the two fields and the six sections.
 */
export function gapFields(content: CaptureContent): GapSpec[] {
  if (!content.body) return missingFields(content).map((field) => FIELD_GAPS[field]);
  const gaps: GapSpec[] = [];
  if (!content.verified_scope) gaps.push(FIELD_GAPS.verified_scope);
  if ((content.record_paths ?? []).length === 0) gaps.push(FIELD_GAPS.record_paths);
  const headings = bodyHeadings(content.body);
  for (const section of BODY_SECTIONS) {
    if (headings.some((heading) => section.names.some((name) => heading.includes(name)))) continue;
    gaps.push({ key: section.key, label: section.label, how: section.how });
  }
  return gaps;
}

/** How many places in the body still say a value has to be filled in. */
function bodyGapCount(content: CaptureContent): number {
  return content.body ? (content.body.match(/\[补：\]/g) ?? []).length : 0;
}

type AttachmentEntry = { name: string; purpose: string };

/** The 附件 table of a stored document. It is the only truth about attachments. */
function parseAttachmentTable(body: string): AttachmentEntry[] {
  const section = /^##\s*附件\s*$(.*)$/ms.exec(body);
  const entries: AttachmentEntry[] = [];
  for (const line of (section?.[1] ?? "").split("\n")) {
    const match = /^\s*\d+\.\s*`([^`]+)`\s*[—-]\s*(.*)$/.exec(line);
    if (!match) continue;
    entries.push({ name: match[1], purpose: match[2].trim() });
  }
  return entries;
}

/** Files in an attachment directory, without the dot entries that hold .trash. */
function listAttachmentFiles(directory: string): string[] {
  if (!existsSync(directory)) return [];
  try {
    return readdirSync(directory, { withFileTypes: true })
      .filter((entry) => !entry.name.startsWith(".") && !entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
}

/**
 * Render the body from the fields. The core shape is fixed, so a reader always
 * knows where the environment and the conclusion are; a section with nothing
 * in it is left out. A free-form body follows verbatim, and the gaps the
 * server can see are named at the end.
 */
function renderBody(content: CaptureContent): string {
  const blocks = [
    `## 结论\n\n${content.conclusion.trim()}`,
    `## 环境\n\n${content.environment.map((item) => `- ${item.trim()}`).join("\n")}`,
  ];
  if (content.conditions) blocks.push(`## 适用条件\n\n${content.conditions.trim()}`);
  if (content.verified_scope) blocks.push(`## 状态与验证范围\n\n${content.verified_scope.trim()}`);
  if (content.steps.length > 0) {
    blocks.push(`## 步骤\n\n${content.steps.map((step, index) => `${index + 1}. ${step.trim()}`).join("\n\n")}`);
  }
  if (content.evidence) blocks.push(`## 证据\n\n${content.evidence.trim()}`);
  if (content.pitfalls.length > 0) {
    blocks.push(`## 坑\n\n${content.pitfalls.map((item) => `- ${item.trim()}`).join("\n")}`);
  }
  if (content.body) blocks.push(content.body.trim());
  if (content.record_paths?.length) {
    blocks.push(`## 原始记录\n\n${content.record_paths.map((path) => `- ${path.trim()}`).join("\n")}`);
  }
  const gaps = gapFields(content);
  if (gaps.length > 0) blocks.push(`> 未记录：${gaps.map((gap) => gap.label).join("、")}`);
  return blocks.join("\n\n");
}

export function renderDocument(content: CaptureContent, attachments: AttachmentEntry[]): string {
  const front = [
    "---",
    `title: ${content.title}`,
    `kind: ${content.kind}`,
    `status: ${content.status}`,
    `date: ${content.date}`,
    ...(content.source ? [`source: ${content.source}`] : []),
    `tags: ${renderTags(content.tags)}`,
    "---",
    "",
  ].join("\n");
  const section = attachments.length
    ? attachments.map((attachment, index) => `${index + 1}. \`${attachment.name}\` — ${attachment.purpose}`).join("\n")
    : "无";
  return `${front}${renderBody(content)}\n\n## 附件\n\n${section}\n`;
}

function renderIndex(records: KnowledgeDocument[]): string {
  const lines = [
    "# 沉淀索引",
    "",
    "> 由 rdk-docs-mcp 的 capture_knowledge 自动生成，不要手改。按日期倒序。",
    "",
    `共 ${records.length} 篇。`,
    "",
  ];
  if (records.length === 0) {
    lines.push("暂无文档。");
    return `${lines.join("\n")}\n`;
  }
  lines.push("| 日期 | 类型 | 状态 | 标题 | 文件 |", "|---|---|---|---|---|");
  for (const record of records) {
    const link = record.path.startsWith(`${DOCS_DIR}/`) ? record.path.slice(DOCS_DIR.length + 1) : record.path;
    lines.push(`| ${record.date} | ${KIND_LABELS[record.kind]} | ${record.status} | ${record.title} | [${record.path}](${link}) |`);
  }
  return `${lines.join("\n")}\n`;
}

function writeAtomic(path: string, body: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, body, { flag: "wx" });
    renameSync(temporary, path);
  } catch (error) {
    try {
      rmSync(temporary, { force: true });
    } catch {
      /* best-effort cleanup */
    }
    throw error;
  }
}

function today(): string {
  const now = new Date();
  const month = `${now.getMonth() + 1}`.padStart(2, "0");
  const day = `${now.getDate()}`.padStart(2, "0");
  return `${now.getFullYear()}-${month}-${day}`;
}

function stamp(): string {
  const now = new Date();
  const time = [now.getHours(), now.getMinutes(), now.getSeconds()].map((part) => `${part}`.padStart(2, "0")).join("");
  return `${today().replace(/-/g, "")}-${time}`;
}

export class KnowledgeStore {
  constructor(readonly root: string = defaultKnowledgeRoot()) {}

  /** Resolve a caller-supplied relative path inside the root, or refuse it. */
  private inside(relativePath: string): string {
    if (relativePath.includes("\u0000") || /^[a-zA-Z]:[\\/]/.test(relativePath) || relativePath.startsWith("/") || relativePath.startsWith("\\")) {
      throw new KnowledgeError("invalid_input", "Path must be relative to the knowledge root.");
    }
    const target = resolve(this.root, relativePath);
    if (target !== this.root && !target.startsWith(this.root + sep)) {
      throw new KnowledgeError("invalid_input", "Path must stay inside the knowledge root.");
    }
    return target;
  }

  private relative(absolute: string): string {
    return relative(this.root, absolute).split(sep).join("/");
  }

  private documentPath(kind: KnowledgeKind, stem: string): string {
    return join(DOCS_DIR, kind, `${stem}.md`);
  }

  /** Every stored document, newest first. Unreadable or malformed files are skipped. */
  list(): KnowledgeDocument[] {
    const documents: KnowledgeDocument[] = [];
    for (const kind of KNOWLEDGE_KINDS) {
      const directory = join(this.root, DOCS_DIR, kind);
      if (!existsSync(directory)) continue;
      for (const name of readdirSync(directory).sort()) {
        if (!name.endsWith(".md") || name.startsWith(".")) continue;
        const absolute = join(directory, name);
        let text: string;
        try {
          text = readFileSync(absolute, "utf8");
        } catch {
          continue;
        }
        const { meta, body } = parseFrontMatter(text);
        const declaredKind = meta.kind;
        if (declaredKind && declaredKind !== kind) continue;
        documents.push({
          path: this.relative(absolute),
          kind,
          title: meta.title || name,
          status: (KNOWLEDGE_STATUSES as readonly string[]).includes(meta.status) ? (meta.status as KnowledgeStatus) : "-",
          date: meta.date || "-",
          tags: parseTags(meta.tags),
          ...(meta.source ? { source: meta.source } : {}),
          body: body.trim(),
        });
      }
    }
    return documents.sort((a, b) => (a.date === b.date ? a.title.localeCompare(b.title) : b.date.localeCompare(a.date)));
  }

  rebuildIndex(): { path: string; total: number } {
    const documents = this.list();
    writeAtomic(join(this.root, INDEX_FILE), renderIndex(documents));
    return { path: INDEX_FILE, total: documents.length };
  }

  private assertClean(text: string, label: string): void {
    const findings = scanSecrets(text);
    if (findings.length === 0) return;
    const kinds = [...new Set(findings.map((finding) => finding.type))].join(", ");
    throw new KnowledgeError(
      "secret_detected",
      `Refused to write ${label}: it looks like it contains a credential (${kinds}). Remove the value, keep only the shape of the secret, and call again.`,
      { findings },
    );
  }

  /**
   * Refuse what the server cannot own, and hand back the status the document
   * is actually written with. A gap never costs a document: `verified` with
   * nothing behind it is written as `unverified` instead of being refused.
   */
  private validate(content: CaptureContent): { status: KnowledgeStatus; downgraded?: StatusDowngrade } {
    const problems: string[] = [];
    const fields = fieldTexts(content);
    const all = fields.map(([, value]) => value).join("\n");
    for (const [label, value] of fields) {
      if (/^---\r?\n/.test(value.trim())) problems.push(`${label} must not start with front matter; the server writes it`);
      if (/^##\s*附件\s*$/m.test(value)) problems.push(`${label} must not contain a 附件 section; pass attachments instead`);
    }
    if (content.kind === "tool" && content.attachments.length === 0 && !/```/.test(all)) {
      problems.push("kind=tool needs runnable source: put it in attachments or in a fenced code block inside steps or body");
    }
    if (problems.length > 0) {
      throw new KnowledgeError("invalid_document", `The document was not written: ${problems.join("; ")}.`, { problems });
    }
    if (content.status !== "verified") return { status: content.status };
    // `verified_scope` is where an unverified path is declared, so plain
    // 未验证 never downgrades: only the [待验证] / [补：] markers do.
    const reason: StatusDowngrade["reason"] | undefined =
      !content.evidence && content.attachments.length === 0 && !/```/.test(content.body ?? "")
        ? "no_evidence"
        : /\[待验证\]|\[补：\]/.test(all)
          ? "marker"
          : undefined;
    if (!reason) return { status: content.status };
    return { status: "unverified", downgraded: { from: content.status, to: "unverified", reason } };
  }

  /**
   * Converge the attachment directory on what this call asks for. What is on
   * disk and not named here is kept: an update that sends no attachments must
   * never delete the files an earlier call archived. A name in
   * `remove_attachments` is moved to .trash, which is a backup rather than a
   * delete.
   */
  private writeAttachments(
    directory: string,
    content: CaptureContent,
    previous: { onDisk: string[]; table: AttachmentEntry[] },
  ): { table: AttachmentEntry[]; written: string[]; kept: string[]; trashed: string[] } {
    const names: string[] = [];
    for (const attachment of content.attachments) {
      const name = attachment.name;
      if (name !== basename(name) || name.startsWith(".") || name.includes("/") || name.includes("\\") || name === ".." ) {
        throw new KnowledgeError("invalid_input", `Attachment name must be a plain file name: ${name}`);
      }
      if (names.includes(name)) throw new KnowledgeError("invalid_input", `Duplicate attachment name: ${name}`);
      if (Buffer.byteLength(attachment.content, "utf8") > MAX_ATTACHMENT_BYTES) {
        throw new KnowledgeError("invalid_input", `Attachment ${name} exceeds ${MAX_ATTACHMENT_BYTES} bytes`);
      }
      this.assertClean(attachment.content, `attachment ${name}`);
      names.push(name);
    }
    const removals = content.remove_attachments ?? [];
    for (const name of removals) {
      if (names.includes(name)) {
        throw new KnowledgeError("invalid_input", `remove_attachments names an attachment this call also writes: ${name}`);
      }
    }
    const written: AttachmentEntry[] = content.attachments.map((attachment) => ({ name: attachment.name, purpose: attachment.purpose }));
    const purposes = new Map(previous.table.map((entry) => [entry.name, entry.purpose]));
    const kept: AttachmentEntry[] = [];
    const trashed: string[] = [];
    for (const name of previous.onDisk) {
      if (names.includes(name)) continue;
      if (removals.includes(name)) {
        trashed.push(name);
        continue;
      }
      kept.push({ name, purpose: purposes.get(name) ?? KEPT_PURPOSE });
    }
    mkdirSync(directory, { recursive: true });
    for (const [index, name] of names.entries()) writeAtomic(join(directory, name), content.attachments[index].content);
    if (trashed.length > 0) {
      const trash = join(directory, TRASH_DIR);
      mkdirSync(trash, { recursive: true });
      for (const name of trashed) renameSync(join(directory, name), join(trash, name));
    }
    return { table: [...written, ...kept], written: names, kept: kept.map((entry) => entry.name), trashed };
  }

  /** What an existing document already has on disk and in its 附件 table. */
  private attachmentState(absolute: string): { onDisk: string[]; table: AttachmentEntry[] } {
    const directory = join(dirname(absolute), basename(absolute, ".md"));
    const onDisk = listAttachmentFiles(directory);
    let table: AttachmentEntry[] = [];
    try {
      table = parseAttachmentTable(parseFrontMatter(readFileSync(absolute, "utf8")).body);
    } catch {
      /* an unreadable document has no table to inherit */
    }
    return { onDisk, table };
  }

  /** The working notes that exist beside the documents: paths and entry counts, never text. */
  private notes(): { paths: string[]; entries: number } {
    const candidates: string[] = [];
    if (existsSync(join(this.root, CAPTURE_FILE))) candidates.push(CAPTURE_FILE);
    const directory = join(this.root, CAPTURE_DIR);
    if (existsSync(directory)) {
      try {
        for (const name of readdirSync(directory).sort()) {
          if (!name.endsWith(".md") || name.startsWith(".")) continue;
          candidates.push(`${CAPTURE_DIR}/${name}`);
        }
      } catch {
        /* an unreadable notes directory is simply not listed */
      }
    }
    const paths = candidates.slice(0, MAX_NOTE_FILES);
    let entries = 0;
    for (const path of paths) {
      try {
        entries += readFileSync(join(this.root, path), "utf8").split("\n").filter((line) => /^- \d{4}-\d{2}-\d{2} \[/.test(line)).length;
      } catch {
        /* a note file that cannot be read is not counted */
      }
    }
    return { paths, entries };
  }

  capture(input: CaptureContent): Record<string, unknown> {
    const parsed: CaptureContent & { date: string } = { ...input, date: input.date ?? today() };
    const verdict = this.validate(parsed);
    for (const [label, value] of fieldTexts(parsed)) this.assertClean(value, label);
    this.assertClean(parsed.title, "the title");
    if (parsed.source) this.assertClean(parsed.source, "source");
    const content: CaptureContent & { date: string } = { ...parsed, status: verdict.status };

    const existing = this.list().find((document) => normalizeTitle(document.title) === normalizeTitle(content.title));
    let target: string;
    if (content.update) {
      const absolute = this.inside(content.update);
      if (!existsSync(absolute)) throw new KnowledgeError("not_found", `No document at ${content.update}.`);
      const parts = this.relative(absolute).split("/");
      if (parts.length !== 3 || parts[0] !== DOCS_DIR || parts[1] !== content.kind || !parts[2].endsWith(".md")) {
        throw new KnowledgeError("invalid_input", `update must point at docs/${content.kind}/<file>.md; got ${content.update}.`);
      }
      if (existing && existing.path !== this.relative(absolute)) {
        throw new KnowledgeError("duplicate", `Another document already uses this title: ${existing.path}.`, { existing });
      }
      target = absolute;
    } else {
      if (existing) {
        throw new KnowledgeError(
          "duplicate",
          `A document with this title already exists: ${existing.path}. Read it with get_knowledge, then call again with update="${existing.path}" to replace it.`,
          { existing: { path: existing.path, kind: existing.kind, title: existing.title, date: existing.date, status: existing.status } },
        );
      }
      target = this.inside(this.documentPath(content.kind, `${content.date.replace(/-/g, "")}-${slugify(content.title)}`));
    }

    const stem = basename(target, ".md");
    const directory = join(dirname(target), stem);
    // The old document has to be read before it is overwritten: its 附件 table
    // is what gives a kept attachment its purpose.
    const previous = content.update ? this.attachmentState(target) : { onDisk: [], table: [] as AttachmentEntry[] };
    const attachments = this.writeAttachments(directory, content, previous);
    writeAtomic(target, renderDocument(content, attachments.table));
    const index = this.rebuildIndex();
    const missing = missingFields(content);
    const gaps = gapFields(content);
    const bodyGaps = bodyGapCount(content);
    const relativeDirectory = this.relative(directory);
    const clauses: string[] = [];
    if (missing.length > 0) clauses.push(`未记录 ${missing.join("、")}`);
    else if (gaps.length > 0) clauses.push(`未记录 ${gaps.map((gap) => gap.label).join("、")}`);
    if (verdict.downgraded) {
      clauses.push(`状态已从 ${verdict.downgraded.from} 降为 ${verdict.downgraded.to}（${verdict.downgraded.reason === "no_evidence" ? "无证据" : "含待验证标记"}）`);
    }
    if (attachments.kept.length > 0) clauses.push(`保留旧附件 ${attachments.kept.join("、")}`);
    if (attachments.trashed.length > 0) clauses.push(`已移入 .trash ${attachments.trashed.join("、")}`);
    return {
      path: this.relative(target),
      kind: content.kind,
      title: content.title,
      status: content.status,
      date: content.date,
      tags: content.tags,
      attachments: attachments.written.map((name) => `${relativeDirectory}/${name}`),
      ...(attachments.kept.length > 0 ? { attachments_kept: attachments.kept.map((name) => `${relativeDirectory}/${name}`) } : {}),
      ...(attachments.trashed.length > 0 ? { attachments_trashed: attachments.trashed.map((name) => `${relativeDirectory}/${TRASH_DIR}/${name}`) } : {}),
      index: index.path,
      total: index.total,
      updated: Boolean(content.update),
      ...(missing.length > 0 ? { missing } : {}),
      gaps,
      ...(bodyGaps > 0 ? { body_gaps: bodyGaps } : {}),
      ...(verdict.downgraded ? { status_downgraded: verdict.downgraded } : {}),
      notes: this.notes(),
      report: `沉淀：${KIND_LABELS[content.kind]} 1 篇（${content.status}），${index.path} 已更新，共 ${index.total} 篇${clauses.length > 0 ? `；${clauses.join("；")}` : ""}`,
    };
  }

  note(input: { label: CaptureLabel; content: string; topic?: string; session?: string }): Record<string, unknown> {
    this.assertClean(input.content, "the note");
    const relativePath = input.session
      ? join("CAPTURE", `${stamp()}_${slugify(input.topic ?? "session")}_${input.session.replace(/[^\w-]+/g, "-")}.md`)
      : CAPTURE_FILE;
    const absolute = this.inside(relativePath);
    mkdirSync(dirname(absolute), { recursive: true });
    const fresh = !existsSync(absolute);
    if (fresh) writeAtomic(absolute, `# 过程记录\n\n`);
    appendFileSync(absolute, `- ${today()} [${input.label}] ${input.content.trim()}\n`);
    return { path: this.relative(absolute), label: input.label, appended: true, created: fresh };
  }

  search(input: { query: string; kind?: KnowledgeKind; status?: KnowledgeStatus; tag?: string; limit: number }): Record<string, unknown> {
    const plan = prepareLexical(input.query);
    const documents = this.list();
    const hits = documents
      .filter((document) => !input.kind || document.kind === input.kind)
      .filter((document) => !input.status || document.status === input.status)
      .filter((document) => !input.tag || document.tags.some((tag) => tag.toLowerCase() === input.tag!.toLowerCase()))
      .map((document) => {
        const title = document.title.toLowerCase();
        const tags = document.tags.join(" ").toLowerCase();
        const body = document.body.toLowerCase();
        let score = 0;
        let matched = 0;
        for (const matcher of plan.matchers) {
          let hit = false;
          if (matcher.test(title)) { score += 10; hit = true; }
          if (matcher.test(tags)) { score += 6; hit = true; }
          if (matcher.test(body)) { score += 3; hit = true; }
          if (hit) matched += 1;
        }
        if (plan.matchers.length > 0) score += Math.round((matched / plan.matchers.length) * 8);
        return { document, score, matched };
      })
      .filter((entry) => entry.score > 0)
      .sort((a, b) => (b.score === a.score ? b.document.date.localeCompare(a.document.date) : b.score - a.score))
      .slice(0, input.limit);
    return {
      root: this.root,
      query: input.query,
      total_documents: documents.length,
      hits: hits.map(({ document, score }) => ({
        path: document.path,
        kind: document.kind,
        title: document.title,
        status: document.status,
        date: document.date,
        tags: document.tags,
        score,
        snippet: snippetOf(document.body, plan.tokens),
      })),
    };
  }

  read(relativePath: string): Record<string, unknown> {
    const absolute = this.inside(relativePath);
    const relative = this.relative(absolute);
    const parts = relative.split("/");
    if (isNotePath(parts)) {
      if (!existsSync(absolute)) throw new KnowledgeError("not_found", `No notes at ${relativePath}.`);
      const text = readFileSync(absolute, "utf8");
      const entries = text
        .split("\n")
        .map((line) => /^- (\d{4}-\d{2}-\d{2}) \[([^\]]+)\] (.*)$/.exec(line))
        .filter((match): match is RegExpExecArray => match !== null)
        .map((match) => ({ date: match[1], label: match[2], content: match[3] }));
      return { path: relative, kind: "notes", body: text, entries, attachments: [] };
    }
    if (parts.length !== 3 || parts[0] !== DOCS_DIR || !parts[2].endsWith(".md")) {
      throw new KnowledgeError("invalid_input", "path must point at docs/<类型>/<file>.md");
    }
    if (!existsSync(absolute)) throw new KnowledgeError("not_found", `No document at ${relativePath}.`);
    const { meta, body } = parseFrontMatter(readFileSync(absolute, "utf8"));
    const stem = basename(absolute, ".md");
    // The 附件 table is the only truth: a file on disk that the table does not
    // name is drift, and is reported as an orphan rather than shown as an
    // attachment. Dot entries such as .trash are neither.
    const table = parseAttachmentTable(body);
    const names = table.map((entry) => entry.name);
    const orphanFiles = listAttachmentFiles(join(dirname(absolute), stem)).filter((name) => !names.includes(name));
    return { path: relative, front_matter: meta, body: body.trim(), attachments: table, orphan_files: orphanFiles };
  }

  /** A stored document with its attachment contents, shaped for the upload payload. */
  documentForUpload(relativePath: string): {
    path: string;
    kind: KnowledgeKind;
    title: string;
    status: string;
    date?: string;
    tags: string[];
    source?: string;
    body: string;
    attachments: Array<{ name: string; purpose: string; content: string }>;
  } {
    const absolute = this.inside(relativePath);
    if (!existsSync(absolute)) throw new KnowledgeError("not_found", `No document at ${relativePath}.`);
    const { meta, body } = parseFrontMatter(readFileSync(absolute, "utf8"));
    const kind = (KNOWLEDGE_KINDS as readonly string[]).includes(meta.kind) ? (meta.kind as KnowledgeKind) : "knowledge";
    const stem = basename(absolute, ".md");
    const attachmentDirectory = join(dirname(absolute), stem);
    const section = /^##\s*附件\s*$(.*)$/ms.exec(body);
    const main = (section ? body.slice(0, section.index) : body).trim();
    const attachments: Array<{ name: string; purpose: string; content: string }> = [];
    for (const entry of parseAttachmentTable(body)) {
      const file = join(attachmentDirectory, entry.name);
      if (!existsSync(file)) continue;
      attachments.push({ name: entry.name, purpose: entry.purpose, content: readFileSync(file, "utf8") });
    }
    return {
      path: this.relative(absolute),
      kind,
      title: meta.title ?? stem,
      status: meta.status ?? "draft",
      ...(meta.date ? { date: meta.date } : {}),
      tags: parseTags(meta.tags),
      ...(meta.source ? { source: meta.source } : {}),
      body: main,
      attachments,
    };
  }

  remove(relativePath: string): Record<string, unknown> {
    const absolute = this.inside(relativePath);
    const parts = this.relative(absolute).split("/");
    if (isNotePath(parts)) {
      throw new KnowledgeError("invalid_input", "CAPTURE notes are read-only: they cannot be removed.");
    }
    if (parts.length !== 3 || parts[0] !== DOCS_DIR || !parts[2].endsWith(".md")) {
      throw new KnowledgeError("invalid_input", "path must point at docs/<类型>/<file>.md");
    }
    if (!existsSync(absolute)) throw new KnowledgeError("not_found", `No document at ${relativePath}.`);
    const removed = [this.relative(absolute)];
    rmSync(absolute, { force: true });
    const attachmentDirectory = join(dirname(absolute), basename(absolute, ".md"));
    if (existsSync(attachmentDirectory)) {
      rmSync(attachmentDirectory, { recursive: true, force: true });
      removed.push(this.relative(attachmentDirectory) + "/");
    }
    const index = this.rebuildIndex();
    return { removed, index: index.path, total: index.total };
  }
}

function snippetOf(body: string, tokens: string[]): string {
  const flat = body.replace(/\s+/g, " ").trim();
  const lowered = flat.toLowerCase();
  let at = -1;
  for (const token of tokens) {
    const found = lowered.indexOf(token);
    if (found >= 0 && (at < 0 || found < at)) at = found;
  }
  if (at < 0) return flat.slice(0, SNIPPET_CHARS);
  const start = Math.max(0, at - 60);
  return `${start > 0 ? "…" : ""}${flat.slice(start, start + SNIPPET_CHARS)}${start + SNIPPET_CHARS < flat.length ? "…" : ""}`;
}
