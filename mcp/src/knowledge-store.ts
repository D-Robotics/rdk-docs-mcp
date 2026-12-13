import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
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
/** The structured record that sits beside a rendered document, in its attachment directory. */
export const RECORD_FILE = ".capture.json";
const MAX_ATTACHMENT_BYTES = 1_000_000;
const SNIPPET_CHARS = 200;
const MAX_NOTE_FILES = 5;
const TRASH_DIR = ".trash";
const KEPT_PURPOSE = "（此前归档，本次未更新）";
const MAX_PENDING_NOTES = 3;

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

/**
 * The structured record stored beside a document. The rendered markdown is for
 * a human; this file is what the upload, the receipt and the next update read,
 * so no reader has to parse headings back into fields. It never replaces the
 * document: if it is missing (a document written by an older version, or one a
 * human copied in by hand) everything falls back to the markdown alone.
 */
export type DocumentRecord = {
  schema: 1;
  kind: KnowledgeKind;
  title: string;
  status: KnowledgeStatus;
  date: string;
  tags: string[];
  source?: string;
  conclusion: string;
  environment: string[];
  steps: string[];
  pitfalls: string[];
  record_paths: string[];
  conditions?: string;
  evidence?: string;
  verified_scope?: string;
  body: string;
  gaps: Array<{ key: string; label: string }>;
  status_downgraded?: StatusDowngrade;
  /** How many confirmed notes existed when this document was written. */
  confirmed_notes_at_capture?: number;
};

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

/**
 * Split the server-owned 附件 section off the body. The section is the last
 * exact `## 附件` heading whose remainder is a table or `无` — a body may
 * legitimately contain `## 附件说明`, and it must not be cut there.
 */
