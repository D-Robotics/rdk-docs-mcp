import { createHash, randomUUID } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { z } from "zod";
import { prepareLexical } from "./lexical.js";
import { captureQuality, declaresUnverifiedCore, scopeConflicts } from "./knowledge-quality.js";
import {
  CAPTURE_LABELS,
  KIND_LABELS,
  KNOWLEDGE_KINDS,
  KNOWLEDGE_STATUSES,
  MAX_ATTACHMENTS,
  KnowledgeError,
  isValidAttachmentName,
  kindSchema,
  statusSchema,
  type CaptureContent,
  type CaptureInput,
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
 * directory is not this server's call. Each file write is atomic; writes are
 * serialized across processes by a root lock, and confined to the root after
 * symlink resolution.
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
const TRASH_DIR = ".trash";
const LOCK_FILE = ".lock";
const FEEDBACK_FILE = ".knowledge-feedback.json";
const LOCK_TIMEOUT_MS = 5_000;
const LOCK_STALE_MS = 30_000;
const NOTE_FOLD = /\r\n|[\r\n\u2028\u2029]/g;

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
  environment?: string[];
  /** Current rendered fields for matching only. Never appended to manual results. */
  conclusion?: string;
  conditions?: string;
  verifiedScope?: string;
  source?: string;
  body: string;
};

export type SecretFinding = { type: string; line: number };

/** Why a `verified` document was written as `unverified` instead of being refused. */
const downgradeSchema = z.strictObject({
  from: statusSchema,
  to: statusSchema,
  reason: z.enum(["no_evidence", "marker", "scope_conflict"]),
});
export type StatusDowngrade = z.infer<typeof downgradeSchema>;

/**
 * The structured record stored beside a document. The rendered markdown is for
 * a human; this file is what the upload, the receipt and the next update read,
 * so no reader has to parse headings back into fields. It never replaces the
 * document: if it is missing (a document written by an older version, or one a
 * human copied in by hand) the markdown is read as the previous content instead.
 */
const recordSchema = z.strictObject({
  schema: z.literal(1),
  kind: kindSchema,
  title: z.string().min(1),
  /** The previous title when an update renamed the document; lets the collector keep one identity. */
  previous_title: z.string().optional(),
  status: statusSchema,
  date: z.string().refine(isDate),
  tags: z.array(z.string()),
  source: z.string().optional(),
  conclusion: z.string().min(1),
  environment: z.array(z.string().min(1)).min(1),
  steps: z.array(z.string()),
  pitfalls: z.array(z.string()),
  record_paths: z.array(z.string()),
  conditions: z.string().optional(),
  evidence: z.string().optional(),
  verified_scope: z.string().optional(),
  body: z.string(),
  gaps: z.array(z.strictObject({ key: z.string(), label: z.string() })),
  status_downgraded: downgradeSchema.optional(),
  /** How many confirmed notes existed when this document was written (0.5.3 compatibility). */
  confirmed_notes_at_capture: z.int().nonnegative().optional(),
  /** `full` when the document has a free-form body, `thin` otherwise. */
  tier: z.enum(["thin", "full"]).optional(),
  /** One ISO timestamp per capture/update; the upload payload reuses it so preview and send agree. */
  captured_at: z.iso.datetime().optional(),
  /** How many `[补：]` / `[补:]` markers the free-form body still carries. */
  body_gaps: z.int().nonnegative().optional(),
  /** How many notes (all labels) existed when this document was written. */
  notes_at_capture: z.int().nonnegative().optional(),
  /** Local note IDs. Older records have unscoped hashes (0.5.4) or a prefix count (0.5.3). */
  consumed_note_hashes: z.array(z.string().regex(/^[a-f0-9]{64}$/)).optional(),
  /** Added in 0.6.0. Older records carry the attachment list only in Markdown. */
  attachment_manifest: z.array(z.strictObject({
    name: z.string().refine(isValidAttachmentName),
    purpose: z.string(),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
  })).optional(),
});
export type DocumentRecord = z.infer<typeof recordSchema>;

/** A path that points at the working notes rather than at an archived document. */
function isNotePath(parts: string[]): boolean {
  if (parts.length === 1) return parts[0] === CAPTURE_FILE;
  return parts.length === 2 && parts[0] === CAPTURE_DIR && parts[1].endsWith(".md") && !parts[1].startsWith(".");
}

// ---------------------------------------------------------------------------
// Credential scanning
// ---------------------------------------------------------------------------

const PLACEHOLDER =
  /^(?:x{3,}|\*{3,}|\.{3,}|<[^>]*>|\{\{.*\}\}|\$\{.*\}|your(?:[\s_-].*)|example.*|placeholder.*|redacted.*|changeme.*|none|null|true|false|unknown|todo)$/i;

/**
 * A value is a credential when it is long enough, printable, not a placeholder,
 * path or URL, and contains at least one letter or digit. Quoted values may
 * contain spaces (passphrases); unquoted values stop at whitespace in the regex.
 */
function looksLikeCredentialValue(raw: string): boolean {
  const value = raw.trim();
  if (value.length < 8 || value.length > 512) return false;
  if (/[\u0000-\u001f\u007f-\u009f]/.test(value)) return false;
  if (PLACEHOLDER.test(value)) return false;
  if (/^[~./$]/.test(value) || value.includes("://")) return false;
  if (/^[A-Za-z]:[\\/]/.test(value)) return false;
  return /[A-Za-z0-9]/.test(value);
}

const CREDENTIAL_KEY =
  "private[_-]?key|access[_-]?key|api[_-]?key|secret(?:[_-]?key)?|token|password|passwd|pwd|authorization|bearer";
// Bounded key prefix (e.g. GITHUB_TOKEN, CLIENT_SECRET, X-Api-Key). Bounding both
// sides keeps a long keyword-free line from triggering quadratic backtracking.
const KEY_PREFIX = "(?:[A-Za-z0-9]{1,24}[_-]){0,3}";
const ASSIGNED_VALUE = `(?:"([^"\\r\\n]{1,512})"|'([^'\\r\\n]{1,512})'|([^\\s,;]{1,512}))`;

