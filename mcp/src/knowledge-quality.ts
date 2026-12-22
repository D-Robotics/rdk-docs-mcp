import type { CaptureContent } from "./knowledge-types.js";

/**
 * Deterministic self-check hints attached to a capture receipt. They never
 * reject a write: the model can repair what it can with `update` and keep a
 * useful document even when a warning remains.
 */
export type CaptureQuality = {
  placeholders?: { tokens: string[]; how: string };
  date_warning?: string;
  status_scope_warning?: string;
  environment_warning?: string;
};

type QualityContent = Pick<
  CaptureContent,
  "status" | "verified_scope" | "environment" | "body" | "steps" | "evidence" | "conclusion" | "conditions" | "pitfalls"
> & { date?: string };

const TOKEN = /<([a-z][a-z0-9_-]{0,40})>/g;
const SHELL_INFO = /^(?:sh|bash|zsh|ksh|shell|console|shellsession)$/i;
const COMMAND_LIKE =
  /(?:^|[;&|]\s*|\$\s*)(?:cd|python3?|sh|bash|dash|ksh|zsh|node|npm|npx|docker|chmod|chown|curl|wget|git|make|pytest|ssh|scp|rsync|cat|grep|awk|sed|env|rm|ls|mkdir|cp|mv|echo)\b/;
const GENERIC_ENV =
  /^(?:mac\s*os|macos|darwin|linux|unix|windows|win|posix)(?:\s*\([^)]*\))?(?:\s*[/,、]\s*(?:mac\s*os|macos|darwin|linux|unix|windows|win|posix)(?:\s*\([^)]*\))?)*$/i;

const SCOPE_NEGATIVE = [
  /未复现/,
  /未能[^。；\n]{0,12}复现/,
  /无法[^。；\n]{0,12}复现/,
  /没有[^。；\n]{0,12}复现/,
  /未在[^。；\n]{0,20}(?:复现|验证|重跑|跑过|测试)/,
  /未在真实[^。；\n]{0,30}(?:跑|测试|验证|复现)/,
  /未验证核心/,
  /核心[^。；\n]{0,8}未验证/,
];

function lineTokens(text: string): string[] {
  return [...text.matchAll(TOKEN)].map((match) => `<${match[1]}>`);
}

/** Shell fenced blocks in the body, ignoring other languages. */
function shellBlocks(body: string): string[] {
  const out: string[] = [];
  let fence: { char: string; len: number; info: string } | undefined;
  let current: string[] = [];
  for (const line of body.split(/\r?\n/)) {
    if (!fence) {
      const opener = /^ {0,3}(`{3,}|~{3,})\s*([^\s`]*)/.exec(line);
      if (!opener) continue;
      fence = { char: opener[1][0], len: opener[1].length, info: opener[2] };
      current = [];
      continue;
    }
    const closeRe = new RegExp(`^ {0,3}${fence.char}{${fence.len},}[ \\t]*$`);
    if (closeRe.test(line)) {
      if (SHELL_INFO.test(fence.info)) out.push(current.join("\n"));
      fence = undefined;
      continue;
    }
    current.push(line);
  }
  return out;
}

/** Prose lines outside every fence, with fields flattened. */
function proseLines(content: QualityContent): string[] {
  const lines: string[] = [];
  const add = (text: string | undefined) => {
    if (text) lines.push(...text.split(/\r?\n/));
  };
  add(content.conclusion);
  add(content.conditions);
  add(content.verified_scope);
  add(content.evidence);
  for (const item of content.steps) add(item);
  for (const item of content.pitfalls) add(item);
  let fence: string | undefined;
  for (const line of (content.body ?? "").split(/\r?\n/)) {
    if (!fence) {
      const opener = /^ {0,3}(`{3,}|~{3,})/.exec(line);
      if (opener) {
        fence = opener[1][0];
        continue;
      }
      lines.push(line);
    } else if (new RegExp(`^ {0,3}${fence}{3,}[ \\t]*$`).test(line)) {
      fence = undefined;
    }
  }
  return lines;
}

function commandSection(body: string): string[] {
  const lines: string[] = [];
  let inSection = false;
  let fence: string | undefined;
  for (const line of body.split(/\r?\n/)) {
    if (!fence) {
      const opener = /^ {0,3}(`{3,}|~{3,})/.exec(line);
      if (opener) {
        fence = opener[1][0];
        if (inSection) lines.push(line);
        continue;
      }
      if (/^##\s+/.test(line)) {
        inSection = /^##\s+命令与期望输出\s*$/.test(line);
        continue;
      }
      if (inSection) lines.push(line);
    } else {
      if (inSection) lines.push(line);
      if (new RegExp(`^ {0,3}${fence}{3,}[ \\t]*$`).test(line)) fence = undefined;
    }
  }
  return lines;
}