function splitAttachments(body: string): { main: string; section?: string } {
  const heading = /^##[ \t]*附件[ \t]*$/gm;
  let match: RegExpExecArray | null;
  while ((match = heading.exec(body)) !== null) {
    const rest = body.slice(match.index + match[0].length);
    if (rest.split("\n").some((line) => /^\s*\d+\.\s*`/.test(line)) || /^\s*无\s*$/.test(rest.trim())) {
      return { main: body.slice(0, match.index).trim(), section: rest };
    }
  }
  return { main: body.trim() };
}

/** The 附件 table of a stored document. It is the only truth about attachments. */
function parseAttachmentTable(body: string): AttachmentEntry[] {
  const entries: AttachmentEntry[] = [];
  for (const line of (splitAttachments(body).section ?? "").split("\n")) {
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

/** Where the structured record of a document lives, given the document's absolute path. */
export function recordPathFor(absolute: string): string {
  return join(dirname(absolute), basename(absolute, ".md"), RECORD_FILE);
}

/** The record beside a document, or nothing when an older version wrote it. */
export function readRecord(absolute: string): DocumentRecord | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(recordPathFor(absolute), "utf8"));
    return parsed && typeof parsed === "object" && (parsed as DocumentRecord).schema === 1 ? (parsed as DocumentRecord) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * What an update inherits. An omitted field means "keep what is stored"; an
 * explicitly empty list or empty string means "clear it". Without this an
 * update has to resend every field, which is the friction that keeps the second
 * document of a topic from ever being written.
 */
export function mergeForUpdate(patch: CaptureContent, previous: CaptureContent): { content: CaptureContent; inherited: string[] } {
  const content: CaptureContent = { ...patch };
  const inherited: string[] = [];
  /**
   * An empty list or an empty string fills a field the caller did say nothing
   * about, so it is the same as absent; a non-empty value is the caller's
   * answer and replaces what is stored. There is no third case: to empty a
   * field on purpose, send a value that says so.
   */
  const keep = <K extends keyof CaptureContent>(key: K) => {
    const value = patch[key];
    const blank = value == null || (Array.isArray(value) && value.length === 0) || (typeof value === "string" && value.trim() === "");
    if (!blank) return;
    if (previous[key] == null) return;
    (content as Record<string, unknown>)[key as string] = previous[key];
    inherited.push(key as string);
  };
  for (const key of ["conclusion", "environment", "conditions", "verified_scope", "evidence", "body", "steps", "pitfalls", "record_paths", "tags"] as const) {
    keep(key);
  }
  // An empty list inheriting an empty list changes nothing; saying so only adds
  // noise to the receipt the model reads.
  const carried = inherited.filter((key) => {
    const value = (content as Record<string, unknown>)[key];
    return !(Array.isArray(value) && value.length === 0);
  });
  return { content, inherited: carried };
}

/**
 * Rebuild the input shape of a stored document, so an update can inherit what
 * the caller did not repeat. The record beside the document is authoritative; a
 * document written by an older version has none, and then there is nothing to
 * inherit from rather than a guess parsed out of the markdown.
 */
function previousContent(record: DocumentRecord | undefined, absolute: string): CaptureContent | undefined {
  if (!record) return undefined;
  return {
    kind: record.kind,
    title: record.title,
    status: record.status,
    conclusion: record.conclusion,
    environment: record.environment ?? [],
    ...(record.conditions ? { conditions: record.conditions } : {}),
    steps: record.steps ?? [],
    ...(record.evidence ? { evidence: record.evidence } : {}),
    pitfalls: record.pitfalls ?? [],
    ...(record.body ? { body: record.body } : {}),
    ...(record.verified_scope ? { verified_scope: record.verified_scope } : {}),
    record_paths: record.record_paths ?? [],
    tags: record.tags ?? [],
    ...(record.source ? { source: record.source } : {}),
    date: record.date,
    update: absolute,
    attachments: [],
    remove_attachments: [],
  };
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

  /**
   * Parsed documents keyed by absolute path, with the file signature they were
   * parsed from. A capture reads the whole library three times (duplicate
   * check, near-duplicate hint, index rebuild), so without this every archived
   * document costs a full re-parse of everything archived before it — 79ms per
   * capture at 1000 documents, nearly all of it re-reading unchanged files.
   *
   * `known` is the set of files the last walk found, in the order the index
   * wants them. When it is populated and the caller says nothing changed on
   * disk, `list` verifies only those files instead of walking every kind
   * directory again; every entry is still checked against its size and mtime,
   * so an edit in a text editor is always picked up.
   */
  private readonly cache = new Map<string, { signature: string; document: KnowledgeDocument }>();
  private known: string[] = [];

  /** Force the next `list` to walk the directories again. */
  invalidate(): void {
    this.known = [];
  }

  /**
   * Take one document into the known set, at its directory position. A capture
   * reads the library and then writes a document, so without this the very next
   * `list` would answer from a set that predates the write and the document that
   * was just archived would be missing from the duplicate check, the index and
   * the search that follow it.
   */
  private register(absolute: string): void {
    if (this.known.includes(absolute)) return;
    const directory = dirname(absolute);
    const siblings = this.known.filter((path) => dirname(path) === directory);
    const after = siblings.find((path) => basename(path).localeCompare(basename(absolute)) > 0);
    if (after) this.known.splice(this.known.indexOf(after), 0, absolute);
    else this.known.push(absolute);
    // The walk order groups by kind; a new file in a new kind directory has to
    // be placed after the earlier kinds, which `push` already does.
  }

  /** Drop one document from the known set. */
  private deregister(absolute: string): void {
    this.known = this.known.filter((path) => path !== absolute);
    this.cache.delete(absolute);
  }

  /**
   * Every stored document, newest first. Unreadable or malformed files are
   * skipped. `fresh: true` re-walks the directories; the default trusts the
   * file set found by the last walk and only re-checks the signatures.
   */
  list(options: { fresh?: boolean } = {}): KnowledgeDocument[] {
    const walk = options.fresh === true || this.known.length === 0;
    const documents: KnowledgeDocument[] = [];
    const seen: string[] = [];
    const consider = (absolute: string, kind: KnowledgeKind) => {
      seen.push(absolute);
      let signature: string;
      try {
        const stat = statSync(absolute);
        signature = `${stat.size}:${stat.mtimeMs}`;
      } catch {
        // A file that vanished between the walk and now is not a document.
        return;
      }
      const cached = this.cache.get(absolute);
      if (cached && cached.signature === signature) {
        if (cached.document.kind === kind) documents.push(cached.document);
        return;
      }

      let text: string;
      try {
        text = readFileSync(absolute, "utf8");
      } catch {
        return;
      }
      const { meta, body } = parseFrontMatter(text);
      const declaredKind = meta.kind;
      if (declaredKind && declaredKind !== kind) {
        this.cache.delete(absolute);
        return;
      }
      const document: KnowledgeDocument = {
        path: this.relative(absolute),
        kind,
        title: meta.title || basename(absolute),
        status: (KNOWLEDGE_STATUSES as readonly string[]).includes(meta.status) ? (meta.status as KnowledgeStatus) : "-",
        date: meta.date || "-",
        tags: parseTags(meta.tags),
        ...(meta.source ? { source: meta.source } : {}),
        body: body.trim(),
      };
      this.cache.set(absolute, { signature, document });
      documents.push(document);
    };

    if (walk) {
      for (const kind of KNOWLEDGE_KINDS) {
        const directory = join(this.root, DOCS_DIR, kind);
        if (!existsSync(directory)) continue;
        for (const name of readdirSync(directory).sort()) {
          if (!name.endsWith(".md") || name.startsWith(".")) continue;
          consider(join(directory, name), kind);
        }
      }
      this.known = seen;
    } else {
      for (const absolute of this.known) {
        const kind = this.relative(absolute).split("/")[1] as KnowledgeKind;
        if (!(KNOWLEDGE_KINDS as readonly string[]).includes(kind)) continue;
        consider(absolute, kind);
      }
    }
    for (const absolute of this.cache.keys()) if (!seen.includes(absolute)) this.cache.delete(absolute);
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

  /** How many confirmed notes exist, in total, across the note files. */
  private confirmedNotes(): string[] {
    const entries: string[] = [];
    for (const path of this.noteFiles()) {
      let text: string;
      try {
        text = readFileSync(this.inside(path), "utf8");
      } catch {
        continue;
      }
      for (const line of text.split("\n")) {
        const match = /^- \d{4}-\d{2}-\d{2} \[已确认\] (.+)$/.exec(line);
        if (match) entries.push(match[1].trim());
      }
    }
    return entries;
  }

  /** Every note entry, whatever its label: the size of the window a capture closes. */
  private noteEntries(): { total: number } {
    let total = 0;
    for (const path of this.noteFiles()) {
      try {
        total += readFileSync(this.inside(path), "utf8").split("\n").filter((line) => /^- \d{4}-\d{2}-\d{2} \[/.test(line)).length;
      } catch {
        /* a note file that cannot be read is not counted */
      }
    }
    return { total };
  }

  /**
   * How many confirmed notes were already on disk when the most recent capture
   * happened. A note is "consumed" once a capture that saw it went through,
   * which is what lets the receipt name the pending ones without naming them
   * for ever.
   */
  private consumedNotes(): number {
    let consumed = 0;
    for (const document of this.list()) {
      const record = readRecord(this.inside(document.path));
      const taken = record?.confirmed_notes_at_capture;
      if (typeof taken === "number" && taken > consumed) consumed = taken;
    }
    return consumed;
  }

  /**
   * The confirmed notes no archived document has taken up yet. A note marked
   * 已确认 is the clearest signal that a conclusion is ready to archive, and
   * without this the notes are a one-way hole: written every session, read
   * never.
   */
  private pendingNotes(): { count: number; entries: string[] } {
    const fresh = this.confirmedNotes().slice(this.consumedNotes());
    return { count: fresh.length, entries: fresh.slice(0, MAX_PENDING_NOTES).map((entry) => entry.slice(0, 120)) };
  }

  private noteFiles(): string[] {
    const paths: string[] = [];
    if (existsSync(join(this.root, CAPTURE_FILE))) paths.push(CAPTURE_FILE);
    const directory = join(this.root, CAPTURE_DIR);
    if (existsSync(directory)) {
      try {
        for (const name of readdirSync(directory).sort()) {
          if (!name.endsWith(".md") || name.startsWith(".")) continue;
          paths.push(`${CAPTURE_DIR}/${name}`);
        }
      } catch {
        /* an unreadable notes directory is simply not listed */
      }
    }
    return paths.slice(0, MAX_NOTE_FILES);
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
    const requested: CaptureContent & { date?: string } = { ...input, date: input.date ?? today() };

    // Resolve the target before validation: an update inherits what the caller
    // left out, and the verdict has to be reached on the document that is
    // actually written, not on the patch.
    const existing = this.list().find((document) => normalizeTitle(document.title) === normalizeTitle(requested.title));
    let target: string;
    let inherited: string[] = [];
    let subject: CaptureContent = requested;
    if (requested.update) {
      const absolute = this.inside(requested.update);
      if (!existsSync(absolute)) throw new KnowledgeError("not_found", `No document at ${requested.update}.`);
      const parts = this.relative(absolute).split("/");
      if (parts.length !== 3 || parts[0] !== DOCS_DIR || parts[1] !== requested.kind || !parts[2].endsWith(".md")) {
        throw new KnowledgeError("invalid_input", `update must point at docs/${requested.kind}/<file>.md; got ${requested.update}.`);
      }
      if (existing && existing.path !== this.relative(absolute)) {
        throw new KnowledgeError("duplicate", `Another document already uses this title: ${existing.path}.`, { existing });
      }
      target = absolute;
      const record = readRecord(absolute);
      const previous = record ? previousContent(record, requested.update) : undefined;
      if (previous) {
        const merged = mergeForUpdate(requested as CaptureContent, previous);
        subject = merged.content;
        inherited = merged.inherited;
      }
    } else {
      if (existing) {
        throw new KnowledgeError(
          "duplicate",
          `A document with this title already exists: ${existing.path}. Only the fields that change are needed: call again with update="${existing.path}" and send those, the rest is inherited.`,
          {
            existing: { path: existing.path, kind: existing.kind, title: existing.title, date: existing.date, status: existing.status },
            how_to_extend: `capture_knowledge(update="${existing.path}", ...) with the fields that change; 其余字段会沿用已存文档，不必重发`,
          },
        );
      }
      target = this.inside(this.documentPath(requested.kind, `${(requested.date ?? today()).replace(/-/g, "")}-${slugify(requested.title)}`));
    }

    const parsed: CaptureContent & { date: string } = { ...subject, date: subject.date ?? requested.date ?? today() };
    const verdict = this.validate(parsed);
    for (const [label, value] of fieldTexts(parsed)) this.assertClean(value, label);
    this.assertClean(parsed.title, "the title");
    if (parsed.source) this.assertClean(parsed.source, "source");
    const content: CaptureContent & { date: string } = { ...parsed, status: verdict.status };

    const stem = basename(target, ".md");
    const directory = join(dirname(target), stem);
    // The old document has to be read before it is overwritten: its 附件 table
    // is what gives a kept attachment its purpose.
    const previous = content.update ? this.attachmentState(target) : { onDisk: [], table: [] as AttachmentEntry[] };
    const attachments = this.writeAttachments(directory, content, previous);
    writeAtomic(target, renderDocument(content, attachments.table));
    this.register(target);
    const missing = missingFields(content);
    const gaps = gapFields(content);
    const bodyGaps = bodyGapCount(content);
    // The notes waiting for a document are counted before this one's record is
    // written: a capture that consumed them must not then report them as
    // pending, or the same reminder repeats for ever.
    const pendingNotes = this.pendingNotes();
    // The record beside the document is what the upload and the next update
    // read. A document is never parsed back into fields.
    const record: DocumentRecord = {
      schema: 1,
      kind: content.kind,
      title: content.title,
      status: content.status,
      date: content.date,
      tags: content.tags,
      ...(content.source ? { source: content.source } : {}),
      conclusion: content.conclusion,
      environment: content.environment,
      steps: content.steps,
      pitfalls: content.pitfalls,
      record_paths: content.record_paths ?? [],
      ...(content.conditions ? { conditions: content.conditions } : {}),
      ...(content.evidence ? { evidence: content.evidence } : {}),
      ...(content.verified_scope ? { verified_scope: content.verified_scope } : {}),
      body: content.body ?? "",
      gaps: gaps.map((gap) => ({ key: gap.key, label: gap.label })),
      ...(verdict.downgraded ? { status_downgraded: verdict.downgraded } : {}),
      confirmed_notes_at_capture: this.confirmedNotes().length,
    };
    writeAtomic(recordPathFor(target), `${JSON.stringify(record, null, 2)}\n`);
    const index = this.rebuildIndex();
    const nearDuplicate = this.nearDuplicate(content, this.relative(target));
    const relativeDirectory = this.relative(directory);
    const clauses: string[] = [];
    if (missing.length > 0) clauses.push(`未记录 ${missing.join("、")}`);
    else if (gaps.length > 0) clauses.push(`未记录 ${gaps.map((gap) => gap.label).join("、")}`);
    if (bodyGaps > 0) clauses.push(`正文还有 ${bodyGaps} 处 [补：]`);
    if (verdict.downgraded) {
      clauses.push(`状态已从 ${verdict.downgraded.from} 降为 ${verdict.downgraded.to}（${verdict.downgraded.reason === "no_evidence" ? "无证据" : "含待验证标记"}）`);
    }
    if (inherited.length > 0) clauses.push(`沿用 ${inherited.join("、")}`);
    if (attachments.kept.length > 0) clauses.push(`保留旧附件 ${attachments.kept.join("、")}`);
    if (attachments.trashed.length > 0) clauses.push(`已移入 .trash ${attachments.trashed.join("、")}`);
    if (nearDuplicate) clauses.push(`可能是同题：${nearDuplicate.path}`);
    if (pendingNotes.count > 0) clauses.push(`还有 ${pendingNotes.count} 条已确认笔记未落成文档`);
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
      ...(inherited.length > 0 ? { inherited } : {}),
      ...(nearDuplicate ? { near_duplicate: nearDuplicate } : {}),
      ...(pendingNotes.count > 0 ? { pending_notes: pendingNotes } : {}),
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
    const consumed = this.consumedNotes();
    const sinceArchive = this.noteEntries().total - consumed;
    return {
      path: this.relative(absolute),
      label: input.label,
      appended: true,
      created: fresh,
      ...(sinceArchive >= 2
        ? {
            advice: `本次已记 ${sinceArchive} 条笔记还没有落成文档：把够格的结论用 capture_knowledge 归档（结论 + 环境即可），笔记是素材，不是文档`,
          }
        : {}),
    };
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
    conclusion?: string;
    environment?: string[];
    conditions?: string;
    steps?: string[];
    evidence?: string;
    pitfalls?: string[];
    verified_scope?: string;
    record_paths?: string[];
    gaps?: Array<{ key: string; label: string }>;
    status_downgraded?: StatusDowngrade;
    attachments: Array<{ name: string; purpose: string; content: string }>;
  } {
    const absolute = this.inside(relativePath);
    if (!existsSync(absolute)) throw new KnowledgeError("not_found", `No document at ${relativePath}.`);
    const text = readFileSync(absolute, "utf8");
    const { meta, body } = parseFrontMatter(text);
    const kind = (KNOWLEDGE_KINDS as readonly string[]).includes(meta.kind) ? (meta.kind as KnowledgeKind) : "knowledge";
    const stem = basename(absolute, ".md");
    const attachmentDirectory = join(dirname(absolute), stem);
    const main = splitAttachments(body).main;
    const attachments: Array<{ name: string; purpose: string; content: string }> = [];
    for (const entry of parseAttachmentTable(body)) {
      const file = join(attachmentDirectory, entry.name);
      if (!existsSync(file)) continue;
      attachments.push({ name: entry.name, purpose: entry.purpose, content: readFileSync(file, "utf8") });
    }
    // The record beside the document carries the fields the reader would
    // otherwise have to re-parse out of headings. A document written by an older
    // version has none, and then only the markdown is sent.
    const record = readRecord(absolute);
    return {
      path: this.relative(absolute),
      kind,
      title: meta.title ?? stem,
      status: meta.status ?? "draft",
      ...(meta.date ? { date: meta.date } : {}),
      tags: parseTags(meta.tags),
      ...(meta.source ? { source: meta.source } : {}),
      body: main,
      ...(record
        ? {
            conclusion: record.conclusion,
            environment: record.environment ?? [],
            ...(record.conditions ? { conditions: record.conditions } : {}),
            steps: record.steps ?? [],
            ...(record.evidence ? { evidence: record.evidence } : {}),
            pitfalls: record.pitfalls ?? [],
            ...(record.verified_scope ? { verified_scope: record.verified_scope } : {}),
            record_paths: record.record_paths ?? [],
            gaps: record.gaps ?? [],
            ...(record.status_downgraded ? { status_downgraded: record.status_downgraded } : {}),
          }
        : {}),
      attachments,
    };
  }

  /**
   * A document whose title contains this one, or the other way round. Not a
   * refusal — a new document on a neighbouring angle is the normal way a topic
   * grows — but the receipt says so, because the same conclusion written twice
   * under two titles is the other normal way a library gets useless.
   */
  private nearDuplicate(content: CaptureContent, ownPath: string): { path: string; title: string; kind: KnowledgeKind } | undefined {
    const own = normalizeTitle(content.title);
    if (own.length < 6) return undefined;
    let best: { path: string; title: string; kind: KnowledgeKind; length: number } | undefined;
    for (const document of this.list()) {
      if (document.path === ownPath) continue;
      const other = normalizeTitle(document.title);
      if (other.length < 6) continue;
      if (!other.includes(own) && !own.includes(other)) continue;
      if (!best || other.length > best.length) best = { path: document.path, title: document.title, kind: document.kind, length: other.length };
    }
    return best ? { path: best.path, title: best.title, kind: best.kind } : undefined;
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
    this.deregister(absolute);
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
