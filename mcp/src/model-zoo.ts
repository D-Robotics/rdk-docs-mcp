import { z } from "zod";
import { EXACT_BOARDS, exactBoards, withoutBoards } from "./products.js";
import { deploymentAssessment, deploymentPlan } from "./model-deployment.js";

export const MODEL_ZOO_URL = "https://d-robotics.github.io/rdk_model_zoo/";
export const MODEL_ZOO_DATA = `${MODEL_ZOO_URL}data.js`;
const MAX_BYTES = 16 * 1024 * 1024;
const TTL_MS = 10 * 60_000;

const https = z.url({ protocol: /^https$/ });
const artifact = z.object({
  format: z.string().min(1), filename: z.string().min(1), url: https,
  sha256: z.string().regex(/^[a-f0-9]{64}$/i).nullish(), sizeBytes: z.number().int().nonnegative().nullish(),
});
const evidence = z.object({ url: https, job_id: z.string().optional(), artifact_sha256: z.string().optional() });
const catalog = z.object({
  schemaVersion: z.literal(1), catalog: z.object({ status: z.literal("published") }),
  candidatePreview: z.literal(false).optional(), localCandidatePreview: z.literal(false).optional(),
  technicalPassedPreview: z.literal(false).optional(),
  models: z.array(z.object({
    id: z.string().min(1), catalogId: z.string().min(1), name: z.string().min(1), variantName: z.string().optional(),
    modelSize: z.string().optional(), family: z.string().optional(), taskId: z.string().min(1),
    description: z.string().optional(), descriptionEn: z.string().optional(),
    releasePlatform: z.string().min(1), releaseStatus: z.string().min(1), source: https.nullish(),
    assets: z.array(artifact), validation: z.object({
      board_smoke: z.string().optional(), accuracy: z.string().optional(),
      evidence: z.object({ board_smoke: evidence.optional(), accuracy: evidence.optional() }).optional(),
    }).nullish(),
    accuracyEvaluation: z.object({ status: z.string(), report_url: https.optional(), job_id: z.string().optional() }).nullish(),
  })),
});

async function fetchCatalog(): Promise<string> {
  if (process.env.RDK_DOCS_OFFLINE === "1") throw new Error("Model Zoo network access is disabled by RDK_DOCS_OFFLINE");
  const signal = AbortSignal.timeout(50_000);
  for (let attempt = 0; ; attempt++) {
    try { return await fetchCatalogOnce(signal); }
    catch (error) {
      const cause = error instanceof Error ? error.cause : undefined;
      const code = cause && typeof cause === "object" && "code" in cause ? cause.code : undefined;
      if (attempt === 0 && !signal.aborted && (code === "ECONNRESET" || code === "UND_ERR_SOCKET")) continue;
      if (code) throw new Error(`Model Zoo catalog request failed (${String(code)})`, { cause: error });
      throw error;
    }
  }
}

async function fetchCatalogOnce(signal: AbortSignal): Promise<string> {
  const response = await fetch(MODEL_ZOO_DATA, { signal, redirect: "error" });
  if (!response.ok || !response.body) throw new Error(`Model Zoo catalog HTTP ${response.status}`);
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  const reader = response.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_BYTES) throw new Error("Model Zoo catalog exceeds the 16 MiB limit");
      chunks.push(value);
    }
  } finally {
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString("utf8");
}

function parseCatalog(raw: string) {
  // The public site wraps JSON in an assignment. Do not execute scripts or accept arbitrary expressions.
  const payload = /^\s*window\.MODEL_DATA\s*=\s*/.exec(raw);
  if (!payload) throw new Error("Unexpected Model Zoo data wrapper");
  const parsed = catalog.safeParse(JSON.parse(raw.slice(payload[0].length).trim().replace(/;$/, "")));
  if (!parsed.success) throw new Error(`Invalid published Model Zoo catalog (${parsed.error.issues[0]?.path.join(".")})`);
  return parsed.data.models.flatMap(model => {
    const board = EXACT_BOARDS.find(board => board === model.releasePlatform.toLowerCase());
    if (!board || !model.assets.length || !["released", "converted", "official"].includes(model.releaseStatus)) return [];
    const smoke = model.validation?.board_smoke?.trim().toLowerCase();
    const board_verified = smoke === "passed" || (smoke === undefined && model.releaseStatus === "released");
    const reportedAccuracy = [model.validation?.accuracy, model.accuracyEvaluation?.status].map(status => status?.trim().toLowerCase());
    const accuracy_status = reportedAccuracy.some(value => value === "failed" || value === "fail" || value === "failure") ? "failed"
      : reportedAccuracy.some(value => value === "passed" || value === "pass") ? "passed"
        : model.validation?.accuracy ?? model.accuracyEvaluation?.status ?? "not_reported";
    return [{
      model, board, board_verified, accuracy_status,
      verification: smoke === "passed" ? "board_smoke_passed" : board_verified ? "published_board_verified" : smoke ?? "not_reported",
    }];
  });
}

