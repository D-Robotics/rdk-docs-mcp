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
 * land malformed. The caller supplies the body and the attachments only.
 * Nothing here touches git: committing a user's directory is not this server's
 * call. Writes are atomic and confined to the root.
 */

export const DOCS_DIR = "docs";
// A literal, not join(): this string is returned to the model as the document
// path, and a backslash from a Windows build is not a path the model can pass
// back. join(this.root, INDEX_FILE) still resolves on Windows.
export const INDEX_FILE = `${DOCS_DIR}/INDEX.md`;
export const CAPTURE_FILE = "CAPTURE.md";
const MAX_ATTACHMENT_BYTES = 1_000_000;
const SNIPPET_CHARS = 200;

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
  ];
}

/** Which of the two fields a reader needs to act on are absent. */
export function missingFields(content: CaptureContent): string[] {
  const missing: string[] = [];
  if (content.steps.length === 0) missing.push("steps");
  if (content.pitfalls.length === 0) missing.push("pitfalls");
  if (!content.evidence) missing.push("evidence");
  return missing;
}

/**
 * Render the body from the fields. The shape is fixed, so a reader always
 * knows where the environment, the command and the pitfalls are; a section
 * with nothing in it is left out, and the two that decide whether the
 * document can be acted on are named at the end when they are absent.
 */
function renderBody(content: CaptureContent): string {
  const blocks = [
    `## 结论\n\n${content.conclusion.trim()}`,
    `## 环境\n\n${content.environment.map((item) => `- ${item.trim()}`).join("\n")}`,
  ];
  if (content.conditions) blocks.push(`## 适用条件\n\n${content.conditions.trim()}`);
  if (content.steps.length > 0) {
    blocks.push(`## 步骤\n\n${content.steps.map((step, index) => `${index + 1}. ${step.trim()}`).join("\n\n")}`);
  }
  if (content.evidence) blocks.push(`## 证据\n\n${content.evidence.trim()}`);
  if (content.pitfalls.length > 0) {
    blocks.push(`## 坑\n\n${content.pitfalls.map((item) => `- ${item.trim()}`).join("\n")}`);
  }
  const absent = ["步骤", "坑"].filter((name) => !blocks.some((block) => block.startsWith(`## ${name}\n`)));
  if (absent.length > 0) blocks.push(`> 未记录：${absent.join("、")}`);
  return blocks.join("\n\n");
}

export function renderDocument(content: CaptureContent, attachments: string[]): string {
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
    ? attachments.map((name, index) => `${index + 1}. \`${name}\` — ${content.attachments[index].purpose}`).join("\n")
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

  private validate(content: CaptureContent): void {
    const problems: string[] = [];
    const fields = fieldTexts(content);
    const all = fields.map(([, value]) => value).join("\n");
    for (const [label, value] of fields) {
      if (/^---\r?\n/.test(value.trim())) problems.push(`${label} must not start with front matter; the server writes it`);
      if (/^##\s*附件\s*$/m.test(value)) problems.push(`${label} must not contain a 附件 section; pass attachments instead`);
    }
    if (content.status === "verified" && /\[待验证\]|\[补：\]/.test(all)) {
      problems.push("status=verified contradicts a [待验证] or [补：] marker in the fields; use unverified");
    }
    if (content.kind === "tool" && content.attachments.length === 0 && !/```/.test(all)) {
      problems.push("kind=tool needs runnable source: put it in attachments or in a fenced code block inside steps");
    }
    if (problems.length > 0) {
      throw new KnowledgeError("invalid_document", `The document was not written: ${problems.join("; ")}.`, { problems });
    }
  }

  private writeAttachments(directory: string, content: CaptureContent): string[] {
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
    mkdirSync(directory, { recursive: true });
    for (const [index, name] of names.entries()) writeAtomic(join(directory, name), content.attachments[index].content);
    return names;
  }

  capture(input: CaptureContent): Record<string, unknown> {
    const content: CaptureContent & { date: string } = { ...input, date: input.date ?? today() };
    this.validate(content);
    for (const [label, value] of fieldTexts(content)) this.assertClean(value, label);
    this.assertClean(content.title, "the title");
    if (content.source) this.assertClean(content.source, "source");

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
    const attachments = this.writeAttachments(join(dirname(target), stem), content);
    writeAtomic(target, renderDocument(content, attachments));
    const index = this.rebuildIndex();
    const missing = missingFields(content);
    return {
      path: this.relative(target),
      kind: content.kind,
      title: content.title,
      status: content.status,
      date: content.date,
      tags: content.tags,
      attachments: attachments.map((name) => `${this.relative(dirname(target))}/${stem}/${name}`),
      index: index.path,
      total: index.total,
      updated: Boolean(content.update),
      ...(missing.length > 0 ? { missing } : {}),
      report: `沉淀：${KIND_LABELS[content.kind]} 1 篇（${content.status}），${index.path} 已更新，共 ${index.total} 篇${missing.length > 0 ? `；未记录 ${missing.join("、")}` : ""}`,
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
    const parts = this.relative(absolute).split("/");
    if (parts.length !== 3 || parts[0] !== DOCS_DIR || !parts[2].endsWith(".md")) {
      throw new KnowledgeError("invalid_input", "path must point at docs/<类型>/<file>.md");
    }
    if (!existsSync(absolute)) throw new KnowledgeError("not_found", `No document at ${relativePath}.`);
    const { meta, body } = parseFrontMatter(readFileSync(absolute, "utf8"));
    const stem = basename(absolute, ".md");
    const attachmentDirectory = join(dirname(absolute), stem);
    const attachments = existsSync(attachmentDirectory) ? readdirSync(attachmentDirectory).sort() : [];
    return { path: this.relative(absolute), front_matter: meta, body: body.trim(), attachments };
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
    for (const line of (section?.[1] ?? "").split("\n")) {
      const match = /^\s*\d+\.\s*`([^`]+)`\s*[—-]\s*(.*)$/.exec(line);
      if (!match) continue;
      const file = join(attachmentDirectory, match[1]);
      if (!existsSync(file)) continue;
      attachments.push({ name: match[1], purpose: match[2].trim(), content: readFileSync(file, "utf8") });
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
