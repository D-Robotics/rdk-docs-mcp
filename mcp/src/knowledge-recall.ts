import { isForumRef } from "./forum.js";
import type { KnowledgeDocument, KnowledgeStore } from "./knowledge-store.js";
import { scopeConflicts } from "./knowledge-quality.js";
import { lexicalTokens } from "./lexical.js";
import { exactBoards, withoutBoards, type ExactBoard } from "./products.js";
import { allowFeedback, feedbackId, knowledgeRecallEnabled, outcomes } from "./knowledge-feedback.js";

export { knowledgeRecallEnabled };

type Lookup = { query: string; log?: string; board?: ExactBoard; manual?: string; source?: string; environment?: string };
type Match = { path: string; status: "verified"; board?: ExactBoard; feedback_id: string };

// Collapse equivalent expressions to one concept. Never expand a vague
// symptom such as 卡顿 into a specific diagnosis such as dropped frames.
function normalize(value: string): string {
  return value
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/(?<=\d)\.(?=$|\s|[!?。！？，,）)])/g, "")
    .replace(/摄像头|摄像机|(?<![-\w.])camera(?![-\w.])/g, "相机")
    .replace(
      /(?:画面)?(?:丢|跳|掉)(?:一|几|[0-9]+)?帧|(?<![-\w.])(?:keeps? )?(?:dropping frames|dropped frames|frame drops?)(?![-\w.])/g,
      "掉帧",
    )
    .replace(/(?<![-\w.])inference(?![-\w.])/g, "推理")
    .replace(/(?<![-\w.])model(?![-\w.])/g, "模型")
    .replace(/(?<![-\w.])serial port(?![-\w.])/g, "串口")
    .replace(
      /无图像?|不出图|没有(?:画面|图像)|无画面|(?<![-\w.])(?:no (?:image|video signal)|black screen)(?![-\w.])/g,
      "黑屏",
    )
    .replace(/老?掉线|断开连接|(?<![-\w.])(?:keeps? )?disconnect(?:s|ed|ing)?(?![-\w.])/g, "断连")
    .replace(/(?<![-\w.])(?:time(?:d)? out|timeout)(?![-\w.])/g, "超时")
    .replace(/没有访问权限|(?<![-\w.])permission denied(?![-\w.])/g, "权限不足")
    .replace(/拒绝连接|(?<![-\w.])connection refused(?![-\w.])/g, "连接被拒绝")
    .replace(/刷机|烧写/g, "烧录")
    .replace(/wi-fi|无线网络/g, "wifi")
    .replace(/command not found|找不到命令/g, "命令未找到")
    .replace(/\bnode\.js\b/g, "node");
}

const SYMPTOM = /掉帧|黑屏|断连|超时|偏色|绿屏|花屏|异响|卡顿|死机|闪退|蓝屏|白屏|崩溃|权限不足|连接被拒绝|命令未找到/g;
function contradicted(text: string): boolean {
  for (const symptom of text.matchAll(SYMPTOM)) {
    const prefix = text.slice(Math.max(0, symptom.index - 14), symptom.index);
    if (/(?:不再|不是|没有|未曾|并未|并非|无|不|\b(?:no|not|never|without)\b).{0,6}$/.test(prefix)) return true;
  }
  return false;
}

// Consume the entire version token, including unsupported suffixes and
// comparisons. Never backtrack to a bare product plus an unrelated number.
const PLATFORM =
  /(?<![\w.-])(ubuntu|mac\s*os|windows|linux|node|python|rdk[\s_-]*os|sdk|tros|ros\s*2)(?: ?(?:(?:版本|version) ?)?(?:[:=@] ?)?v?((?:[<>~^!=]+ ?)?\d[\w.-]*))?(?![\w.-])/g;

/** Bind each version to its product, so SDK 3.1 cannot be satisfied by RDK OS 3.1.
 * Preserve explicit environment constraints (sensor, runtime, distro, etc.) even
 * when they aren't in the platform lexicon. */