const TASK_ALIASES: Record<string, string[]> = {
  "目标检测": ["object-detection"], "分类": ["image-classification", "video-cls"],
  "图像分类": ["image-classification"], "姿态估计": ["pose-estimation"],
  "分割": ["instance-segmentation", "promptable-image-segmentation", "semseg"],
  "实例分割": ["instance-segmentation"], "文本生成": ["text-generation"],
  "视觉语言模型": ["vision-language-model"], "vlm": ["vision-language-model"],
  "语音识别": ["asr", "speech-recognition"], "asr": ["asr", "speech-recognition"],
  "ocr": ["ocr-det", "ocr-rec"], "文字识别": ["ocr-det", "ocr-rec"],
};

/** Preserve a spaced generation as one identifier, without treating e.g. "30 FPS" as a model. */
export function normalizeModelName(text: string): string {
  return text.replace(/\b(yolo|resnet|mobilenet|qwen|convnext)\s+(v?\d+(?:\.\d+)?[a-z]*)\b(?!\s*(?:fps|帧|gib|mib|gb|mb))/gi, "$1$2");
}

export const modelSearchInput = z.object({
  query: z.string().trim().min(1).max(200).optional().describe("Model/variant keywords, e.g. YOLO11 or ConvNeXt. Omit to browse."),
  board: z.enum(EXACT_BOARDS).optional().describe("Exact release board. S100 and S100P are different targets."),
  task: z.string().trim().min(1).max(80).optional().describe("Model task such as object-detection, image-classification, or 目标检测; omit to browse."),
  verified_only: z.boolean().optional().describe("Only entries with board-verification evidence; official SDK status alone does not qualify."),
  format: z.string().trim().min(1).max(32).optional().describe("Exact artifact format, e.g. BIN or HBM."),
  exclude_format: z.string().trim().min(1).max(32).optional().describe("Reject this artifact format."),
  max_asset_bytes: z.number().int().positive().optional().describe("Maximum bytes per file. Excludes unknown sizes."),
  runtime: z.string().trim().min(1).max(100).optional().describe("SDK/runtime to check on target. Not an asserted catalog match."),
  memory_mb: z.number().int().positive().optional().describe("Available memory in MiB to verify on target. File size is not RAM usage."),
  target_fps: z.number().positive().optional().describe("Throughput goal for on-board testing, not a catalog performance claim."),
  limit: z.number().int().min(1).max(20).optional(),
  offset: z.number().int().min(0).max(100_000).optional(),
}).strict();
export type ModelSearchInput = z.infer<typeof modelSearchInput>;

