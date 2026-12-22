import { z } from "zod";
import { diagnose, hasSymptom } from "./diagnosis.js";
import { isForumRef } from "./forum.js";
import { fetchText } from "./http.js";
import { localMatch } from "./knowledge-recall.js";
import type { KnowledgeStore } from "./knowledge-store.js";
import { modelSearchInput, normalizeModelName, type ModelSearchInput, type createModelSearch } from "./model-zoo.js";
import {
  EXACT_BOARDS,
  exactBoards,
  exactManualScope,
  manualBoard,
  withoutBoards,
  type ExactBoard,
} from "./products.js";
import { compactWarnings } from "./present.js";
import { interactiveTimeoutMs, searchDocs, type SearchInput } from "./service.js";
import { searchSkills, type SkillServiceDeps } from "./skill-service.js";

export const contextFields = {
  board: z.enum(EXACT_BOARDS).optional().describe("Exact board. Omit for comparisons."),
  environment: z
    .string()
    .trim()
    .min(1)
    .max(240)
    .optional()
    .describe("OS, SDK, sensor and version constraints only. Put the symptom and component in query. Exclude secrets."),
};
const problemFields = {
  ...contextFields,
  query: z.string().trim().min(1).max(1000).describe("Short task or symptom in the user’s words. Keep the affected component. Omit reply format and interaction instructions."),
  log: z
    .string()
    .trim()
    .min(1)
    .max(8000)
    .optional()
    .describe("Short relevant error excerpt, remove personal details and secrets."),
};
export const issueInput = z.object(problemFields).strict();
export const taskInput = z
  .object({
    ...problemFields,
    source: z.literal("docs").optional().describe("Restrict to manuals. Omit to route automatically."),
    model: modelSearchInput
      .omit({ board: true, offset: true, limit: true })
      .optional()
      .describe("Explicit model name, task or deployment constraints."),
  })
  .strict();
type TaskInput = z.infer<typeof taskInput>;
type TaskDeps = {
  knowledge: KnowledgeStore;
  searchModels: ReturnType<typeof createModelSearch>;
  skillDeps?: SkillServiceDeps;
  catalogTimeoutMs?: number;
};

type ScopedInput = Omit<SearchInput, "board"> & { board?: ExactBoard; environment?: string };
/** Only the manual backend uses family IDs. Scope checks and local workarounds always use exact IDs. */
export async function scopedDocs(input: ScopedInput) {
  const { board, environment, ...search } = input;
  const targets = exactBoards([board, environment, exactManualScope(input.manual)].join(" "));
  const named = exactBoards(input.query);
  if (targets.length > 1 || (targets.length && named.some((b) => b !== targets[0]))) {
    throw new Error("Board conflict. Use a single exact board or omit board for a comparison.");
  }
  const target = targets[0] ?? (named.length === 1 ? named[0] : undefined);
  const forumOnly = input.source === "forum" || isForumRef(input.manual ?? "");
  if (target === "ultra" && !forumOnly && !search.manual) search.manual = "rdk-ultra";
  if (target) {
    search.altQueries = search.altQueries?.filter((q) => exactBoards(q).every((b) => b === target));
  }
  const result = await searchDocs({ ...search, board: target && manualBoard(target) }, fetchText);
  if (target === "s100p" && !forumOnly) {
    result.warnings.unshift(
      "S100P shares the S100 manual family. Verify the exact variant before using any S100 procedure.",
    );
  }
  return result;
}

const convert = /转成|转换|量化|\b(ptq|qat|convert|quantiz\w*)\b/i;
const workflow =
  /部署|接入|配置|调试|搭建|安装|烧录|刷机|标定|调优|移植|工作流|技能|跑起来|bring[- ]?up|setup|install|deploy|skills?/i;
const modelIntent =
  /模型|预编译|model zoo|models?\b|yolo|检测网络|目标检测|图像分类|语音识别|姿态估计|分割网络|resnet|qwen|mobilenet|convnext|ocr\b/i;
const modelTask =
  /目标检测|图像分类|实例分割|分割|语音识别|姿态估计|文字识别|视觉语言模型|文本生成|object-detection|image-classification|ocr\b|asr\b/i;

function intentFor(input: TaskInput, comparison: boolean, forceDiagnosis: boolean) {
  if (input.source === "docs") return "docs";
  if (comparison) return "comparison";
  if (forceDiagnosis || input.log || hasSymptom(input.query)) return "diagnosis";
  if (/技能|\bskills?\b/i.test(input.query)) return "workflow";
  if (
    !input.model &&
    !workflow.test(input.query) &&
    /(?:接口|API|参数|命令|用法|文档|手册|hrt_model_exec|hb_model_info)/i.test(input.query)
  )
    return "docs";
  if (convert.test(input.query) && !/优先.*现成|先找|没有.*再|优先.*预编译/.test(input.query)) return "workflow";
  if (input.model || modelIntent.test(input.query) || modelTask.test(input.query)) return "models";
  return workflow.test(input.query) ? "workflow" : "docs";
}