function constraints(text: string, mode: "query" | "environment" | "scope"): Set<string> | undefined {
  const keys = new Set<string>(mode === "scope" ? [] : (text.match(/\d+(?:\.\d+)+/g) ?? []));
  let invalid = false;
  const rest = withoutBoards(text).replace(PLATFORM, (_, name: string, version?: string) => {
    const key = name.replace(/[\s_-]/g, "");
    keys.add(key);
    if (version && !/^\d+(?:\.\d+)*$/.test(version)) invalid = true;
    if (version) keys.add(key + "@" + version);
    return " ";
  });
  if (invalid) return;
  if (mode === "environment") {
    for (const token of rest.match(/[a-z0-9][a-z0-9_.-]*|[\u4e00-\u9fff]+/g) ?? []) keys.add(token);
  }
  return keys;
}
// Channel counts constrain applicability. Do not rank them as the component
// or infer a single channel when the record explicitly excludes it.
const CHANNEL = /(?:单|双|多|[一二两三四五六七八九十]+|\d+)路/g;
function channels(text: string): string[] {
  return [...new Set(text.match(CHANNEL) ?? [])];
}

// Keep unfamiliar phrases and identifiers. Strip only clauses made entirely
// of interaction instructions, after checking the whole input for conflicts.
const REQUEST_WORDS = /请|先|只读|只|用|帮我|如何|看|检查|排查|定位|计数器?|最多|读取?|测量|[一两二三0-9]项|测试台|的|附上?|日志|如下|别改设备|不要修改设备|\s/g;
function subject(text: string) {
  return text.split(/[,，。!！?？;；]/)
    .filter(part => part.replace(REQUEST_WORDS, "").length)
    .join(" ").replace(CHANNEL, " ");
}

const FILLER =
  /如何|怎么办|怎么|请问|为什么|出现|问题|错误|报错|失败|排查|解决|无法|使用|方法|版本|一直|总是|经常|老是|频繁|配置|系统|安装/g;
const WEAK = new Set(["rdk", "board", "error", "failed", "help", "system"]);

function features(query: string, symptoms: string[]) {
  // Normalize conversational framing only around a known failure. Keep
  // unknown device names and modifiers as constraints, never guessed synonyms.
  const topic = symptoms.length
    ? query
        .replace(/(?:我的|这个板子|这边的|最近|今天|又开始|偶尔|(?:每|隔)(?:几|\d+)秒(?:就)?|咋整|要怎么解决)/g, " ")
        .replace(/(?:老是|老|总是|总)(?=掉帧|断连|黑屏|超时)/g, " ")
    : query;
  const text = withoutBoards(topic)
    .replace(SYMPTOM, " ")
    .replace(PLATFORM, " ")
    .replace(/\bv?\d+(?:\.\d+)+\b/g, " ")
    .replace(FILLER, " ");
  // Query expansion must not turn a single keyword into several independent matches.
  const literal = lexicalTokens(text).filter(
    (t) => t.length > 1 && text.includes(t) && !WEAK.has(t) && !/^\d+$/.test(t),
  );
  const endings = [...text.matchAll(/[\u4e00-\u9fff]{2,}/g)].map((m) => m[0].slice(-2));
  return [...new Set([...literal, ...symptoms])].map((term) => {
    const ascii = /^[a-z0-9][a-z0-9_.-]*$/.test(term);
    const identifier = ascii && term.length >= 5 && /[_-]/.test(term);
    const pattern = ascii ? new RegExp("(?<![a-z0-9_-])" + term.replaceAll(".", "\\.") + "(?![a-z0-9_-])") : undefined;
    const matches = (field: string) => (pattern ? pattern.test(field) : field.includes(term));
    return { term, required: ascii || endings.includes(term) || symptoms.includes(term), identifier, matches };
  });
}

/** An explicitly untested platform is an exclusion, never a prerequisite.
 * Keep checking every positive clause, including the one after an exclusion. */