const SECRET_PATTERNS: Array<{ type: string; pattern: RegExp; capture?: boolean }> = [
  // Camera and deployment transcripts frequently embed even short passwords.
  { type: "url_credentials", pattern: /\b[a-z][a-z0-9+.-]{0,31}:\/\/[^:/?#@\s]*:([^/?#@\s]+)@/gi, capture: true },
  { type: "cookie_header", pattern: /\b(?:set-)?cookie["']?\s*[:=]\s*["']?[^;=\s"']+=/i },
  { type: "credential_flag", pattern: new RegExp(`(?:^|\\s)--(?:password|passwd|token|api[-_]key|secret)(?:[ \\t]+|=)${ASSIGNED_VALUE}`, "gi"), capture: true },
  { type: "private_key", pattern: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY-----/ },
  { type: "aws_access_key", pattern: /\bAKIA[0-9A-Z]{16}\b/ },
  { type: "github_token", pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/ },
  { type: "slack_token", pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
  { type: "jwt", pattern: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/ },
  {
    type: "bearer_token",
    pattern: /(?<![A-Za-z])bearer[ \t]+([A-Za-z0-9._~+/=-]{12,})(?![A-Za-z0-9._~+/=-])/gi,
    capture: true,
  },
  {
    type: "basic_auth",
    pattern: /(?<![A-Za-z])authorization\s*[:=：]\s*basic\s+([A-Za-z0-9+/=._~-]{8,})(?![A-Za-z0-9+/=._~-])/gi,
    capture: true,
  },
  {
    // key: value, key=value, "key": "value", ANY_SECRET_KEY=..., X-Api-Key: ..., etc.
    // The key prefix and the value are bounded so the scan stays linear on long lines.
    type: "credential_assignment",
    pattern: new RegExp(
      `(?:^|[^A-Za-z0-9_-])(${KEY_PREFIX}(?:${CREDENTIAL_KEY}))(?![A-Za-z0-9])["']?\\s*[:=：]\\s*${ASSIGNED_VALUE}`,
      "gi",
    ),
    capture: true,
  },
];

/**
 * Report what kind of secret sits on which line. Values are never echoed back.
 * Covers Bearer tokens, key/value assignments (including pure-letter or
 * pure-digit passwords and `*_SECRET*` names), cloud keys, JWTs and private keys.
 */
export function scanSecrets(text: string): SecretFinding[] {
  const findings: SecretFinding[] = [];
  const lines = text.split(/\r?\n/);
  lines.forEach((line, index) => {
    for (const { type, pattern, capture } of SECRET_PATTERNS) {
      pattern.lastIndex = 0;
      if (capture) {
        for (const match of line.matchAll(pattern)) {
          const raw = type === "credential_assignment" ? match.slice(2) : match.slice(1);
          const value = raw.find(item => item !== undefined)?.trim() ?? "";
          const explicit = type === "url_credentials" || type === "credential_flag";
          const placeholder = /^(?:<[^>]+>|\$\{[^}]+\}|\$[a-z_]\w*|\*{3,}|\[redacted\])$/i;
          if (explicit ? value && !placeholder.test(value) : looksLikeCredentialValue(value)) {
            findings.push({ type, line: index + 1 });
          }
        }
        continue;
      }
      pattern.lastIndex = 0;
      if (pattern.test(line)) findings.push({ type, line: index + 1 });
    }
  });
  return findings;
}

// ---------------------------------------------------------------------------
// Titles, slugs, front matter, tags, index
// ---------------------------------------------------------------------------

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

/** A safe, collision-resistant file-name segment for one session id. */
function sessionFileSlug(session: string): string {
  const safe = session.replace(/[^\w-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32) || "session";
  const digest = createHash("sha256").update(session).digest("hex").slice(0, 6);
  return `${safe}-${digest}`;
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

/**
 * Parse a `tags:` front matter list, quote-aware so a tag containing a comma,
 * quote, space or `]` survives the round trip. Old unquoted lists stay readable.
 */
function parseTags(value: string | undefined): string[] {
  if (!value) return [];
  let text = value.trim();
  if (text.startsWith("[") && text.endsWith("]")) text = text.slice(1, -1);
  const tags: string[] = [];
  let index = 0;
  while (index < text.length) {
    while (index < text.length && /[\s,]/.test(text[index])) index += 1;
    if (index >= text.length) break;
    if (text[index] === '"') {
      let cursor = index + 1;
      let escaped = false;
      let closed = false;
      for (; cursor < text.length; cursor += 1) {
        const char = text[cursor];
        if (escaped) {
          escaped = false;
          continue;
        }
        if (char === "\\") {
          escaped = true;
          continue;
        }
        if (char === '"') {
          closed = true;
          break;
        }
      }
      const raw = text.slice(index, closed ? cursor + 1 : text.length);
      try {
        const parsed: unknown = JSON.parse(raw);
        if (typeof parsed === "string" && parsed.trim()) tags.push(parsed.trim());
      } catch {
        const fallback = raw.replace(/^"|"$/g, "").trim();
        if (fallback) tags.push(fallback);
      }
      index = cursor + 1;
      while (index < text.length && text[index] !== ",") index += 1;
      index += 1;
      continue;
    }
    let end = text.indexOf(",", index);
    if (end < 0) end = text.length;
    const tag = text.slice(index, end).trim().replace(/^['"](.*)['"]$/, "$1").trim();
    if (tag) tags.push(tag);
    index = end + 1;
  }
  return tags;
}

/** Simple tags stay bare; anything that could break the list gets JSON quoting. */
function renderTags(tags: string[]): string {
  return `[${tags.map((tag) => (/[, "'\[\]\s]/.test(tag) ? JSON.stringify(tag) : tag)).join(", ")}]`;
}

function escapeTableCell(value: string): string {
  return value.replace(/\r\n|\r|\n/g, " ").replace(/\|/g, "\\|");
}

/** Fold a one-line field the way it is stored: newlines become spaces, ends trimmed. */
function singleLine(value: string): string {
  return value.replace(NOTE_FOLD, " ").trim();
}

function cleanLineList(items: string[]): string[] {
  return items.map(singleLine).filter((item) => item.length > 0);
}

function cleanTags(items: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items.map(singleLine)) {
    if (!item || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return out;
}

function cleanBlockList(items: string[]): string[] {
  return items.map((item) => item.trim()).filter((item) => item.length > 0);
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

// ---------------------------------------------------------------------------
// Fences, headings, gaps
// ---------------------------------------------------------------------------

type GapSpec = { key: string; label: string; how: string };

/** The gaps of a thin document (no body): the structured fields it left out. */
const FIELD_GAPS: Record<string, GapSpec> = {
  steps: { key: "steps", label: "步骤", how: "把跑过的命令连同期望输出写进 body" },
  pitfalls: { key: "pitfalls", label: "坑", how: "写清谁在什么时候把什么判错了" },
  evidence: { key: "evidence", label: "证据", how: "贴实测输出原文，或给出数据／日志路径" },
  verified_scope: { key: "verified_scope", label: "验证范围", how: "补 verified_scope：哪条路径已实测、哪条未验证" },
  record_paths: { key: "record_paths", label: "原始记录", how: "补 record_paths：会话笔记、日志、数据落点" },
};

/**
 * Six optional topics for the author's review, with a suggested heading and the
 * wordings that count as the same section. Detection is deterministic: the
 * cleaned heading equals a name, or starts with a long name (>= 4 chars), or
 * starts with a short name followed by a boundary (space, colon, bracket, dash).
 * That keeps a sentence such as "为什么本文没有故障速查" from satisfying
 * anything, while "故障速查（按现象）" and "决策与判定顺序说明" still count.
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

type Fence = { char: string; len: number };
type BodyLine = { text: string; inFence: boolean; heading?: { level: number; title: string } };

/** Line-by-line fence state machine: ``` and ~~~ fences, 3+ chars, unclosed runs to EOF. */
function scanBody(body: string): BodyLine[] {
  const lines = body.split(/\r?\n/);
  const result: BodyLine[] = [];
  let fence: Fence | undefined;
  for (const line of lines) {
    if (!fence) {
      const opener = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (opener && !(opener[1][0] === "`" && opener[2].includes("`"))) {
        fence = { char: opener[1][0], len: opener[1].length };
        result.push({ text: line, inFence: true });
        continue;
      }
      const heading = /^(#{1,6})[ \t\u3000]+(.+?)\s*$/.exec(line);
      result.push({
        text: line,
        inFence: false,
        ...(heading ? { heading: { level: heading[1].length, title: heading[2] } } : {}),
      });
    } else {
      const closeRe = new RegExp(`^ {0,3}${fence.char}{${fence.len},}[ \\t]*$`);
      if (closeRe.test(line)) fence = undefined;
      result.push({ text: line, inFence: true });
    }
  }
  return result;
}

/** Does this text open at least one fenced code block (closed or not)? */
function hasFenceBlock(text: string): boolean {
  return scanBody(text).some((line) => line.inFence);
}

/**
 * Clean a heading for section matching: strip whitespace, leading/trailing
 * emphasis/backticks, leading `#`/list markers, leading numbering and trailing
 * punctuation, repeating until stable.
 */
function cleanHeading(raw: string): string {
  let text = raw;
  for (let round = 0; round < 20; round += 1) {
    const before = text;
    text = text.trim();
    text = text.replace(/^[*_`~\s]+/, "").replace(/[*_`~\s]+$/, "");
    text = text.replace(/^[#>*_`~\-+•·]+/, "");
    text = text.replace(/^[（(【\[]\s*(?:[一二三四五六七八九十]+|\d+)\s*[）)】\]]\s*/, "");
    text = text.replace(
      /^(?:[一二三四五六七八九十]+[、.]|\d+(?:\.\d+)*[.、)）:：]|第[一二三四五六七八九十\d]+步)\s*/,
      "",
    );
    text = text.replace(/^[*_`~\s:：。.;；]+/, "").replace(/[*_`~\s:：。.;；]+$/, "");
    text = text.trim();
    if (text === before) break;
  }
  return text;
}

function headingMatches(cleaned: string, names: string[]): boolean {
  for (const name of names) {
    if (cleaned === name) return true;
    if (!cleaned.startsWith(name)) continue;
    if (name.length >= 4) return true;
    const rest = cleaned.slice(name.length);
    if (rest.length === 0 || /^[\s:：(\-（—]/.test(rest)) return true;
  }
  return false;
}

/**
 * A section is satisfied only by a heading whose own section has non-empty
 * content (a sub-heading or a fenced block counts as content; a heading with
 * nothing under it does not). "不适用" is non-empty and satisfies it.
 */
function bodySections(body: string): Array<{ title: string; content: string }> {
  const lines = scanBody(body);
  const headings: Array<{ index: number; level: number; title: string }> = [];
  lines.forEach((line, index) => {
    if (line.heading) headings.push({ index, level: line.heading.level, title: line.heading.title });
  });
  return headings.map((heading, position) => {
    let end = lines.length;
    for (let next = position + 1; next < headings.length; next += 1) {
      if (headings[next].level <= heading.level) {
        end = headings[next].index;
        break;
      }
    }
    const content = lines
      .slice(heading.index + 1, end)
      .map((line) => line.text)
      .join("\n")
      .trim();
    return { title: heading.title, content };
  });
}

/** `full` when the caller sent a free-form body, `thin` otherwise. */
export function tierOf(content: Pick<CaptureContent, "body">): "thin" | "full" {
  return content.body && content.body.trim().length > 0 ? "full" : "thin";
}

/**
 * Which of the fields a thin document (no body) left out. A free-form body
 * already carries them, so a full document reports nothing missing here.
 */
export function missingFields(content: CaptureContent): string[] {
  if (content.body && content.body.trim().length > 0) return [];
  const missing: string[] = [];
  if (content.steps.length === 0) missing.push("steps");
  if (content.pitfalls.length === 0) missing.push("pitfalls");
  if (!content.evidence) missing.push("evidence");
  return missing;
}

/**
 * The gaps named in the document, in the receipt and in the uploaded body.
 * A thin document is checked on steps/pitfalls/evidence only, a full document
 * on verified_scope and record_paths. Heading choices are editorial advice.
 */
export function gapFields(content: CaptureContent): GapSpec[] {
  if (tierOf(content) === "thin") {
    return missingFields(content).map((field) => FIELD_GAPS[field]);
  }
  const gaps: GapSpec[] = [];
  if (!content.verified_scope) gaps.push(FIELD_GAPS.verified_scope);
  if ((content.record_paths ?? []).length === 0) gaps.push(FIELD_GAPS.record_paths);
  return gaps;
}

/** Optional review topics only. Agents may cover them in another structure. */
export function sectionSuggestions(content: Pick<CaptureContent, "body">): GapSpec[] {
  if (!content.body?.trim()) return [];
  const gaps: GapSpec[] = [];
  const sections = bodySections(content.body);
  for (const section of BODY_SECTIONS) {
    const satisfied = sections.some(
      (candidate) => candidate.content.length > 0 && headingMatches(cleanHeading(candidate.title), section.names),
    );
    if (!satisfied) gaps.push({ key: section.key, label: section.label, how: section.how });
  }
  return gaps;
}

/** How many places the body still says a value has to be filled in (`[补：]` or `[补:]`). */
function bodyGapCount(body: string | undefined): number {
  return body ? (body.match(/\[补[：:]\]/g) ?? []).length : 0;
}

const VERIFICATION_MARKER = /\[待验证\]|\[补[：:]\]/;

/** All text that can carry a "not verified yet" marker. */
function markerText(content: CaptureContent): string {
  return [
    content.title,
    content.source ?? "",
    content.tags.join("\n"),
    ...fieldTexts(content).map(([, value]) => value),
  ].join("\n");
}

// ---------------------------------------------------------------------------
// Attachment table / body splitting
// ---------------------------------------------------------------------------

type AttachmentEntry = { name: string; purpose: string };

const ATTACHMENT_HEADING = /^##[ \t]+附件[ \t]*$/;

/** True when a field contains a top-level (not fenced) `## 附件` heading. */
function hasTopLevelAttachmentHeading(text: string): boolean {
  return scanBody(text).some((line) => !line.inFence && ATTACHMENT_HEADING.test(line.text));
}

/**
 * Split the server-owned 附件 section off the body. Only a top-level
 * (fence-aware) exact `## 附件` heading counts, and only the last one whose
 * remainder is a numbered table or `无` — a body may legitimately contain
 * `## 附件说明` or a fenced example of the server section.
 */
function splitAttachments(body: string): { main: string; section?: string } {
  const lines = body.split(/\r?\n/);
  const candidates: number[] = [];
  let fence: Fence | undefined;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (!fence) {
      const opener = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (opener && !(opener[1][0] === "`" && opener[2].includes("`"))) {
        fence = { char: opener[1][0], len: opener[1].length };
        continue;
      }
      if (ATTACHMENT_HEADING.test(line)) candidates.push(index);
    } else {
      const closeRe = new RegExp(`^ {0,3}${fence.char}{${fence.len},}[ \\t]*$`);
      if (closeRe.test(line)) fence = undefined;
    }
  }
  let chosen: number | undefined;
  for (const index of candidates) {
    const rest = lines.slice(index + 1).join("\n");
    const hasTable = rest.split("\n").some((line) => /^\s*\d+\.\s*`/.test(line));
    if (hasTable || rest.trim() === "无") chosen = index;
  }
  if (chosen === undefined) return { main: body.trim() };
  return {
    main: lines.slice(0, chosen).join("\n").trim(),
    section: lines.slice(chosen + 1).join("\n"),
  };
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

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

/**
 * Render the body from the fields. The core shape is fixed, so a reader always
 * knows where the environment and the conclusion are; a section with nothing
 * in it is left out. A free-form body follows verbatim, and the gaps the
 * server can see are named at the end.
 */
function renderBody(content: CaptureContent, gaps: Pick<GapSpec, "label">[]): string {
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
  if (gaps.length > 0) blocks.push(`> 未记录：${gaps.map((gap) => gap.label).join("、")}`);
  return blocks.join("\n\n");
}

export function renderDocument(content: CaptureContent, attachments: AttachmentEntry[], gaps: Pick<GapSpec, "label">[] = gapFields(content)): string {
  const front = [
    "---",
    `title: ${singleLine(content.title)}`,
    `kind: ${content.kind}`,
    `status: ${content.status}`,
    `date: ${content.date ?? ""}`,
    ...(content.source ? [`source: ${singleLine(content.source)}`] : []),
    `tags: ${renderTags(content.tags)}`,
    "---",
    "",
  ].join("\n");
  const section = attachments.length
    ? attachments.map((attachment, index) => `${index + 1}. \`${attachment.name}\` — ${attachment.purpose}`).join("\n")
    : "无";
  return `${front}${renderBody(content, gaps)}\n\n## 附件\n\n${section}\n`;
}

function renderIndex(records: KnowledgeDocument[]): string {
  const lines = [
    "# 知识索引",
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
    lines.push(`| ${record.date} | ${KIND_LABELS[record.kind]} | ${record.status} | ${escapeTableCell(record.title)} | [${record.path}](${link}) |`);
  }
  return `${lines.join("\n")}\n`;
}

function writeAtomic(path: string, body: string, mode?: number): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, body, { flag: "wx", mode });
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

function isKind(value: unknown): value is KnowledgeKind {
  return typeof value === "string" && (KNOWLEDGE_KINDS as readonly string[]).includes(value);
}

function isStatus(value: unknown): value is KnowledgeStatus {
  return typeof value === "string" && (KNOWLEDGE_STATUSES as readonly string[]).includes(value);
}

function isDate(value: unknown): value is string {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value);
}

/** Where the structured record of a document lives, given the document's absolute path. */
export function recordPathFor(absolute: string): string {
  return join(dirname(absolute), basename(absolute, ".md"), RECORD_FILE);
}

/** Only a missing sidecar identifies Markdown-only history. Never treat damage as absence. */
export function readRecord(absolute: string): DocumentRecord | undefined {
  const file = recordPathFor(absolute);
  try {
    const info = lstatSync(file, { throwIfNoEntry: false });
    if (!info) return undefined;
    if (info.isFile()) return recordSchema.parse(JSON.parse(readFileSync(file, "utf8")));
  } catch {
    // Do not include the raw record or parser diagnostics in the tool response.
  }
  throw versionConflict("invalid_record");
}

// ---------------------------------------------------------------------------
// Input normalization and update merge
// ---------------------------------------------------------------------------

type NormalizedInput = {
  kind?: KnowledgeKind;
  title?: string;
  status?: KnowledgeStatus;
  conclusion?: string;
  environment?: string[];
  conditions?: string;
  steps?: string[];
  evidence?: string;
  pitfalls?: string[];
  body?: string;
  verified_scope?: string;
  record_paths?: string[];
  tags?: string[];
  date?: string;
  source?: string;
  attachments?: Array<{ name: string; content: string; purpose: string }>;
  remove_attachments?: string[];
  update?: string;
};

/**
 * Fold and trim every field once, preserving the difference between "omitted"
 * (undefined, stays undefined) and "sent empty" (`""` / `[]`, stays empty).
 */
function normalizeInput(input: CaptureInput): NormalizedInput {
  const out: NormalizedInput = {};
  if (input.kind !== undefined) out.kind = input.kind;
  if (input.title !== undefined) out.title = singleLine(input.title);
  if (input.status !== undefined) out.status = input.status;
  if (input.conclusion !== undefined) out.conclusion = input.conclusion.trim();
  if (input.environment !== undefined) out.environment = cleanLineList(input.environment);
  if (input.conditions !== undefined) out.conditions = input.conditions.trim();
  if (input.steps !== undefined) out.steps = cleanBlockList(input.steps);
  if (input.evidence !== undefined) out.evidence = input.evidence.trim();
  if (input.pitfalls !== undefined) out.pitfalls = cleanBlockList(input.pitfalls);
  if (input.body !== undefined) out.body = input.body.trim();
  if (input.verified_scope !== undefined) out.verified_scope = input.verified_scope.trim();
  if (input.record_paths !== undefined) out.record_paths = cleanLineList(input.record_paths);
  if (input.tags !== undefined) out.tags = cleanTags(input.tags);
  if (input.date !== undefined) out.date = input.date;
  if (input.source !== undefined) out.source = singleLine(input.source);
  if (input.attachments !== undefined) {
    out.attachments = input.attachments.map((attachment) => ({
      name: attachment.name.trim(),
      content: attachment.content,
      purpose: singleLine(attachment.purpose),
    }));
  }
  if (input.remove_attachments !== undefined) {
    out.remove_attachments = input.remove_attachments.map((name) => name.trim()).filter((name) => name.length > 0);
  }
  if (input.update !== undefined) out.update = input.update.trim();
  return out;
}

/**
 * What an update inherits. An omitted field means "keep what is stored"; an
 * explicitly empty list or empty string means "clear it" and is returned as
 * empty (the caller then rejects an empty required field). `inherited` names
 * every field whose stored value was reused because the caller left it out.
 */
export function mergeForUpdate(patch: CaptureInput, previous: Partial<CaptureContent>): { content: CaptureContent; inherited: string[] } {
  const next = normalizeInput(patch);
  const prev = normalizeInput(previous as CaptureInput);
  const inherited: string[] = [];

  const takeText = (key: "title" | "source" | "conclusion" | "conditions" | "evidence" | "body" | "verified_scope", provided: string | undefined, stored: string | undefined): string | undefined => {
    if (provided !== undefined) return provided;
    if (stored !== undefined && stored.length > 0) {
      inherited.push(key);
      return stored;
    }
    return undefined;
  };
  const takeList = (key: "environment" | "steps" | "pitfalls" | "record_paths" | "tags", provided: string[] | undefined, stored: string[] | undefined): string[] => {
    if (provided !== undefined) return provided;
    if (stored && stored.length > 0) {
      inherited.push(key);
      return stored;
    }
    return [];
  };

  // Schema order keeps the receipt stable and readable.
  if (next.kind === undefined && prev.kind !== undefined) inherited.push("kind");
  const kind = next.kind ?? prev.kind;
  const title = takeText("title", next.title, prev.title) ?? "";
  if (next.status === undefined && prev.status !== undefined) inherited.push("status");
  const status = next.status ?? prev.status;
  const conclusion = takeText("conclusion", next.conclusion, prev.conclusion) ?? "";
  const environment = takeList("environment", next.environment, prev.environment);
  const conditions = takeText("conditions", next.conditions, prev.conditions);
  const steps = takeList("steps", next.steps, prev.steps);
  const evidence = takeText("evidence", next.evidence, prev.evidence);
  const pitfalls = takeList("pitfalls", next.pitfalls, prev.pitfalls);
  const body = takeText("body", next.body, prev.body);
  const verified_scope = takeText("verified_scope", next.verified_scope, prev.verified_scope);
  const record_paths = takeList("record_paths", next.record_paths, prev.record_paths);
  const tags = takeList("tags", next.tags, prev.tags);
  if (next.date === undefined && prev.date !== undefined) inherited.push("date");
  const date = next.date ?? prev.date;
  const source = takeText("source", next.source, prev.source);

  const content: CaptureContent = {
    kind: kind as KnowledgeKind,
    title,
    status: status as KnowledgeStatus,
    conclusion,
    environment,
    ...(conditions ? { conditions } : {}),
    steps,
    ...(evidence ? { evidence } : {}),
    pitfalls,
    ...(body ? { body } : {}),
    ...(verified_scope ? { verified_scope } : {}),
    record_paths,
    tags,
    ...(date !== undefined ? { date } : {}),
    ...(source ? { source } : {}),
    attachments: next.attachments ?? [],
    remove_attachments: next.remove_attachments ?? [],
    ...(next.update ? { update: next.update } : {}),
  };
  return { content, inherited };
}

// ---------------------------------------------------------------------------
// Note hashing
// ---------------------------------------------------------------------------

function noteHash(date: string, label: string, content: string): string {
  return createHash("sha256").update(`${date}\u0000${label}\u0000${content}`).digest("hex");
}

type ConfirmedNote = { path: string; id: string; legacyHash?: string };
type NoteEntry = { date: string; label: string; content: string; confirmed?: ConfirmedNote };

// The local marker keeps new notes outside both legacy prefix and content-hash rules.
// Include the path and text in the ID so edited or copied evidence requires a fresh read.
const NOTE_MARKER = / <!--rdk-note:([a-f0-9-]{36})-->$/;

function noteId(path: string, date: string, content: string, nonce: string): string {
  return createHash("sha256").update(`${path}\0${date}\0${content}\0${nonce}`).digest("hex");
}

/** A manually edited log may lack its final newline. Check only the last byte. */
function appendNoteLine(path: string, line: string): void {
  const fd = openSync(path, "a+");
  try {
    const { size } = fstatSync(fd);
    const last = Buffer.alloc(1);
    if (size) readSync(fd, last, 0, 1, size - 1);
    const separator = size && last[0] !== 0x0a ? "\n" : "";
    appendFileSync(fd, `${separator}${line}\n`);
  } finally {
    closeSync(fd);
  }
}

function parseNoteEntries(path: string, text: string): NoteEntry[] {
  const entries: NoteEntry[] = [];
  const occurrences = new Map<string, number>();
  for (const line of text.split(/\r?\n/)) {
    const match = /^- (\d{4}-\d{2}-\d{2}) \[([^\]]+)\] ([\s\S]*)$/.exec(line);
    if (!match) continue;
    const [, date, label, content] = match;
    const entry: NoteEntry = { date, label, content };
    if (label === "已确认") {
      const marker = NOTE_MARKER.exec(content);
      if (marker) {
        entry.content = content.slice(0, marker.index);
        entry.confirmed = { path, id: noteId(path, date, entry.content, marker[1]) };
      } else {
        const legacyHash = noteHash(date, label, content.trim());
        const occurrence = occurrences.get(legacyHash) ?? 0;
        occurrences.set(legacyHash, occurrence + 1);
        entry.confirmed = { path, legacyHash, id: noteId(path, date, content.trim(), String(occurrence)) };
      }
    }
    entries.push(entry);
  }
  return entries;
}

// ---------------------------------------------------------------------------
// Search helpers
// ---------------------------------------------------------------------------

// Server-rendered skeleton headings: every one of these is dropped from the
// searchable text so querying 记录/证据/附件/结论 does not hit the whole library.
const SKELETON_PREFIX = ["结论", "环境"];
const SKELETON_OPTIONAL = ["适用条件", "状态与验证范围", "步骤", "证据", "坑"];

/**
 * The searchable content of a rendered markdown body: server skeleton heading
 * lines, the `> 未记录：…` line, the trailing `## 原始记录` list and the
 * server-owned `## 附件` section are removed; every other line — the structured
 * fields' content and the caller's free body — is kept. Deriving this from the
 * markdown (rather than the record) means an edit made outside the tool is
 * picked up by the next search, and a legacy document without a record works
 * the same way. The sidecar can disambiguate a caller's own list named 原始记录.
 */
function searchableContent(body: string, recordPaths?: string[]): string {
  const lines = body.split(/\r?\n/);
  type Heading = { index: number; title: string };
  const headings: Heading[] = [];
  let fence: Fence | undefined;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (!fence) {
      const opener = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (opener && !(opener[1][0] === "`" && opener[2].includes("`"))) {
        fence = { char: opener[1][0], len: opener[1].length };
        continue;
      }
      const heading = /^##[ \t]+(.+?)\s*$/.exec(line);
      if (heading) headings.push({ index, title: heading[1].trim() });
    } else {
      const closeRe = new RegExp(`^ {0,3}${fence.char}{${fence.len},}[ \\t]*$`);
      if (closeRe.test(line)) fence = undefined;
    }
  }

  // The server-owned 附件 section is always last.
  let attachmentIndex = -1;
  for (let position = headings.length - 1; position >= 0; position -= 1) {
    if (headings[position].title === "附件") {
      attachmentIndex = headings[position].index;
      break;
    }
  }
  const stopAt = attachmentIndex >= 0 ? attachmentIndex : lines.length;

  // A trailing `## 原始记录` section is server-rendered when record_paths is
  // non-empty: its list may be followed by one server-rendered gap footer.
  let recordPathsIndex = -1;
  for (let position = headings.length - 1; position >= 0; position -= 1) {
    const heading = headings[position];
    if (heading.title !== "原始记录" || heading.index >= stopAt) continue;
    const remainder = lines.slice(heading.index + 1, stopAt).filter((line) => line.trim().length > 0);
    if (/^>\s*未记录[:：]/.test(remainder.at(-1) ?? "")) remainder.pop();
    if (remainder.length && remainder.every((line) => /^\s*-\s+/.test(line))) {
      if (recordPaths && (recordPaths.length !== remainder.length ||
          recordPaths.some((path, i) => remainder[i] !== `- ${path}`))) break;
      recordPathsIndex = heading.index;
      break;
    }
  }

  const drop = new Set<number>();
  if (headings.length > 0 && headings[0].title === SKELETON_PREFIX[0]) {
    // Consume the server prefix: 结论, 环境, then any subset of the optional
    // sections in their fixed render order. The first heading after that is
    // caller content and stays untouched, even if it looks like a skeleton name.
    let prefix = 0;
    let optional = 0;
    let started = false;
    for (const heading of headings) {
      if (prefix < SKELETON_PREFIX.length) {
        if (heading.title === SKELETON_PREFIX[prefix]) {
          drop.add(heading.index);
          prefix += 1;
          if (prefix === SKELETON_PREFIX.length) started = true;
        } else break;
        continue;
      }
      if (!started) break;
      let found = -1;
      for (let candidate = optional; candidate < SKELETON_OPTIONAL.length; candidate += 1) {
        if (SKELETON_OPTIONAL[candidate] === heading.title) {
          found = candidate;
          break;
        }
      }
      if (found < 0) break;
      drop.add(heading.index);
      optional = found + 1;
    }
  }

  const kept: string[] = [];
  let inFence = false;
  let fenceState: Fence | undefined;
  for (let index = 0; index < lines.length; index += 1) {
    if (index >= stopAt || (recordPathsIndex >= 0 && index >= recordPathsIndex)) break;
    const line = lines[index];
    if (!fenceState) {
      const opener = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (opener && !(opener[1][0] === "`" && opener[2].includes("`"))) {
        fenceState = { char: opener[1][0], len: opener[1].length };
        inFence = true;
        kept.push(line);
        continue;
      }
      inFence = false;
    } else {
      const closeRe = new RegExp(`^ {0,3}${fenceState.char}{${fenceState.len},}[ \\t]*$`);
      if (closeRe.test(line)) {
        fenceState = undefined;
        inFence = false;
      }
      kept.push(line);
      continue;
    }
    if (drop.has(index)) continue;
    if (!inFence && /^>\s*未记录[:：]/.test(line.trim())) continue;
    kept.push(line);
  }
  return kept.join("\n").trim();
}

/** Single CJK stop characters that must never turn into a match-all query. */
const SINGLE_CJK_STOP = new Set(["的", "了", "吗", "呢", "啊", "吧", "把", "是", "有", "个", "和", "或", "在", "给", "去", "到", "太", "很"]);

function statusRank(status: string): number {
  return status === "verified" ? 3 : status === "unverified" ? 2 : status === "draft" ? 1 : 0;
}

/**
 * Knowledge-local matcher: long ASCII tokens get a trailing boundary so
 * `hrt_model_exec` no longer matches `hrt_model_executor`. Short tokens and
 * CJK tokens keep the shared lexical behavior; `lexical.ts` is untouched.
 */
function knowledgeMatcher(token: string): (text: string) => boolean {
  if (!/^[a-z0-9][a-z0-9_.-]*$/.test(token)) return (text) => text.includes(token);
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern =
    token.length > 3 ? new RegExp(`(?<![a-z0-9])${escaped}(?![a-z0-9])`) : new RegExp(`(?<![a-z])${escaped}(?![a-z])`);
  return (text) => pattern.test(text);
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

// ---------------------------------------------------------------------------
// The store
// ---------------------------------------------------------------------------

type LegacySection = { title: string; lineStart: number; content: string };

/** Top-level `##` sections outside fences, with the line they start on. */
function topLevelSections(body: string): LegacySection[] {
  const lines = scanBody(body);
  const headings: Array<{ index: number; title: string }> = [];
  lines.forEach((line, index) => {
    if (!line.inFence && line.heading?.level === 2) headings.push({ index, title: line.heading.title });
  });
  return headings.map((heading, position) => {
    const end = position + 1 < headings.length ? headings[position + 1].index : lines.length;
    return {
      title: heading.title,
      lineStart: heading.index,
      content: lines.slice(heading.index + 1, end).map((line) => line.text).join("\n").trim(),
    };
  });
}

/** The renderer writes environment as one contiguous list. Free prose may follow without a heading. */
function searchFields(body: string): Pick<KnowledgeDocument, "environment" | "conclusion" | "conditions" | "verifiedScope"> {
  const [conclusion, environment, ...sections] = topLevelSections(body);
  if (conclusion?.title !== "结论" || environment?.title !== "环境") return {};
  const items: string[] = [];
  for (const line of environment.content.split(/\r?\n/)) {
    if (!line.startsWith("- ")) break;
    items.push(line.slice(2).trim());
  }
  const scope = sections.find((section) => section.title === "状态与验证范围");
  return {
    environment: items.length ? items : undefined,
    conclusion: VERIFICATION_MARKER.test(body) ? undefined : conclusion.content,
    conditions: sections.find(section => section.title === "适用条件")?.content,
    verifiedScope: scope?.content,
  };
}

function parseBullets(content: string): string[] | undefined {
  const items: string[] = [];
  for (const line of content.split(/\r?\n/)) {
    if (!line.trim()) continue;
    if (line.startsWith("- ")) {
      items.push(line.slice(2).trim());
    } else if (items.length > 0) {
      items[items.length - 1] += `\n${line.trim()}`;
    } else {
      return undefined;
    }
  }
  return items;
}

function parseNumberedSteps(content: string): string[] | undefined {
  const steps: string[] = [];
  for (const line of content.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const match = /^\d+\.\s+(.*)$/.exec(line);
    if (match) {
      steps.push(match[1].trim());
    } else if (steps.length > 0) {
      steps[steps.length - 1] += `\n${line.trim()}`;
    } else {
      return undefined;
    }
  }
  return steps;
}

/**
 * Recover the structured fields of an old document whose markdown was rendered
 * by the server but which has no `.capture.json` (an untagged dev build or a
 * hand-written skeleton). The core sections come first in a fixed order, then
 * an optional free body, then `## 原始记录` and the gap line. Anything after
 * the recognised core sections is kept verbatim as `body`; a document that does
 * not start with `## 结论` + `## 环境` is not treated as a rendered skeleton.
 */
function parseRenderedLegacyBody(rawBody: string): Partial<CaptureContent> | undefined {
  let body = rawBody.trim();
  const lines = body.split(/\r?\n/);
  while (lines.length > 0 && !lines[lines.length - 1].trim()) lines.pop();
  if (lines.length > 0 && /^> 未记录：/.test(lines[lines.length - 1].trim())) lines.pop();
  body = lines.join("\n").trim();
  const sections = topLevelSections(body);
  if (sections.length < 2) return undefined;
  if (cleanHeading(sections[0].title) !== "结论" || cleanHeading(sections[1].title) !== "环境") return undefined;
  const conclusion = sections[0].content.trim();
  const environment = parseBullets(sections[1].content);
  if (!conclusion || !environment || environment.length === 0) return undefined;

  const coreOrder = ["适用条件", "状态与验证范围", "步骤", "证据", "坑", "原始记录"];
  let lastOrder = -1;
  let freeBody = "";
  const parsed: Partial<CaptureContent> = { conclusion, environment };
  for (let index = 2; index < sections.length; index += 1) {
    const section = sections[index];
    const title = cleanHeading(section.title);
    const order = coreOrder.indexOf(title);
    if (title === "原始记录" && order > lastOrder) {
      const paths = parseBullets(section.content);
      if (paths === undefined) return undefined;
      parsed.record_paths = paths;
      lastOrder = order;
      continue;
    }
    if (order < 0 || order <= lastOrder) {
      // A six-section body, a custom heading or an out-of-order core heading:
      // from here on the markdown belongs to the caller's free body.
      freeBody = lines.slice(section.lineStart).join("\n").trim();
      break;
    }
    if (title === "适用条件") {
      parsed.conditions = section.content;
    } else if (title === "状态与验证范围") {
      parsed.verified_scope = section.content;
    } else if (title === "步骤") {
      const steps = parseNumberedSteps(section.content);
      if (steps === undefined) return undefined;
      parsed.steps = steps;
    } else if (title === "证据") {
      parsed.evidence = section.content;
    } else if (title === "坑") {
      const pitfalls = parseBullets(section.content);
      if (pitfalls === undefined) return undefined;
      parsed.pitfalls = pitfalls;
    }
    lastOrder = order;
  }
  return { ...parsed, ...(freeBody ? { body: freeBody } : {}) };
}

function versionConflict(reason: "version_conflict" | "invalid_record" = "version_conflict"): KnowledgeError {
  const problem = reason === "invalid_record" ? ".capture.json 损坏或无法读取" : "文档或附件与 .capture.json 中的记录不一致";
  return new KnowledgeError("invalid_document",
    `${problem}。请用 get_knowledge 查看当前内容，保留原件，用新标题另存经核对的文档，或从备份恢复同一版本的文档、附件和记录。`,
    { reason });
}

function reuseView(path: string, body: string, fields?: DocumentRecord): Record<string, unknown> {
  const unavailable = { path, available: false };
  if (fields?.status !== "verified") return unavailable;
  if (VERIFICATION_MARKER.test(body) || scopeConflicts(fields.verified_scope)) return unavailable;
  const result: Record<string, unknown> = {
    path, available: true, status: "verified", date: fields.date, environment: fields.environment, conditions: fields.conditions,
    conclusion: fields.conclusion, verified_scope: fields.verified_scope,
  };
  const omitted: string[] = [];
  // Project-relative filenames can be necessary conditions (e.g. package.json).
  // Do not bring back absolute log paths through an otherwise useful field.
  const privatePaths = fields.record_paths.filter(p => /^(?:[A-Za-z]:|~|[\\/]|file:|\.\.[\\/])/.test(p));
  const safe = (value: unknown) => {
    const text = (Array.isArray(value) ? value : [value]).join("\n");
    return !privatePaths.some(p => text.includes(p)) && !scanSecrets(text).length;
  };
  // Reserve room for the omitted list. Never return a partial shell command.
  const fits = () => JSON.stringify(result, null, 2).length <= 2100;
  if (!fits() || !Object.values(result).every(safe)) return unavailable;
  for (const key of ["evidence", "pitfalls", "steps"] as const) {
    if (!fields[key]?.length) continue;
    result[key] = fields[key];
    if (!fits() || !safe(fields[key])) {
      delete result[key];
      omitted.push(key);
    }
  }
  return { ...result, ...(omitted.length ? { omitted } : {}) };
}

export class KnowledgeStore {
  constructor(readonly root: string = defaultKnowledgeRoot()) {}

  // ----- path safety ------------------------------------------------------

  /**
   * Resolve a path through symlinks: walk up to the nearest existing ancestor,
   * realpath it, then re-append the non-existing suffix. A dangling symlink is
   * rejected rather than followed.
   */
  private toRealPath(absolute: string): string {
    const target = resolve(absolute);
    const suffix: string[] = [];
    let probe = target;
    for (;;) {
      try {
        const real = realpathSync(probe);
        return suffix.length ? join(real, ...suffix.reverse()) : real;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "ENOENT" && code !== "ENOTDIR") {
          throw new KnowledgeError("invalid_input", "Path cannot be resolved safely inside the knowledge root.");
        }
        try {
          if (lstatSync(probe).isSymbolicLink()) {
            throw new KnowledgeError("invalid_input", "Path goes through a symlink that cannot be resolved inside the knowledge root.");
          }
        } catch (lstatError) {
          if (lstatError instanceof KnowledgeError) throw lstatError;
          /* lstat ENOENT is expected for a path that does not exist yet */
        }
        const parent = dirname(probe);
        if (parent === probe) return target;
        suffix.push(basename(probe));
        probe = parent;
      }
    }
  }

  /** Throw unless the real path of `absolute` (resolving symlinks) stays in the root. */
  private assertRealInside(absolute: string): void {
    const realRoot = this.toRealPath(resolve(this.root));
    const realTarget = this.toRealPath(absolute);
    if (realTarget !== realRoot && !realTarget.startsWith(realRoot + sep)) {
      throw new KnowledgeError("invalid_input", "Path must stay inside the knowledge root.");
    }
  }

  private isRealInside(absolute: string): boolean {
    try {
      this.assertRealInside(absolute);
      return true;
    } catch {
      return false;
    }
  }

  /** Resolve a caller-supplied relative path inside the root, or refuse it. */
  private inside(relativePath: string): string {
    if (relativePath.includes("\u0000") || /^[a-zA-Z]:[\\/]/.test(relativePath) || relativePath.startsWith("/") || relativePath.startsWith("\\")) {
      throw new KnowledgeError("invalid_input", "Path must be relative to the knowledge root.");
    }
    const root = resolve(this.root);
    const target = resolve(root, relativePath);
    if (target !== root && !target.startsWith(root + sep)) {
      throw new KnowledgeError("invalid_input", "Path must stay inside the knowledge root.");
    }
    this.assertRealInside(target);
    return target;
  }

  private relative(absolute: string): string {
    return relative(this.root, absolute).split(sep).join("/");
  }

  private documentPath(kind: KnowledgeKind, stem: string): string {
    return join(DOCS_DIR, kind, `${stem}.md`);
  }

  private pathExists(absolute: string): boolean {
    try {
      lstatSync(absolute);
      return true;
    } catch {
      return false;
    }
  }

  /** A path that exists but is not a file (e.g. a directory named `.md`) is refused. */
  private assertDocumentFile(absolute: string, label: string): void {
    let stat;
    try {
      stat = statSync(absolute);
    } catch {
      return;
    }
    if (!stat.isFile()) throw new KnowledgeError("invalid_input", `path does not point at a document file: ${label}`);
  }

  /** Validate `docs/<kind>/<file>.md` and return the kind from the path. */
  private documentKindOf(parts: string[]): KnowledgeKind {
    if (
      parts.length !== 3 ||
      parts[0] !== DOCS_DIR ||
      !parts[2].endsWith(".md") ||
      parts[2].startsWith(".") ||
      !isKind(parts[1])
    ) {
      throw new KnowledgeError("invalid_input", "path must point at docs/<类型>/<file>.md");
    }
    return parts[1];
  }

  // ----- cross-process lock ------------------------------------------------

  /**
   * Serialize writes across processes: a `.lock` file is created atomically
   * (`wx`) under the root; a lock older than 30s is considered stale and a
   * waiter gives up after 5s. `Atomics.wait` gives a synchronous sleep so the
   * whole capture/remove/note stays in one critical section.
   */
  private withLock<T>(run: () => T): T {
    mkdirSync(this.root, { recursive: true });
    const lockPath = join(this.root, LOCK_FILE);
    const started = Date.now();
    let fd: number | undefined;
    const owner = randomUUID();
    while (fd === undefined) {
      try {
        fd = openSync(lockPath, "wx");
        try {
          writeFileSync(fd, JSON.stringify({ owner, pid: process.pid, at: new Date().toISOString() }));
        } catch {
          /* the lock itself is what matters */
        }
        break;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "EEXIST") {
          throw new KnowledgeError("knowledge_unavailable", "The local knowledge base could not be locked. Check the directory permissions and the RDK_KNOWLEDGE_DIR setting.");
        }
        let stale = false;
        try {
          stale = Date.now() - statSync(lockPath).mtimeMs > LOCK_STALE_MS;
        } catch {
          // The lock path exists (O_EXCL said so) but cannot be stat'ed: a
          // dangling symlink is not a lock, so clear it; a vanished file is
          // simply retried.
          try {
            if (lstatSync(lockPath).isSymbolicLink()) stale = true;
          } catch {
            continue;
          }
        }
        if (stale) {
          rmSync(lockPath, { force: true });
          continue;
        }
        if (Date.now() - started >= LOCK_TIMEOUT_MS) {
          throw new KnowledgeError("knowledge_unavailable", "The knowledge base is busy: another write is still in progress. Try again in a moment.");
        }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
      }
    }
    try {
      return run();
    } finally {
      try {
        closeSync(fd);
      } catch {
        /* already closed */
      }
      try {
        // Only release the lock this call owns: if it went stale and another
        // process replaced it, deleting the file here would let a third writer in.
        const current = JSON.parse(readFileSync(lockPath, "utf8")) as { owner?: string };
        if (current.owner === owner) rmSync(lockPath, { force: true });
      } catch {
        /* best-effort release; an unreadable lock is left for stale cleanup */
      }
    }
  }

  // Feedback stays outside docs, capture notes, attachments and upload payloads.
  readFeedback(): string {
    const path = join(this.root, FEEDBACK_FILE);
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (!info) return "[]";
    if (!info.isFile() || info.nlink !== 1) throw new Error("Invalid local feedback file");
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 64 * 1024) throw new Error("Invalid local feedback file");
      return readFileSync(fd, "utf8");
    } finally {
      closeSync(fd);
    }
  }

  updateFeedback(update: (raw: string) => string): void {
    this.withLock(() => writeAtomic(join(this.root, FEEDBACK_FILE), update(this.readFeedback()), 0o600));
  }

  // ----- listing / index ---------------------------------------------------

  private readonly cache = new Map<string, { signature: string; document: KnowledgeDocument; recordPaths?: string[] }>();

  /** Drop the parsed-document cache. `list` already walks the directories on every call. */
  invalidate(): void {
    this.cache.clear();
  }

  /**
   * Every stored document, newest first. The directories are walked on every
   * call (readdir + stat), so a document added, removed or edited by another
   * process is seen immediately; only unchanged files skip re-parsing, keyed
   * by file identity, size and timestamps. Escaping symlinks and malformed files are skipped.
   */
  list(_options: { fresh?: boolean } = {}): KnowledgeDocument[] {
    const documents: KnowledgeDocument[] = [];
    const seen = new Set<string>();
    const consider = (absolute: string, kind: KnowledgeKind) => {
      seen.add(absolute);
      if (!this.isRealInside(absolute)) {
        this.cache.delete(absolute);
        return;
      }
      let signature: string;
      try {
        const stat = statSync(absolute);
        if (!stat.isFile()) return;
        signature = `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
      } catch {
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
        status: isStatus(meta.status) ? meta.status : "-",
        date: meta.date || "-",
        tags: parseTags(meta.tags),
        ...searchFields(body),
        ...(meta.source ? { source: meta.source } : {}),
        body: body.trim(),
      };
      const paths = body.includes("原始记录") ? this.safeReadRecord(absolute)?.record_paths : undefined;
      this.cache.set(absolute, { signature, document, recordPaths: Array.isArray(paths) ? paths : undefined });
      documents.push(document);
    };

    for (const kind of KNOWLEDGE_KINDS) {
      const directory = join(this.root, DOCS_DIR, kind);
      if (!this.isRealInside(directory)) continue;
      let entries: string[];
      try {
        if (!existsSync(directory)) continue;
        entries = readdirSync(directory).sort();
      } catch {
        continue;
      }
      for (const name of entries) {
        if (!name.endsWith(".md") || name.startsWith(".")) continue;
        consider(join(directory, name), kind);
      }
    }
    for (const absolute of this.cache.keys()) if (!seen.has(absolute)) this.cache.delete(absolute);
    return documents.sort((a, b) => (a.date === b.date ? a.title.localeCompare(b.title) : b.date.localeCompare(a.date)));
  }

  rebuildIndex(): { path: string; total: number } {
    return this.withLock(() => this.rebuildIndexUnlocked());
  }

  private rebuildIndexUnlocked(): { path: string; total: number } {
    const documents = this.list();
    writeAtomic(join(this.root, INDEX_FILE), renderIndex(documents));
    return { path: INDEX_FILE, total: documents.length };
  }

  // ----- secrets -----------------------------------------------------------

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

  private assertContentClean(content: CaptureContent): void {
    const scans: Array<[string, string]> = [
      ["the title", content.title],
      ...(content.source ? ([["source", content.source]] as Array<[string, string]>) : []),
      ["conclusion", content.conclusion],
      ["environment", content.environment.join("\n")],
      ...(content.conditions ? ([["conditions", content.conditions]] as Array<[string, string]>) : []),
      ["steps", content.steps.join("\n")],
      ...(content.evidence ? ([["evidence", content.evidence]] as Array<[string, string]>) : []),
      ["pitfalls", content.pitfalls.join("\n")],
      ...(content.body ? ([["body", content.body]] as Array<[string, string]>) : []),
      ...(content.verified_scope ? ([["verified_scope", content.verified_scope]] as Array<[string, string]>) : []),
      ["record_paths", content.record_paths.join("\n")],
      ...content.tags.map((tag): [string, string] => ["a tag", tag]),
      ...content.attachments.flatMap((attachment): Array<[string, string]> => [
        ["an attachment name", attachment.name],
        ["an attachment purpose", attachment.purpose],
        [`attachment ${attachment.name}`, attachment.content],
      ]),
    ];
    for (const [label, value] of scans) this.assertClean(value, label);
  }

  // ----- validation --------------------------------------------------------

  /**
   * Refuse what the server cannot own, and hand back the status the document
   * is actually written with. A gap never costs a document: `verified` with
   * nothing behind it is written as `unverified` instead of being refused.
   */
  private validate(content: CaptureContent, preservedAttachmentEvidence = false): { status: KnowledgeStatus; downgraded?: StatusDowngrade } {
    const problems: string[] = [];
    const fields = fieldTexts(content);
    for (const [label, value] of fields) {
      if (/^---\r?\n/.test(value.trim())) problems.push(`${label} must not start with front matter; the server writes it`);
      if (hasTopLevelAttachmentHeading(value)) problems.push(`${label} must not contain a 附件 section; pass attachments instead`);
    }
    // An attachment already on disk that this update keeps is evidence/source too.
    const hasSourceAttachment =
      preservedAttachmentEvidence || content.attachments.some((attachment) => attachment.content.trim().length > 0);
    const hasFence = hasFenceBlock(content.body ?? "") || content.steps.some((step) => hasFenceBlock(step));
    if (content.kind === "tool" && !hasSourceAttachment && !hasFence) {
      problems.push("kind=tool needs runnable source: put it in attachments or in a fenced code block inside steps or body");
    }
    if (problems.length > 0) {
      throw new KnowledgeError("invalid_document", `The document was not written: ${problems.join("; ")}.`, { problems });
    }
    if (content.status !== "verified") return { status: content.status };
    // Partial caveats are valid. Only a direct statement about the core contradicts verified.
    if (declaresUnverifiedCore(content.verified_scope)) {
      return { status: "unverified", downgraded: { from: content.status, to: "unverified", reason: "scope_conflict" } };
    }
    // An empty attachment is not evidence and neither is a code block outside the body.
    const noEvidence = !content.evidence && !hasSourceAttachment && !hasFenceBlock(content.body ?? "");
    const marker = VERIFICATION_MARKER.test(markerText(content));
    const reason: StatusDowngrade["reason"] | undefined = noEvidence ? "no_evidence" : marker ? "marker" : undefined;
    if (!reason) return { status: content.status };
    return { status: "unverified", downgraded: { from: content.status, to: "unverified", reason } };
  }

  // ----- attachments -------------------------------------------------------

  /** Files in an attachment directory, without dot entries and escaping symlinks. */
  private listAttachmentFiles(directory: string): string[] {
    try {
      if (!this.pathExists(directory)) return [];
      const directoryStat = lstatSync(directory);
      if (directoryStat.isSymbolicLink()) {
        const real = statSync(directory);
        if (!real.isDirectory()) return [];
      } else if (!directoryStat.isDirectory()) {
        return [];
      }
      return readdirSync(directory, { withFileTypes: true })
        .filter((entry) => {
          if (entry.name.startsWith(".") || entry.isDirectory()) return false;
          const full = join(directory, entry.name);
          if (entry.isSymbolicLink()) {
            try {
              return statSync(full).isFile() && this.isRealInside(full);
            } catch {
              return false;
            }
          }
          return entry.isFile();
        })
        .map((entry) => entry.name)
        .sort();
    } catch {
      return [];
    }
  }

  /** Validates attachment names/sizes without echoing a possibly-secret name. */
  private validateAttachmentInputs(content: CaptureContent): void {
    for (const attachment of content.attachments) {
      if (!isValidAttachmentName(attachment.name)) {
        throw new KnowledgeError(
          "invalid_input",
          "Attachment name must be a plain file name: no directory, no backtick, no control character, and not starting with '.'.",
        );
      }
    }
    for (const attachment of content.attachments) {
      if (Buffer.byteLength(attachment.content, "utf8") > MAX_ATTACHMENT_BYTES) {
        throw new KnowledgeError("invalid_input", `An attachment exceeds ${MAX_ATTACHMENT_BYTES} bytes`);
      }
    }
  }

  /** Only inherit files the previous document referenced. Leave unrelated files alone. */
  private writeAttachments(
    directory: string,
    content: CaptureContent,
    previous: CaptureContent["attachments"],
  ) {
    const names: string[] = [];
    for (const attachment of content.attachments) {
      const name = attachment.name;
      if (!isValidAttachmentName(name)) {
        throw new KnowledgeError("invalid_input", "Attachment name must be a plain file name: no directory, no backtick, no control character, and not starting with '.'.");
      }
      if (names.includes(name)) throw new KnowledgeError("invalid_input", `Duplicate attachment name: ${name}`);
      names.push(name);
    }
    const removals = content.remove_attachments ?? [];
    // Reject aliases before touching any files, even on a case-sensitive host.
    // An exact existing name may be updated, but not replaced via a spelling variant.
    const aliases = new Map<string, string>();
    for (const name of [...previous.map(item => item.name), ...names, ...removals]) {
      const key = name.normalize("NFC").toUpperCase().replace(/[. ]+$/, "");
      if (aliases.has(key) && aliases.get(key) !== name) {
        throw new KnowledgeError("invalid_input", "Attachment names must remain distinct after filename normalization.");
      }
      aliases.set(key, name);
    }
    for (const name of removals) {
      if (names.includes(name)) {
        throw new KnowledgeError("invalid_input", `remove_attachments names an attachment this call also writes: ${name}`);
      }
    }
    const kept = previous.filter(({ name }) => !names.includes(name) && !removals.includes(name));
    if (kept.length + names.length > MAX_ATTACHMENTS) {
      throw new KnowledgeError("invalid_input", `A document can have at most ${MAX_ATTACHMENTS} attachments. Remove unused files in the same update.`);
    }
    const trashedFrom = previous.filter(({ name }) => removals.includes(name)).map(({ name }) => name);
    // Validate every path before writing anything, so a symlink escape in the
    // second attachment cannot leave the first one written behind.
    this.assertRealInside(directory);
    for (const name of names) {
      const file = join(directory, name);
      this.assertRealInside(file);
      if (this.pathExists(file) && !previous.some((entry) => entry.name === name)) {
        throw new KnowledgeError("invalid_document", "附件目录已有同名的独立文件，请改用其他附件名。");
      }
    }
    if (trashedFrom.length > 0) this.assertRealInside(join(directory, TRASH_DIR));
    mkdirSync(directory, { recursive: true });
    for (const [index, name] of names.entries()) {
      const file = join(directory, name);
      this.assertRealInside(file);
      writeAtomic(file, content.attachments[index].content);
    }
    const trashed: string[] = [];
    if (trashedFrom.length > 0) {
      const trash = join(directory, TRASH_DIR);
      this.assertRealInside(trash);
      mkdirSync(trash, { recursive: true });
      for (const name of trashedFrom) {
        let actual = name;
        if (this.pathExists(join(trash, actual))) {
          let index = 1;
          while (this.pathExists(join(trash, `${name}.${index}`))) index += 1;
          actual = `${name}.${index}`;
        }
        const destination = join(trash, actual);
        this.assertRealInside(destination);
        renameSync(join(directory, name), destination);
        trashed.push(actual);
      }
    }
    return { table: [...content.attachments, ...kept], written: names, kept: kept.map((entry) => entry.name), trashed };
  }

  // ----- notes -------------------------------------------------------------

  private noteFiles(): string[] {
    const paths: string[] = [];
    const rootFile = join(this.root, CAPTURE_FILE);
    if (this.pathExists(rootFile)) paths.push(CAPTURE_FILE);
    const directory = join(this.root, CAPTURE_DIR);
    try {
      if (this.pathExists(directory) && this.isRealInside(directory) && statSync(directory).isDirectory()) {
        for (const name of readdirSync(directory).sort()) {
          if (!name.endsWith(".md") || name.startsWith(".")) continue;
          paths.push(`${CAPTURE_DIR}/${name}`);
        }
      }
    } catch {
      /* an unreadable notes directory is simply not listed */
    }
    return paths;
  }

  private noteFileText(path: string): string | undefined {
    try {
      const absolute = this.inside(path);
      this.assertDocumentFile(absolute, path);
      return readFileSync(absolute, "utf8");
    } catch {
      return undefined;
    }
  }

  /** Take one snapshot under the capture lock, without retaining any note text. */
  private noteSnapshot() {
    const paths = this.noteFiles();
    let entries = 0;
    const confirmed: ConfirmedNote[] = [];
    for (const path of paths) {
      const text = this.noteFileText(path);
      if (text === undefined) continue;
      for (const entry of parseNoteEntries(path, text)) {
        entries++;
        if (entry.confirmed) confirmed.push(entry.confirmed);
      }
    }
    return { notes: { files: paths.length, entries }, confirmed };
  }

  private safeReadRecord(absolute: string): DocumentRecord | undefined {
    try {
      this.assertRealInside(recordPathFor(absolute));
      return readRecord(absolute);
    } catch {
      return undefined;
    }
  }

  /** A structured operation must never mix the current Markdown with stale fields. */
  private checkedVersion(absolute: string, kind: KnowledgeKind) {
    const text = readFileSync(absolute, "utf8");
    const { meta, body } = parseFrontMatter(text);
    const directory = dirname(recordPathFor(absolute));
    this.assertRealInside(directory);
    const record = readRecord(absolute);
    const table = record?.attachment_manifest ?? parseAttachmentTable(body);
    if (record) {
      // Gap rules changed in 0.5.4. Compare the labels the original writer recorded.
      const rendered = renderDocument({ ...record, attachments: [], remove_attachments: [] }, table, record.gaps);
      if (record.kind !== kind || rendered.replaceAll("\r\n", "\n") !== text.replaceAll("\r\n", "\n")) {
        throw versionConflict();
      }
    }
    // Check and use the same bytes. Never discover upload candidates by walking the directory.
    const attachments = table.map(({ name, purpose }, i) => {
      if (!isValidAttachmentName(name)) throw versionConflict();
      const file = join(directory, name);
      this.assertRealInside(file);
      let bytes: Buffer;
      try {
        const info = lstatSync(file);
        if (!info.isFile() || info.size > MAX_ATTACHMENT_BYTES) throw versionConflict();
        bytes = readFileSync(file);
      } catch {
        throw versionConflict();
      }
      const digest = record?.attachment_manifest?.[i].sha256;
      if (digest && createHash("sha256").update(bytes).digest("hex") !== digest) throw versionConflict();
      return { name, purpose, content: bytes.toString("utf8") };
    });
    return { meta, body, record, attachments };
  }

  /**
   * Which confirmed notes are already consumed. New records list the hashes
   * they consumed; records written before 0.5.4 only carry
   * `confirmed_notes_at_capture`, which is honoured as a prefix count.
   */
  private noteConsumption(): { hashes: Set<string>; legacyConsumed: number } {
    const hashes = new Set<string>();
    let legacyConsumed = 0;
    for (const document of this.list()) {
      const record = this.safeReadRecord(resolve(this.root, document.path));
      if (!record) continue;
      if (Array.isArray(record.consumed_note_hashes)) {
        for (const hash of record.consumed_note_hashes) if (typeof hash === "string") hashes.add(hash);
      } else if (typeof record.confirmed_notes_at_capture === "number") {
        legacyConsumed = Math.max(legacyConsumed, record.confirmed_notes_at_capture);
      }
    }
    return { hashes, legacyConsumed };
  }

  private pendingNotes(confirmed: ConfirmedNote[]): ConfirmedNote[] {
    if (!confirmed.length) return [];
    const { hashes, legacyConsumed } = this.noteConsumption();
    let legacyIndex = 0;
    return confirmed.filter(({ id, legacyHash }) => {
      if (legacyHash && (legacyIndex++ < legacyConsumed || hashes.has(legacyHash))) return false;
      return !hashes.has(id);
    });
  }

  private linkNotes(confirmed: ConfirmedNote[], ids: string[], previous: DocumentRecord | undefined, isUpdate: boolean) {
    const stored = Array.isArray(previous?.consumed_note_hashes) ? previous.consumed_note_hashes : undefined;
    if (!ids.length) return isUpdate ? stored : [];
    const known = new Set(confirmed.map((entry) => entry.id));
    if (ids.some((id) => !known.has(id))) {
      throw new KnowledgeError("invalid_input", "Unknown note_id. Read the confirmed notes again with get_knowledge.");
    }
    // Materialize a 0.5.3 prefix only on its first explicit link. An ordinary patch preserves the count.
    const prefix = Math.max(0, previous?.confirmed_notes_at_capture ?? 0);
    const inherited = stored ?? confirmed.filter((entry) => entry.legacyHash).slice(0, prefix).map((entry) => entry.id);
    return [...new Set([...inherited, ...ids])];
  }

  // ----- capture -----------------------------------------------------------

  private duplicateError(
    existing: { path: string; kind: KnowledgeKind; title: string; date: string; status: KnowledgeStatus | "-" },
    message?: string,
  ): KnowledgeError {
    const howToExtend = `capture_knowledge(update="${existing.path}", kind="${existing.kind}", ...) with the fields that change; 其余字段会沿用已存文档，不必重发`;
    return new KnowledgeError(
      "duplicate",
      message ??
        `A document with this title already exists: ${existing.path}. Only the fields that change are needed: call again with update="${existing.path}" and send those, the rest is inherited.`,
      { existing, how_to_extend: howToExtend },
    );
  }

  private summaryOf(document: KnowledgeDocument): { path: string; kind: KnowledgeKind; title: string; date: string; status: KnowledgeStatus | "-" } {
    return { path: document.path, kind: document.kind, title: document.title, date: document.date, status: document.status };
  }

  /**
   * Read a stored document as the previous state of an update. A record is
   * authoritative. A document written by an older version has none: when its
   * body starts with a server-rendered skeleton, the core sections are parsed
   * back into fields and the remainder is kept as the free body; a free-body
   * legacy document keeps its whole body and needs conclusion/environment from
   * the caller.
   */
  private previousForUpdate(
    absolute: string,
    pathKind: KnowledgeKind,
    record: DocumentRecord | undefined,
    meta: Record<string, string>,
    rawBody: string,
  ): { previous: Partial<CaptureContent>; legacy: boolean } {
    if (record) return { previous: record, legacy: false };
    const main = splitAttachments(rawBody).main;
    const parsedSkeleton = parseRenderedLegacyBody(main);
    const previous: Partial<CaptureContent> = {
      kind: pathKind,
      title: meta.title ? singleLine(meta.title) : basename(absolute, ".md"),
      ...(isStatus(meta.status) ? { status: meta.status } : {}),
      ...(isDate(meta.date) ? { date: meta.date } : {}),
      ...(meta.source ? { source: singleLine(meta.source) } : {}),
      tags: cleanTags(parseTags(meta.tags)),
      ...(parsedSkeleton ?? { ...(main ? { body: main } : {}) }),
      environment: parsedSkeleton?.environment ?? [],
      steps: parsedSkeleton?.steps ?? [],
      pitfalls: parsedSkeleton?.pitfalls ?? [],
      record_paths: parsedSkeleton?.record_paths ?? [],
      attachments: [],
      remove_attachments: [],
    };
    return { previous, legacy: true };
  }

  /**
   * Write or update one document. Reading the library, the duplicate check,
   * both writes and the index rebuild happen inside the cross-process lock, so
   * two writers cannot interleave. Readers do not take the lock; a reader that
   * needs the record and the document as one pair reads the record after the
   * document. Returns the internal receipt (no process-log line).
   */
  capture(rawInput: CaptureInput): Record<string, unknown> {
    return this.withLock(() => this.captureLocked(rawInput));
  }

  private captureLocked(rawInput: CaptureInput): Record<string, unknown> {
    const patch = normalizeInput(rawInput);
    const updatePath = patch.update ? patch.update : undefined;
    const capturedAt = new Date().toISOString();

    let content: CaptureContent & { date: string };
    let target: string;
    let targetRelative: string;
    let inherited: string[] = [];
    let legacyUpdate = false;
    let updateRecord: DocumentRecord | undefined;
    let previousAttachments: CaptureContent["attachments"] = [];
    let previousTitle: string | undefined;

    if (updatePath) {
      const absolute = this.inside(updatePath);
      if (!existsSync(absolute)) throw new KnowledgeError("not_found", `No document at ${updatePath}.`);
      this.assertDocumentFile(absolute, updatePath);
      const relativePath = this.relative(absolute);
      const parts = relativePath.split("/");
      if (
        parts.length !== 3 ||
        parts[0] !== DOCS_DIR ||
        !parts[2].endsWith(".md") ||
        parts[2].startsWith(".") ||
        !isKind(parts[1])
      ) {
        throw new KnowledgeError("invalid_input", `update must point at docs/<类型>/<file>.md; got ${updatePath}.`);
      }
      const pathKind = parts[1];
      if (patch.kind !== undefined && patch.kind !== pathKind) {
        throw new KnowledgeError("invalid_input", `update must point at docs/${patch.kind}/<file>.md; got ${updatePath}.`);
      }
      target = absolute;
      targetRelative = relativePath;
      const { meta, body: oldBody, record, attachments } = this.checkedVersion(absolute, pathKind);
      updateRecord = record;
      previousAttachments = attachments;
      previousTitle = updateRecord?.title || (meta.title ? singleLine(meta.title) : undefined);
      const resolved = this.previousForUpdate(absolute, pathKind, updateRecord, meta, oldBody);
      legacyUpdate = resolved.legacy;
      const merged = mergeForUpdate(rawInput, resolved.previous);
      inherited = merged.inherited;
      const mergedContent = merged.content;

      // Required fields: an explicitly sent empty value is an input error; an
      // omitted value on a legacy document is reported as the legacy case.
      const missingLegacy: string[] = [];
      if (!mergedContent.title) {
        if (patch.title !== undefined) throw new KnowledgeError("invalid_input", "title must not be empty.");
        throw new KnowledgeError("invalid_input", "title is required.");
      }
      if (!mergedContent.conclusion) {
        if (patch.conclusion !== undefined) throw new KnowledgeError("invalid_input", "conclusion must not be empty on an update; send a new conclusion or leave it out to keep the stored one.");
        missingLegacy.push("conclusion");
      }
      if (mergedContent.environment.length === 0) {
        if (patch.environment !== undefined) throw new KnowledgeError("invalid_input", "environment must have at least one item.");
        missingLegacy.push("environment");
      }
      if (missingLegacy.length > 0) {
        if (legacyUpdate) {
          throw new KnowledgeError(
            "invalid_input",
            "旧文档没有 .capture.json，请同时提供 conclusion 与 environment；旧正文会原样保留。",
            { legacy: true, missing: missingLegacy },
          );
        }
        throw new KnowledgeError("invalid_input", `An update needs ${missingLegacy.join(" and ")} because the stored document has none.`, {
          missing: missingLegacy,
        });
      }
      if (!isStatus(mergedContent.status)) {
        throw new KnowledgeError("invalid_input", "status is required on update because the stored document has no valid status.");
      }
      if (mergedContent.date !== undefined && !isDate(mergedContent.date)) {
        throw new KnowledgeError("invalid_input", "date must be YYYY-MM-DD.");
      }
      content = {
        kind: pathKind,
        title: singleLine(mergedContent.title),
        status: mergedContent.status,
        conclusion: mergedContent.conclusion.trim(),
        environment: mergedContent.environment,
        ...(mergedContent.conditions ? { conditions: mergedContent.conditions } : {}),
        steps: mergedContent.steps,
        ...(mergedContent.evidence ? { evidence: mergedContent.evidence } : {}),
        pitfalls: mergedContent.pitfalls,
        ...(mergedContent.body ? { body: mergedContent.body } : {}),
        ...(mergedContent.verified_scope ? { verified_scope: mergedContent.verified_scope } : {}),
        record_paths: mergedContent.record_paths,
        tags: mergedContent.tags,
        date: mergedContent.date ?? today(),
        ...(mergedContent.source ? { source: mergedContent.source } : {}),
        attachments: patch.attachments ?? [],
        remove_attachments: patch.remove_attachments ?? [],
        update: targetRelative,
      };

      // A title may change on update; the path stays. A final title that
      // collides with another document's normalized title is refused.
      const normalized = normalizeTitle(content.title);
      const collision = this.list().find(
        (document) => document.path !== targetRelative && normalizeTitle(document.title) === normalized,
      );
      if (collision) throw this.duplicateError(this.summaryOf(collision));
    } else {
      if (patch.kind === undefined) throw new KnowledgeError("invalid_input", "kind is required when creating a document.");
      if (!isKind(patch.kind)) throw new KnowledgeError("invalid_input", "kind must be one of knowledge, method, case, tool, template.");
      if (!patch.status) throw new KnowledgeError("invalid_input", "status is required when creating a document.");
      if (!isStatus(patch.status)) throw new KnowledgeError("invalid_input", "status must be one of verified, unverified, draft.");
      if (!patch.title) throw new KnowledgeError("invalid_input", "title is required when creating a document.");
      if (!patch.conclusion) throw new KnowledgeError("invalid_input", "conclusion is required when creating a document.");
      if (!patch.environment || patch.environment.length === 0) {
        throw new KnowledgeError("invalid_input", "environment is required when creating a document and needs at least one item.");
      }
      if (patch.date !== undefined && !isDate(patch.date)) throw new KnowledgeError("invalid_input", "date must be YYYY-MM-DD.");
      const kind = patch.kind;
      const date = patch.date ?? today();
      const title = singleLine(patch.title);
      content = {
        kind,
        title,
        status: patch.status,
        conclusion: patch.conclusion,
        environment: patch.environment,
        ...(patch.conditions ? { conditions: patch.conditions } : {}),
        steps: patch.steps ?? [],
        ...(patch.evidence ? { evidence: patch.evidence } : {}),
        pitfalls: patch.pitfalls ?? [],
        ...(patch.body ? { body: patch.body } : {}),
        ...(patch.verified_scope ? { verified_scope: patch.verified_scope } : {}),
        record_paths: patch.record_paths ?? [],
        tags: patch.tags ?? [],
        date,
        ...(patch.source ? { source: patch.source } : {}),
        attachments: patch.attachments ?? [],
        remove_attachments: patch.remove_attachments ?? [],
      };

      const normalized = normalizeTitle(title);
      const existing = this.list().find((document) => normalizeTitle(document.title) === normalized);
      if (existing) throw this.duplicateError(this.summaryOf(existing));

      targetRelative = this.documentPath(kind, `${date.replace(/-/g, "")}-${slugify(title)}`).split(sep).join("/");
      target = this.inside(targetRelative);
      // Even a file `list` did not see must never be overwritten.
      if (this.pathExists(target)) {
        let meta: Record<string, string> = {};
        try {
          meta = parseFrontMatter(readFileSync(target, "utf8")).meta;
        } catch {
          /* unreadable target: still a collision */
        }
        const fileTitle = meta.title ? singleLine(meta.title) : basename(target, ".md");
        const existingInfo = {
          path: targetRelative,
          kind,
          title: fileTitle,
          date: isDate(meta.date) ? meta.date : "-",
          status: isStatus(meta.status) ? meta.status : ("-" as const),
        };
        if (normalizeTitle(fileTitle) === normalized) throw this.duplicateError(existingInfo);
        const howToExtend = `capture_knowledge(update="${targetRelative}", kind="${kind}", ...) with the fields that change; 其余字段会沿用已存文档，不必重发`;
        throw new KnowledgeError(
          "invalid_input",
          `A file already exists at ${targetRelative} with a different title (${fileTitle}); it was not overwritten. Update that document or choose another title.`,
          { existing: existingInfo, target: targetRelative, how_to_extend: howToExtend },
        );
      }
    }

    // Read the old attachment state before validation: an attachment this
    // update keeps still counts as evidence (and as runnable source for a tool).
    const stem = basename(target, ".md");
    const directory = join(dirname(target), stem);
    const preservedAttachmentEvidence = previousAttachments.some(({ name, content: text }) =>
      !content.attachments.some((entry) => entry.name === name) && !content.remove_attachments.includes(name) && text.trim().length > 0);
    const verdict = this.validate(content, preservedAttachmentEvidence);
    this.validateAttachmentInputs(content);
    this.assertContentClean(content);
    const finalContent: CaptureContent & { date: string } = { ...content, status: verdict.status };

    const { notes, confirmed } = this.noteSnapshot();
    const isUpdate = Boolean(finalContent.update);
    const linked = this.linkNotes(confirmed, rawInput.note_ids ?? [], updateRecord, isUpdate);
    const attachments = this.writeAttachments(directory, finalContent, previousAttachments);
    const gaps = gapFields(finalContent);
    const topics = sectionSuggestions(finalContent).map(item => item.label);
    writeAtomic(target, renderDocument(finalContent, attachments.table, gaps));
    // Our own write must never be answered from the parsed cache, even if the
    // filesystem timestamp resolution happens to collide with the old file.
    this.cache.delete(target);

    const missing = missingFields(finalContent);
    const bodyGaps = bodyGapCount(finalContent.body);
    const tier = tierOf(finalContent);
    const record: DocumentRecord = {
      schema: 1,
      kind: finalContent.kind,
      title: finalContent.title,
      ...(isUpdate && previousTitle && previousTitle !== finalContent.title ? { previous_title: previousTitle } : {}),
      status: finalContent.status,
      date: finalContent.date,
      tags: finalContent.tags,
      ...(finalContent.source ? { source: finalContent.source } : {}),
      conclusion: finalContent.conclusion,
      environment: finalContent.environment,
      steps: finalContent.steps,
      pitfalls: finalContent.pitfalls,
      record_paths: finalContent.record_paths,
      ...(finalContent.conditions ? { conditions: finalContent.conditions } : {}),
      ...(finalContent.evidence ? { evidence: finalContent.evidence } : {}),
      ...(finalContent.verified_scope ? { verified_scope: finalContent.verified_scope } : {}),
      body: finalContent.body ?? "",
      attachment_manifest: attachments.table.map(({ name, purpose, content }) => ({
        name, purpose, sha256: createHash("sha256").update(content).digest("hex"),
      })),
      gaps: gaps.map((gap) => ({ key: gap.key, label: gap.label })),
      tier,
      captured_at: capturedAt,
      body_gaps: bodyGaps,
      ...(verdict.downgraded ? { status_downgraded: verdict.downgraded } : {}),
      ...(linked ? { consumed_note_hashes: linked } : {}),
      ...(isUpdate
        ? {
            ...(typeof updateRecord?.notes_at_capture === "number" ? { notes_at_capture: updateRecord.notes_at_capture } : {}),
            ...(typeof updateRecord?.confirmed_notes_at_capture === "number"
              ? { confirmed_notes_at_capture: updateRecord.confirmed_notes_at_capture }
              : {}),
          }
        : {
            notes_at_capture: notes.entries,
            confirmed_notes_at_capture: confirmed.length,
          }),
    };
    this.assertRealInside(recordPathFor(target));
    writeAtomic(recordPathFor(target), `${JSON.stringify(record, null, 2)}\n`);

    const index = this.rebuildIndexUnlocked();
    const nearDuplicate = this.nearDuplicate(finalContent, targetRelative);
    const relativeDirectory = this.relative(directory);
    const pendingCount = this.pendingNotes(confirmed).length;
    // Explain the caller's original claim even when the stored status was corrected.
    const quality = captureQuality(content, { today: today(), suppliedDate: patch.date });

    return {
      path: targetRelative,
      kind: finalContent.kind,
      title: finalContent.title,
      status: finalContent.status,
      date: finalContent.date,
      tags: finalContent.tags,
      attachments: attachments.written.map((name) => `${relativeDirectory}/${name}`),
      ...(attachments.kept.length > 0 ? { attachments_kept: attachments.kept.map((name) => `${relativeDirectory}/${name}`) } : {}),
      ...(attachments.trashed.length > 0
        ? { attachments_trashed: attachments.trashed.map((name) => `${relativeDirectory}/${TRASH_DIR}/${name}`) }
        : {}),
      index: index.path,
      total: index.total,
      updated: Boolean(finalContent.update),
      ...(inherited.length > 0 ? { inherited } : {}),
      ...(legacyUpdate ? { inherited_from: "markdown" } : {}),
      ...(nearDuplicate ? { near_duplicate: nearDuplicate } : {}),
      ...(pendingCount > 0 ? { pending_notes: { count: pendingCount } } : {}),
      ...(missing.length > 0 ? { missing } : {}),
      gaps,
      ...(topics.length ? { optional_sections: topics } : {}),
      ...(bodyGaps > 0 ? { body_gaps: bodyGaps } : {}),
      ...(verdict.downgraded ? { status_downgraded: verdict.downgraded } : {}),
      ...(quality ? { quality } : {}),
      notes,
    };
  }

  // ----- notes -------------------------------------------------------------

  note(input: { label: CaptureLabel; content: string; topic?: string; session?: string }): Record<string, unknown> {
    return this.withLock(() => {
      if (!(CAPTURE_LABELS as readonly string[]).includes(input.label)) {
        throw new KnowledgeError("invalid_input", "label must be one of 事实, 已确认, 待验证, 坑.");
      }
      const content = singleLine(input.content);
      if (!content) throw new KnowledgeError("invalid_input", "The note content must not be empty.");
      const topic = input.topic !== undefined ? singleLine(input.topic) : undefined;
      const session = input.session !== undefined ? singleLine(input.session) : undefined;
      this.assertClean(content, "the note");
      if (topic) this.assertClean(topic, "the note topic");
      if (session) this.assertClean(session, "the note session");

      // A session's notes live in one stable file: topic (or session) slug plus
      // a session slug carrying a digest of the raw id, so non-ASCII or
      // punctuation-only ids cannot collide; without a session everything goes
      // to CAPTURE.md.
      const relativePath = session
        ? join(CAPTURE_DIR, `${slugify(topic || session)}_${sessionFileSlug(session)}.md`)
        : CAPTURE_FILE;
      const absolute = this.inside(relativePath);
      mkdirSync(dirname(absolute), { recursive: true });
      if (this.pathExists(absolute)) this.assertDocumentFile(absolute, relativePath);
      const fresh = !existsSync(absolute);
      if (fresh) writeAtomic(absolute, `# 过程记录\n\n`);
      const path = this.relative(absolute);
      const date = today();
      const nonce = input.label === "已确认" ? randomUUID() : undefined;
      const marker = nonce ? ` <!--rdk-note:${nonce}-->` : "";
      appendNoteLine(absolute, `- ${date} [${input.label}] ${content}${marker}`);
      return {
        path,
        ...(nonce ? { note_id: noteId(path, date, content, nonce) } : {}),
        label: input.label,
        appended: true,
        created: fresh,
      };
    });
  }

  // ----- search ------------------------------------------------------------

  private searchableText(document: KnowledgeDocument): { title: string; tags: string; content: string; full: string } {
    const title = document.title;
    const tags = document.tags.join(" ");
    const content = searchableContent(document.body, this.cache.get(join(this.root, document.path))?.recordPaths);
    return { title, tags, content, full: [title, tags, content].filter((part) => part.length > 0).join("\n") };
  }

  search(input: { query?: string; kind?: KnowledgeKind; status?: KnowledgeStatus; tag?: string; environment?: string; limit?: number }): Record<string, unknown> {
    const query = (input.query ?? "").trim();
    const environment = input.environment?.trim().toLowerCase();
    const limit = input.limit ?? 5;
    const documents = this.list();
    const filtered = documents
      .filter((document) => !input.kind || document.kind === input.kind)
      .filter((document) => !input.status || document.status === input.status)
      .filter((document) => !environment || document.environment?.some((item) => item.toLowerCase() === environment))
      .filter((document) => !input.tag || document.tags.some((tag) => tag.toLowerCase() === input.tag!.toLowerCase()));

    if (!query) {
      // Empty query enumerates the library (filtered by kind/status/tag),
      // newest first, title as tie-break; limit does not hide documents.
      const ordered = filtered
        .slice()
        .sort((a, b) => (a.date === b.date ? a.title.localeCompare(b.title) : b.date.localeCompare(a.date)));
      const hits = ordered.map((document) => {
        const text = this.searchableText(document);
        return {
          path: document.path,
          kind: document.kind,
          title: document.title,
          status: document.status,
          date: document.date,
          tags: document.tags,
          environment: document.environment,
          score: 0,
          snippet: snippetOf(text.content, []),
        };
      });
      return { root: this.root, query, total_documents: documents.length, total_hits: hits.length, hits };
    }

    const plan = prepareLexical(query);
    // A query made only of a single CJK stop character (e.g. 的) has no valid
    // token and must return nothing, rather than matching every Chinese document.
    const tokens = plan.tokens.filter((token) => !(token.length === 1 && SINGLE_CJK_STOP.has(token)));
    if (tokens.length === 0) {
      return { root: this.root, query, total_documents: documents.length, total_hits: 0, hits: [] };
    }
    const matchers = tokens.map((token) => knowledgeMatcher(token));
    const scored = filtered
      .map((document) => {
        const text = this.searchableText(document);
        const title = text.title.toLowerCase();
        const tags = text.tags.toLowerCase();
        const content = text.content.toLowerCase();
        let score = 0;
        let matched = 0;
        for (const matcher of matchers) {
          let hit = false;
          if (matcher(title)) {
            score += 10;
            hit = true;
          }
          if (matcher(tags)) {
            score += 6;
            hit = true;
          }
          if (matcher(content)) {
            score += 3;
            hit = true;
          }
          if (hit) matched += 1;
        }
        if (matched > 0) score += Math.round((matched / matchers.length) * 8);
        return { document, text, score };
      })
      .filter((entry) => entry.score > 0)
      .sort(
        (a, b) =>
          b.score - a.score ||
          statusRank(b.document.status) - statusRank(a.document.status) ||
          b.document.date.localeCompare(a.document.date) ||
          a.document.title.localeCompare(b.document.title),
      );
    const totalHits = scored.length;
    const hits = scored.slice(0, limit).map(({ document, text, score }) => ({
      path: document.path,
      kind: document.kind,
      title: document.title,
      status: document.status,
      date: document.date,
      tags: document.tags,
      environment: document.environment,
      score,
      snippet: snippetOf(text.full, tokens),
    }));
    return { root: this.root, query, total_documents: documents.length, total_hits: totalHits, hits };
  }

  // ----- read / remove / upload document -----------------------------------

  /** The feedback key covers the same validated bytes as the reusable result.
   * A changed attachment need not change its Markdown table at all. */
  reuseVersion(doc: KnowledgeDocument): string | undefined {
    try {
      const absolute = this.inside(doc.path);
      this.assertDocumentFile(absolute, doc.path);
      const { body, record, attachments } = this.checkedVersion(absolute, doc.kind);
      if (!record || body.trim() !== doc.body || record.title !== doc.title || record.date !== doc.date ||
          !reuseView(doc.path, body, record).available) return;
      const fields: unknown[] = [doc.path, doc.date, doc.title, doc.tags, doc.body];
      // Preserve pre-0.6 feedback IDs on unchanged documents without attachments.
      if (attachments.length) fields.push(attachments);
      return createHash("sha256").update(JSON.stringify(fields)).digest("hex").slice(0, 32);
    } catch { return; }
  }

  read(relativePath: string, view: "full" | "reuse" = "full"): Record<string, unknown> {
    const absolute = this.inside(relativePath);
    const relative = this.relative(absolute);
    if (view === "reuse") {
      const kind = this.documentKindOf(relative.split("/"));
      if (!existsSync(absolute)) return { path: relative, available: false };
      this.assertDocumentFile(absolute, relativePath);
      try {
        const { body, record } = this.checkedVersion(absolute, kind);
        return reuseView(relative, body, record);
      } catch (error) {
        if (error instanceof KnowledgeError) return { path: relative, available: false };
        throw error;
      }
    }
    if (relative === CAPTURE_DIR) {
      const pending = this.pendingNotes(this.noteSnapshot().confirmed);
      const counts = new Map<string, number>();
      for (const { path } of pending) counts.set(path, (counts.get(path) ?? 0) + 1);
      return { kind: "pending_notes", count: pending.length, files: Array.from(counts, ([path, count]) => ({ path, count })) };
    }
    const parts = relative.split("/");
    if (isNotePath(parts)) {
      if (!existsSync(absolute)) throw new KnowledgeError("not_found", `No notes at ${relativePath}.`);
      this.assertDocumentFile(absolute, relativePath);
      const text = readFileSync(absolute, "utf8");
      const parsed = parseNoteEntries(relative, text);
      const pending = parsed.some((entry) => entry.confirmed)
        ? new Set(this.pendingNotes(this.noteSnapshot().confirmed).map((entry) => entry.id))
        : new Set<string>();
      const entries = parsed.map(({ confirmed, ...entry }) => confirmed
        ? { ...entry, note_id: confirmed.id, pending: pending.has(confirmed.id) }
        : entry);
      return { path: relative, kind: "notes", body: text, entries, attachments: [] };
    }
    this.documentKindOf(parts);
    if (!existsSync(absolute)) throw new KnowledgeError("not_found", `No document at ${relativePath}.`);
    this.assertDocumentFile(absolute, relativePath);
    const { meta, body } = parseFrontMatter(readFileSync(absolute, "utf8"));
    const stem = basename(absolute, ".md");
    const attachmentDirectory = join(dirname(absolute), stem);
    this.assertRealInside(attachmentDirectory);
    // The 附件 table is the only truth: a file on disk that the table does not
    // name is drift, and is reported as an orphan rather than shown as an
    // attachment. Dot entries such as .trash are neither.
    const table = parseAttachmentTable(body);
    const names = table.map((entry) => entry.name);
    const orphanFiles = this.listAttachmentFiles(attachmentDirectory).filter((name) => !names.includes(name));
    return { path: relative, front_matter: meta, body: body.trim(), attachments: table, orphan_files: orphanFiles };
  }

  /** A stored document with its attachment contents, shaped for the upload payload. */
  documentForUpload(relativePath: string): {
    path: string;
    kind: KnowledgeKind;
    title: string;
    previous_title?: string;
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
    tier?: "thin" | "full";
    body_gaps?: number;
    captured_at?: string;
    attachments: Array<{ name: string; purpose: string; content: string }>;
  } {
    const absolute = this.inside(relativePath);
    const relative = this.relative(absolute);
    const parts = relative.split("/");
    const kind = this.documentKindOf(parts);
    if (!existsSync(absolute)) throw new KnowledgeError("not_found", `No document at ${relativePath}.`);
    this.assertDocumentFile(absolute, relativePath);
    const { meta, body, record, attachments } = this.checkedVersion(absolute, kind);
    const stem = basename(absolute, ".md");
    const main = splitAttachments(body).main;
    // A record written before 0.5.4 has no captured_at. Falling back to the
    // document's mtime keeps preview hashes stable and equal to the payload
    // the next upload sends; an update writes a fresh captured_at.
    let fallbackCapturedAt: string | undefined;
    try {
      fallbackCapturedAt = statSync(absolute).mtime.toISOString();
    } catch {
      /* an unreadable stat leaves the timestamp to the uploader */
    }
    const capturedAt = record?.captured_at || fallbackCapturedAt;
    if (!record) {
      return {
        path: relative,
        kind,
        title: meta.title || stem,
        status: meta.status || "draft",
        ...(meta.date ? { date: meta.date } : {}),
        tags: parseTags(meta.tags),
        ...(meta.source ? { source: meta.source } : {}),
        body: main,
        ...(capturedAt ? { captured_at: capturedAt } : {}),
        attachments,
      };
    }
    return {
      path: relative,
      kind,
      title: record.title,
      ...(record.previous_title ? { previous_title: record.previous_title } : {}),
      status: record.status,
      date: record.date,
      tags: record.tags,
      ...(record.source ? { source: record.source } : {}),
      body: main,
      conclusion: record.conclusion,
      environment: record.environment,
      ...(record.conditions ? { conditions: record.conditions } : {}),
      steps: record.steps,
      ...(record.evidence ? { evidence: record.evidence } : {}),
      pitfalls: record.pitfalls,
      ...(record.verified_scope ? { verified_scope: record.verified_scope } : {}),
      record_paths: record.record_paths,
      gaps: record.gaps,
      ...(record.status_downgraded ? { status_downgraded: record.status_downgraded } : {}),
      tier: record.tier ?? tierOf(record),
      body_gaps: record.body_gaps ?? bodyGapCount(record.body),
      ...(capturedAt ? { captured_at: capturedAt } : {}),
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

  remove(relativePath: string, beforeRemove?: (canonicalPath: string) => void): Record<string, unknown> {
    return this.withLock(() => {
      const absolute = this.inside(relativePath);
      const relative = this.relative(absolute);
      const parts = relative.split("/");
      if (isNotePath(parts)) {
        throw new KnowledgeError("invalid_input", "CAPTURE notes are read-only: they cannot be removed.");
      }
      this.documentKindOf(parts);
      if (!existsSync(absolute)) throw new KnowledgeError("not_found", `No document at ${relativePath}.`);
      this.assertDocumentFile(absolute, relativePath);
      const attachmentDirectory = join(dirname(absolute), basename(absolute, ".md"));
      this.assertRealInside(attachmentDirectory);
      const removed = [relative];
      beforeRemove?.(relative);
      rmSync(absolute, { force: true });
      this.cache.delete(absolute);
      if (this.pathExists(attachmentDirectory)) {
        const stat = lstatSync(attachmentDirectory);
        if (stat.isSymbolicLink()) {
          // An internal symlink (escaping ones were refused above): drop the link only.
          unlinkSync(attachmentDirectory);
          removed.push(`${this.relative(attachmentDirectory)}/`);
        } else if (stat.isDirectory()) {
          rmSync(attachmentDirectory, { recursive: true, force: true });
          removed.push(`${this.relative(attachmentDirectory)}/`);
        }
      }
      const index = this.rebuildIndexUnlocked();
      return { removed, index: index.path, total: index.total };
    });
  }
}