/** One independent, lazy cache per MCP server. Failed loads are never cached. */
export function createModelSearch(read: () => Promise<string> = fetchCatalog) {
  let snapshot: ReturnType<typeof parseCatalog> | undefined;
  let fetchedAt = 0;
  let inFlight: Promise<void> | undefined;
  return async (input: ModelSearchInput) => {
    const boards = exactBoards(input.query ?? "");
    if (boards.length > 1 || (input.board && boards.length && !boards.includes(input.board))) {
      throw new Error("Conflicting boards. Request one exact release board at a time.");
    }
    const target = input.board ?? boards[0];
    const query = normalizeModelName(withoutBoards(input.query ?? "")).toLowerCase() || undefined;
    if (!snapshot || Date.now() - fetchedAt >= TTL_MS) {
      inFlight ??= read().then(raw => {
        snapshot = parseCatalog(raw);
        fetchedAt = Date.now();
      }).finally(() => { inFlight = undefined; });
      await inFlight;
    }
    const tokens = query?.split(/\s+/) ?? [];
    // A model generation must match as a whole number. YOLO11 may include YOLO11n, never YOLO110.
    const identifiers = tokens.filter(t => /[a-z]/.test(t) && /\d/.test(t)).map(t =>
      new RegExp(t.replace(/[.*+?^$(){}|[\]\\]/g, "\\$&") + (/\d$/.test(t) ? "(?!\\d)" : "")));
    const task = input.task?.toLowerCase();
    const tasks = task ? (Object.hasOwn(TASK_ALIASES, task) ? TASK_ALIASES[task] : [task]) : undefined;
    const rows = snapshot ?? [];
    let filtered = false;
    const ranked = rows.flatMap(row => {
      const { model, board, board_verified } = row;
      if ((target && board !== target) || (tasks && !tasks.includes(model.taskId))) return [];
      const names = [model.name, model.variantName, model.family, model.modelSize, model.catalogId, model.id].filter(Boolean).map(name => normalizeModelName(name!).toLowerCase());
      // Prose can mention a predecessor or competitor without naming this model.
      if (!identifiers.every(pattern => names.some(name => pattern.test(name)))) return [];
      const text = `${names.join(" ")} ${model.taskId} ${model.description ?? ""} ${model.descriptionEn ?? ""}`.toLowerCase();
      if (!tokens.every(token => text.includes(token))) return [];
      const assets = model.assets.filter(a =>
        (!input.format || a.format.toLowerCase() === input.format.toLowerCase()) &&
        a.format.toLowerCase() !== input.exclude_format?.toLowerCase() &&
        (input.max_asset_bytes === undefined || (a.sizeBytes != null && a.sizeBytes <= input.max_asset_bytes)));
      if (!assets.length || (input.verified_only && !board_verified)) {
        filtered = true;
        return [];
      }
      const evidence = model.validation?.evidence;
      const assessment = deploymentAssessment(row.verification, row.accuracy_status,
        [evidence?.board_smoke?.artifact_sha256, evidence?.accuracy?.artifact_sha256], assets);
      const score = (query && names.includes(query) ? 100 : 0) + tokens.filter(token => names.some(name => name.includes(token))).length;
      return [{ ...row, ...assessment, assets, score }];
    }).sort((a, b) => Number(a.deployment_status === "blocked") - Number(b.deployment_status === "blocked") ||
      b.score - a.score || Number(b.deployment_status === "candidate") - Number(a.deployment_status === "candidate") ||
      Number(b.board_verified && !b.blockers.length) - Number(a.board_verified && !a.blockers.length) ||
      a.model.id.localeCompare(b.model.id));
    const offset = input.offset ?? 0;
    const limit = input.limit ?? 5;
    const page = ranked.slice(offset, offset + limit);
    return {
      catalog_url: MODEL_ZOO_URL, catalog_fetched_at: new Date(fetchedAt).toISOString(),
      available_tasks: [...new Set(rows.filter(row => !target || row.board === target).map(row => row.model.taskId))].sort(),
      total: ranked.length, next_offset: offset + limit < ranked.length ? offset + limit : null,
      deployment: deploymentPlan({ ...input, board: target, query }, page, ranked.length, filtered,
        new Set(ranked.map(row => row.model.taskId)).size > 1),
      matches: page.map(({ model, board, board_verified, verification, accuracy_status, assets, deployment_status, blockers }) => ({
        id: model.id, name: model.name, variant: model.variantName ?? model.name, board, task: model.taskId,
        release_status: model.releaseStatus, board_verified, verification,
        deployment_status, blockers,
        board_evidence: model.validation?.evidence?.board_smoke,
        accuracy_status, accuracy_evidence: model.validation?.evidence?.accuracy ?? (model.accuracyEvaluation?.report_url
          ? { url: model.accuracyEvaluation.report_url, job_id: model.accuracyEvaluation.job_id } : undefined),
        page_url: `${MODEL_ZOO_URL}#model/${encodeURIComponent(model.catalogId)}`, sample_url: model.source ?? undefined,
        assets: assets.map(a => ({ format: a.format.toUpperCase(), filename: a.filename, url: a.url,
          sha256: a.sha256 ?? undefined, size_bytes: a.sizeBytes ?? undefined })),
      })),
      guidance: "Never deploy blocked rows. Published board status can lack a smoke test. Verify the selected artifact, runtime, inputs, accuracy, RAM and FPS on target. The catalog does not certify local performance.",
    };
  };
}