function consistentScope(scope: string, recorded: Set<string>, board?: ExactBoard): boolean {
  for (const part of scope.split(/[,，。;；\n]/)) {
    const clause = part.replace(/^\s*核心已验证\s*[:：]\s*/, "").trim();
    const excluded =
      /^(?:未覆盖|未涉及|未验证|未测试|未实测|不适用|不支持|不包含|未经验证|not (?:tested|verified)(?: on)?\b)/i.test(clause) ||
      /未在.+(?:复现|验证|实测|测试)|(?:不适用|不支持|未复现|未验证|未测试|未实测|未经验证|not (?:supported|tested|verified))$/i.test(clause);
    const boards = exactBoards(clause);
    const keys = constraints(clause, "scope");
    if (!keys) return false;
    if (!excluded) {
      if (boards.some((other) => other !== board) || [...keys].some((key) => !recorded.has(key))) return false;
    } else {
      if (board && boards.includes(board)) return false;
      const versioned = new Set([...keys].filter((key) => key.includes("@")).map((key) => key.split("@")[0]));
      for (const key of keys) {
        if (versioned.has(key)) continue;
        if (recorded.has(key)) return false;
      }
    }
  }
  return true;
}

function indexFields(doc: KnowledgeDocument) {
  if (doc.status !== "verified" || !doc.environment?.length || !doc.conclusion || scopeConflicts(doc.verifiedScope))
    return;
  const environment = normalize(doc.environment.join(" "));
  const boards = exactBoards(environment);
  if (boards.length > 1) return;
  const board = boards[0];
  const topic = normalize([doc.title, ...doc.tags].join(" "));
  const conclusion = normalize(doc.conclusion);
  const scope = normalize([doc.conditions, doc.verifiedScope].join(";"));
  if (contradicted(topic) || exactBoards([topic, conclusion].join(" ")).some((other) => other !== board)) return;
  const recorded = constraints(environment, "environment");
  if (!recorded || !consistentScope(scope, recorded, board)) return;
  const configuration = [environment, topic, scope].join(" ");
  const counts = channels(configuration);
  const excluded = configuration.split(/[,，。;；\n]/).some(clause =>
    channels(clause).length > 0 && /不适用|未覆盖|未验证|未测试|不支持|不含|排除|未实测|未复现|not (?:tested|verified)/.test(clause));
  return { board, topic, channels: excluded ? [] : counts, symptoms: topic.match(SYMPTOM) ?? [], environment: recorded, conclusion };
}

// KnowledgeStore replaces parsed documents on file changes. No caching of query
// results, and no need to rescan the contents of unchanged records.
const index = new WeakMap<KnowledgeDocument, ReturnType<typeof indexFields>>();