function modelParams(input: TaskInput, board: ExactBoard): ModelSearchInput {
  const query = normalizeModelName(withoutBoards(input.query));
  const task = query.match(modelTask)?.[0];
  const keywords = query.replace(modelTask, " ").match(/[a-z][\w.-]*/gi) ?? [];
  const names = keywords.filter(
    (word) =>
      !/^(?:rdk|bpu|bin|hbm|onnx|ptq|qat|sdk|runtime|format|fps|target|ram|memory|mib|gib|mb|gb|models?|zoo|deploy|for|i|can|a|the|use|run|on|what|is|are|available|find|show|me|precompiled|please|to|how|in|with|and|my|of|board|only)$/i.test(
        word,
      ),
  );
  const name = names.find((word) => /\d/.test(word) && !/^v?\d+(\.\d+)*$/i.test(word)) ?? names[0];
  const constraints: ModelSearchInput = {};
  const runtime = [input.environment, query].join(" ").match(/\b(?:sdk|runtime)\s*v?\d+(?:\.\d+)*/i);
  const memory = query.match(/(?:可用内存|内存|ram|memory)\s*[:：]?\s*(\d{1,6})\s*(MiB|GiB)\b/i);
  const fps = query.match(/(?:目标|至少|要求|target|≥|>=)\s*(\d{1,4}(?:\.\d+)?)\s*(?:fps|帧)/i);
  const exclude = query.match(/(?:不要|不用|排除|不接受|不使用|不支持)\s*\.?(bin|hbm)\b/i);
  const format = (exclude ? query.replace(exclude[0], "") : query).match(
    /\b(bin|hbm)\b\s*(?:格式|制品|文件|only)|(?:只要|只用|仅用|只接受|仅限|格式|format)\s*[:：]?\s*\.?(bin|hbm)\b/i,
  );
  if (exclude) constraints.exclude_format = exclude[1];
  if (runtime) constraints.runtime = runtime[0];
  if (memory && Number(memory[1])) constraints.memory_mb = Number(memory[1]) * (/GiB/i.test(memory[2]) ? 1024 : 1);
  if (fps && Number(fps[1])) constraints.target_fps = Number(fps[1]);
  if (format) constraints.format = format[1] ?? format[2];
  return { board, query: name?.slice(0, 200), task, ...constraints, ...input.model, limit: 3 };
}