function isDefined(token: string, prose: string[]): boolean {
  const tokenRe = new RegExp(`<${token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}>\\s*(?:=|：|:|为|指|表示|代表|是)`);
  return prose.some(
    (line) =>
      line.includes(`<${token}>`) &&
      (/占位符/.test(line) || tokenRe.test(line) || /(?:表示|代表|指的是|用于表示)/.test(line)),
  );
}

/** Placeholder tokens in command-like text, including inline code spans. */
function commandLikeTokens(line: string): string[] {
  const found = new Set<string>();
  if (COMMAND_LIKE.test(line)) for (const token of lineTokens(line)) found.add(token);
  for (const match of line.matchAll(/`([^`]+)`/g)) {
    if (COMMAND_LIKE.test(match[1])) for (const token of lineTokens(match[1])) found.add(token);
  }
  return [...found];
}

function undefinedPlaceholders(content: QualityContent): string[] | undefined {
  const candidates = new Set<string>();
  for (const block of shellBlocks(content.body ?? "")) {
    for (const token of lineTokens(block)) candidates.add(token);
  }
  for (const line of commandSection(content.body ?? "")) {
    for (const token of commandLikeTokens(line)) candidates.add(token);
  }
  for (const line of [...content.steps, ...(content.evidence ? [content.evidence] : [])]) {
    for (const token of commandLikeTokens(line)) candidates.add(token);
  }
  if (candidates.size === 0) return undefined;
  const prose = proseLines(content);
  const defined = new Set([...candidates].filter((token) => isDefined(token.slice(1, -1), prose)));
  const missing = [...candidates].filter((token) => !defined.has(token)).sort();
  return missing.length > 0 ? missing : undefined;
}

/** Only a direct declaration changes the stored status. Narrative caveats remain advisory. */
export function declaresUnverifiedCore(scope: string | undefined): boolean {
  return /^[\s>*_`~#-]*核心未验证(?=$|[\s\p{P}])/u.test(scope ?? "");
}

export function scopeConflicts(scope = ""): boolean {
  if (/^[\s>*_`~#-]*核心已验证/u.test(scope)) return false;
  return declaresUnverifiedCore(scope) || SCOPE_NEGATIVE.some(pattern => pattern.test(scope));
}

/**
 * Check the document a capture is about to return. The rules are deliberately
 * conservative: declared template placeholders are accepted, and "partial"
 * scope caveats such as "未涉及真实相机硬件" do not flag a verified core.
 */
export function captureQuality(
  content: QualityContent,
  options: { today: string; suppliedDate?: string },
): CaptureQuality | undefined {
  const quality: CaptureQuality = {};

  const placeholders = undefinedPlaceholders(content);
  if (placeholders) {
    quality.placeholders = {
      tokens: placeholders,
      how: "在正文写清「占位符：<名称> = 含义」，或把命令里的占位符换成实际文件名/路径；命令应能直接复制运行。",
    };
  }

  if (options.suppliedDate && options.suppliedDate !== options.today) {
    quality.date_warning =
      `传入的 date 是 ${options.suppliedDate}，今天是 ${options.today}；新建文档不传 date 时会使用当天日期，` +
      `只有用户明确给出日期才保留；如需纠正，update 时传 date=${options.today}。`;
  }

  if (content.status === "verified" && scopeConflicts(content.verified_scope)) {
    quality.status_scope_warning =
      "status=verified，但 verified_scope 表明核心机制未复现或未验证；请改为 status=unverified，" +
      "或把 verified_scope 写成「核心已验证：…」并在后面写清环境限制。";
  }

  // A parenthetical with a version (e.g. "macOS (local, /bin/sh -> GNU bash 3.2.57)")
  // is concrete enough; only flag entries with no version digit at all.
  const generic = content.environment
    .map((item) => item.trim())
    .filter((item) => !/\d/.test(item) && GENERIC_ENV.test(item));
  if (generic.length > 0) {
    quality.environment_warning =
      `environment 项 ${generic.map((item) => `"${item}"`).join("、")} 缺少具体版本；` +
      "请写清板卡、OS、工具链版本（例如 macOS 14、Python 3.12），不要只写通用系统名。";
  }

  return Object.keys(quality).length > 0 ? quality : undefined;
}
