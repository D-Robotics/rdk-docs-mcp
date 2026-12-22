// ---------------------------------------------------------------------------
// Tokenization: lowercase ASCII words, joined digit+letter names ("40 pin" ->
// "40pin"), Chinese bigrams without question filler, plus a small task-word
// synonym bridge so Chinese queries match English descriptions.
// ---------------------------------------------------------------------------

const CJK_STOPWORDS = [
  "怎么样", "怎么", "怎样", "如何", "什么", "哪些", "哪里", "是否", "多少",
  "请问", "帮我", "一下", "可不可以", "能不能", "有没有", "找一下", "找个",
];

const CJK_STOP_CHARS = new Set(["的", "了", "吗", "呢", "啊", "吧", "把", "是", "有", "个", "和", "或", "在", "给", "去", "到", "用", "要"]);

const CJK_RUN = /[一-鿿]+/g;

function cjkBigrams(text: string): string[] {
  const grams: string[] = [];
  for (const match of text.matchAll(CJK_RUN)) {
    let run = match[0];
    for (const stop of CJK_STOPWORDS) run = run.replaceAll(stop, " ");
    run = [...run].map((ch) => (CJK_STOP_CHARS.has(ch) ? " " : ch)).join("");
    for (const segment of run.split(" ")) {
      if (segment.length < 2) continue;
      for (let i = 0; i + 2 <= segment.length; i += 1) grams.push(segment.slice(i, i + 2));
    }
  }
  return grams;
}

/** Collapse morphological variants onto one task stem. */
function normalizeToken(token: string): string {
  if (/^quant[a-z]*/.test(token)) return "quant";
  if (/^deploy[a-z]*/.test(token)) return "deploy";
  if (/^diagno[a-z]*/.test(token)) return "diagnostic";
  if (/^train[a-z]*/.test(token)) return "training";
  if (/^calibrat[a-z]*/.test(token)) return "calibration";
  return token;
}

const TASK_SYNONYMS: Record<string, string[]> = {
  量化: ["quant"],
  部署: ["deploy"],
  编译: ["compile"],
  训练: ["training"],
  精度: ["accuracy"],
  性能: ["performance"],
  诊断: ["diagnostic"],
  环境: ["environment"],
  板卡: ["board"],
};

export function skillQueryTokens(query: string): string[] {
  const seen = new Set<string>();
  const lowered = query.trim().toLowerCase();
  const add = (token: string) => {
    const normalized = normalizeToken(token);
    if (normalized) seen.add(normalized);
  };
  for (const match of lowered.matchAll(/[a-z][a-z0-9_.-]*|\d+[a-z][a-z0-9_.-]*|\d+/g)) add(match[0]);
  // "40 pin" / "40-PIN" must also match the joined "40pin" used in names.
  for (const match of lowered.matchAll(/(\d+)[\s-]+([a-z][a-z0-9_.-]*)/g)) add(`${match[1]}${match[2]}`);
  for (const gram of cjkBigrams(lowered)) add(gram);
  for (const token of [...seen]) {
    for (const extra of TASK_SYNONYMS[token] ?? []) seen.add(normalizeToken(extra));
  }
  return [...seen].filter((token) => !/^\d+$/.test(token));
}

type Matcher = { token: string; test: (text: string) => boolean };

export function buildMatcher(token: string): Matcher {
  if (!/^[a-z0-9][a-z0-9_.-]*$/.test(token)) {
    return { token, test: (text) => text.includes(token) };
  }
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // Short ascii tokens stand alone against letters; longer ones may extend to
  // the right so "quant" matches "quantized" (mirrors doc-search behavior).
  const pattern =
    token.length <= 3
      ? new RegExp(`(?<![a-z])${escaped}(?![a-z])`)
      : new RegExp(`(?<![a-z0-9])${escaped}`);
  return { token, test: (text) => pattern.test(text) };
}