function selectMatch(store: KnowledgeStore, input: Lookup): Match | undefined {
  // Preserve the short question for ranking. Every line still participates in
  // safety checks, including the middle of long traces. Timestamps aren't SDK versions.
  const [question, ...tail] = input.query.trim().split(/\r?\n/);
  const log = [...tail, input.log ?? ""].join("\n")
    .replace(/\b\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(?:[.,]\d+)?Z?\b/gi, " ")
    .replace(/(^|\n)\s*\[\s*\d+\.\d{6}\]/g, "$1");
  const query = normalize(question + " " + log);
  if (contradicted(query) || /已(?:经)?(?:解决|修复|恢复正常)/.test(query)) return;
  const symptoms = [...new Set(query.match(SYMPTOM) ?? [])];
  const context = normalize(input.environment ?? "");
  const counts = channels(query + " " + context);
  if (counts.length > 1) return;
  const boards = exactBoards([query, input.board, input.manual, context].join(" "));
  if (boards.length > 1) return;
  const board = boards[0];
  const queryKeys = constraints(query, "query");
  // Clients sometimes repeat the subject with the OS. Its presence in the
  // question already requires a component match in the title or conclusion.
  const platform = context.replace(CHANNEL, " ").replace(/相机/g, term => query.includes(term) ? " " : term);
  const contextKeys = constraints(platform, "environment");
  if (!queryKeys || !contextKeys) return;
  // Keep exact sensor models and explicit device bindings from any log
  // line. They constrain compatibility even if absent from the short query.
  const sensorModels: string[] = normalize(log).match(/\b(?:imx|ov|os|sc|gc|ar)\d{2,}[a-z0-9_-]*\b/g) ?? [];
  for (const match of log.matchAll(/\b(?:sensor|camera|sensor_model|camera_model)\s*[:=]\s*([a-z][a-z0-9_-]*\d[a-z0-9_-]*)\b/gi)) {
    sensorModels.push(match[1].toLowerCase());
  }
  const required = [...new Set([...queryKeys, ...contextKeys, ...sensorModels])];
  // Keep discriminating error codes, not every tag, path or timestamp in the trace.
  const identifiers = new Set(log.match(/\b(?:[A-Z][A-Z0-9]+_(?:ERR|ERROR|FAIL)[A-Z0-9_]*|(?:ERR|ERROR|HB|HBN|V4L2)_[A-Z0-9_]+|EACCES|ENOSPC|ENOENT|ETIMEDOUT|EIO|ECONNREFUSED)\b/g) ?? []);
  if (identifiers.size > 8) return;
  const primary = normalize(question);
  const terms = features([symptoms.length ? subject(primary) : primary, ...identifiers].join(" ").toLowerCase(), symptoms);
  const hasIdentifier = terms.some((t) => t.identifier);
  const names = terms.filter((t) => /^[a-z][a-z0-9_.-]+$/.test(t.term));
  const preciseAction = names.length >= 2 || (names.length === 1 && /启动失败|启动报错|failed to start/.test(query));
  const minimum = hasIdentifier ? 1 : 2;
  if (terms.length < minimum) return;
  const intent = JSON.stringify([board, [...required, ...counts].sort(), terms.map((item) => item.term).sort()]);
  let feedback: ReturnType<typeof outcomes> | undefined;
  let best: { doc: KnowledgeDocument; version: string; id: string } | undefined;
  let bestScore = 0;
  for (const doc of store.list()) {
    if (!index.has(doc)) index.set(doc, indexFields(doc));
    const fields = index.get(doc);
    if (!fields || fields.board !== board) continue;
    if (counts.length && (fields.channels.length !== 1 || counts[0] !== fields.channels[0])) continue;
    const { environment, topic, conclusion } = fields;
    if (fields.symptoms.length && !symptoms.length && !hasIdentifier && !preciseAction) continue;
    if (
      symptoms.some(
        (symptom) => !topic.includes(symptom) && (!conclusion.includes(symptom) || contradicted(conclusion)),
      )
    )
      continue;
    if (required.some((token) => !environment.has(token))) continue;
    let focus = 0;
    let matched = 0;
    let missing = false;
    for (const term of terms) {
      if (term.matches(topic)) focus++;
      else if (!term.matches(conclusion)) {
        if (term.required) missing = true;
        continue;
      }
      matched++;
    }
    if (missing || !focus || matched < minimum || matched * 2 < terms.length) continue;
    const version = store.reuseVersion(doc);
    if (!version) continue;
    const id = feedbackId(version, intent);
    feedback ??= outcomes(store);
    const outcome = feedback.get(id);
    if (outcome === "irrelevant" || outcome === "failed") continue;
    // Positive evidence only breaks an otherwise exact tie. It can never
    // override a stronger match or relax applicability and verification.
    const score = focus * 2 + matched + (outcome === "helpful" ? 0.5 : 0);
    if (score === bestScore) best = undefined;
    if (score > bestScore) {
      bestScore = score;
      best = { doc, version, id };
    }
  }
  if (!best) return;
  allowFeedback(store, best.doc.path, best.version, best.id);
  return { path: best.doc.path, status: "verified", ...(board ? { board } : {}), feedback_id: best.id };
}

/** Return a reference, never local content or evidence for an official hit. */
export function localMatch(store: KnowledgeStore, input: Lookup): Match | undefined {
  if (!knowledgeRecallEnabled() || input.source || isForumRef(input.manual ?? "")) return;
  if (!input.query.trim() || input.query.length > 1000 || (input.log?.length ?? 0) > 8000) return;
  try {
    return selectMatch(store, input);
  } catch {
    // A local read failure must not discard a successful manual search.
  }
}