// A slow public catalog should not block a usable manual or local diagnostic.
// Underlying shared readers retain their own network deadlines and caches.
async function bounded<T>(work: Promise<T>, ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work.then(
        (value) => ({ status: "ok" as const, value }),
        () => ({ status: "unavailable" as const }),
      ),
      new Promise<{ status: "timeout" }>((resolve) => {
        timer = setTimeout(() => resolve({ status: "timeout" }), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function manuals(query: string, board?: ExactBoard) {
  const docs = await scopedDocs({ query, board, source: "docs", limit: 3, indexTimeoutMs: interactiveTimeoutMs() });
  const hits = docs.noGoodMatch
    ? []
    : docs.hits.map(({ title, url, snippet, matchedVia }) => ({
        title,
        url,
        snippet: snippet.slice(0, 160),
        matchedVia,
      }));
  return {
    hits,
    matchQuality: docs.matchQuality,
    confidence: docs.hits[0]?.confidence,
    noGoodMatch: docs.noGoodMatch,
    warnings: compactWarnings(docs.warnings)
      .slice(0, 3)
      .map((w) => w.slice(0, 200)),
  };
}

async function workflows(input: TaskInput, board: ExactBoard | undefined, deps: TaskDeps) {
  const result = await searchSkills(
    { source: "marketplace", query: input.query.slice(0, 500), board, limit: 2 },
    deps.skillDeps,
  );
  return {
    matches: (result.marketplace_matches ?? []).map(({ skill_id, display_name, platform_scope, source_url }) => ({
      skill_id,
      display_name,
      platform_scope,
      source_url,
    })),
    guidance: "Check the selected Skill's content and prerequisites. Never auto-install.",
  };
}

async function candidates(input: TaskInput, board: ExactBoard, deps: TaskDeps) {
  const result = await deps.searchModels(modelParams(input, board));
  const matches = result.matches
    .filter((m) => m.deployment_status !== "blocked")
    .map((m) => ({
      id: m.id,
      name: m.name,
      board: m.board,
      task: m.task,
      page_url: m.page_url,
      verification: m.verification,
      accuracy_status: m.accuracy_status,
      deployment_status: m.deployment_status,
      formats: [...new Set(m.assets.map((a) => a.format))],
    }));
  return { matches, deployment: result.deployment, catalog_url: result.catalog_url };
}

export async function resolveTask(input: TaskInput, deps: TaskDeps, forceDiagnosis = false) {
  const context = exactBoards([input.board, input.environment, input.log, input.model?.query].join(" "));
  const boards = exactBoards(input.query);
  if (
    context.length > 1 ||
    (context.length && boards.some((b) => b !== context[0])) ||
    (forceDiagnosis && boards.length > 1)
  ) {
    return {
      intent: "clarify",
      reason: "board_conflict",
      missing: ["board"],
      guidance: "只核对目标板的准确型号，再沿用原问题继续。不要跨板型套用操作步骤。",
    };
  }
  const comparison = boards.length > 1;
  const board = context[0] ?? (comparison ? undefined : boards[0]);
  if (
    board &&
    boards.length === 1 &&
    !input.log &&
    !input.model &&
    !forceDiagnosis &&
    /^(?:我(?:的|用的)?)?(?:开发板|板卡|板子|型号)?(?:是|用的是)?[\s，。！!]*$/.test(withoutBoards(input.query))
  ) {
    return {
      intent: "clarify",
      board,
      missing: ["task"],
      guidance: "将该板型与上一轮问题一起传入，已有任务时直接继续。没有上文时再询问具体需求。",
    };
  }
  const intent = intentFor(input, comparison, forceDiagnosis);
  if (intent === "models" && !board) {
    return {
      intent,
      missing: ["board"],
      guidance: "先看上下文中的板型。仍不明确时只问目标板型号，再沿用原任务选择制品。",
    };
  }
  const text = [input.query, input.log].filter(Boolean).join("\n");
  const diagnosis = intent === "diagnosis" ? diagnose(text, input.environment) : undefined;
  const hostOnly = diagnosis?.category === "host";
  const match = comparison
    ? undefined
    : localMatch(deps.knowledge, {
        query: input.query,
        log: input.log,
        board,
        environment: input.environment,
        source: input.source,
      });
  const budget = deps.catalogTimeoutMs ?? 2500;
  const missing = !board && !comparison && !hostOnly && !match && intent !== "docs" ? ["board"] : [];
  const [manualResult, skillResult, modelResult] = await Promise.all([
    hostOnly ? { status: "skipped" as const } : bounded(manuals(text, board), 4000),
    intent === "workflow" ? bounded(workflows(input, board, deps), budget) : undefined,
    intent === "models" && board ? bounded(candidates(input, board, deps), budget) : undefined,
  ]);
  const docs = manualResult.status === "ok" ? { status: "ok", ...manualResult.value } : { ...manualResult, hits: [] };
  const skills = skillResult?.status === "ok" ? { status: "ok", ...skillResult.value } : skillResult;
  const models = modelResult?.status === "ok" ? { status: "ok", ...modelResult.value } : modelResult;
  const skill = skillResult?.status === "ok" && skillResult.value.matches[0];
  const first = docs.hits[0];
  function nextStep() {
    if (match) return { tool: "get_knowledge", arguments: { path: match.path, view: "reuse" } };
    if (modelResult?.status === "ok") return modelResult.value.deployment.next;
    if (skill) return { tool: "get_skill", arguments: { skill_id: skill.skill_id, include_content: true } };
    if (first) return { tool: "get_page", arguments: { url: first.url } };
  }
  const next = nextStep();
  const catalog = modelResult ?? skillResult;
  const guidance =
    catalog && catalog.status !== "ok"
      ? "目录暂不可用。先用已有资料，不要立即重复请求或断言没有候选。"
      : !next && !diagnosis
        ? "当前资料不足。优先沿用已有上下文，只补充识别问题所需的关键信息。"
        : undefined;
  return {
    intent,
    board,
    ...(comparison ? { boards } : {}),
    missing,
    docs,
    skills,
    models,
    diagnosis,
    ...(match ? { local_matches: [match] } : {}),
    // A future obligation for the agent, separate from the next diagnostic
    // step. A read-only tool cannot infer the outcome of work in another app.
    ...(intent !== "docs" && !input.source ? { after_observation: {
      tool: "capture_knowledge",
      kind: diagnosis ? "case" : "method",
      required_if: "取得可复用的新实测、失败经验或用户反馈后，查重并在答复前写入完整文档。仅查资料跳过。",
      body: diagnosis ? "复现条件、实际排查、观测对照、排除项和未验证范围" : "适用环境、实际操作、结果、失败分支和限制",
    } } : {}),
    next,
    guidance,
  };
}
