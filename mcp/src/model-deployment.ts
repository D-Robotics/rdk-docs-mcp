import type { ModelSearchInput } from "./model-zoo.js";

type DeploymentStatus = "candidate" | "needs_validation" | "blocked";
type Route =
  | "confirm_board"
  | "choose_task"
  | "page_empty"
  | "adjust_filters"
  | "convert_or_refine"
  | "blocked"
  | "validate_candidate"
  | "verify_on_board";

/** A catalog row never attests to compatibility with this user's runtime. */
export function deploymentAssessment(
  verification: string,
  accuracy: string,
  evidence: (string | undefined)[],
  assets: { sha256?: string | null }[],
): { deployment_status: DeploymentStatus; blockers: string[] } {
  const blockers: string[] = [];
  if (/^(?:failed|fail|failure)$/i.test(verification)) blockers.push("board_smoke_failed");
  if (accuracy === "failed") blockers.push("accuracy_failed");
  // A passing report for a different binary is not deployment evidence.
  const expected = new Set(evidence.filter((d) => d !== undefined).map((d) => d.toLowerCase()));
  const digests = assets.map((a) => a.sha256?.toLowerCase());
  const linked = digests.some((d) => d && expected.has(d));
  if (expected.size > 1 || (expected.size && !linked && digests.every(Boolean))) blockers.push("artifact_mismatch");
  const tested = verification === "board_smoke_passed" && accuracy === "passed" && (!expected.size || linked);
  return { deployment_status: blockers.length ? "blocked" : tested ? "candidate" : "needs_validation", blockers };
}

export function deploymentPlan(
  input: ModelSearchInput,
  matches: { model: { id: string }; deployment_status: DeploymentStatus }[],
  total: number,
  filtered: boolean,
  multipleTasks: boolean,
) {
  const { board, runtime, memory_mb, target_fps } = input;
  function plan(route: Route, topic: string, checks: string[], modelId?: string) {
    const query = board ? `RDK ${board.toUpperCase()} ${topic}` : topic;
    return {
      route,
      ...(modelId ? { model_id: modelId } : {}),
      checks,
      next: { tool: "search_docs" as const, arguments: { query, ...(board ? { board } : {}) } },
    };
  }
  if (!board) return plan("confirm_board", "RDK 板卡型号", ["确认目标板的准确型号，再按板型筛选制品。"]);
  if (total && !matches.length) return plan("page_empty", "模型部署", ["当前页为空，使用 offset=0 查看首批候选。"]);
  if ((!input.query && !input.task) || multipleTasks) {
    return plan("choose_task", "模型示例", ["先明确具体任务类型，再选对应的模型制品。"]);
  }
  if (!matches.length) {
    if (filtered)
      return plan("adjust_filters", "模型验证", [
        "有同板候选，但未满足制品格式、体积或验证条件。检查缺失的元数据或调整筛选后重试。",
      ]);
    return plan("convert_or_refine", "模型转换 量化 工具链", [
      "未找到同板制品。核对任务和模型别名，禁止代用其他板型的二进制。",
      "如有源模型，查明目标平台工具链、支持的算子和输入规格，再决定是否需要校准、量化和编译。",
      "对照原模型验证精度，在目标板测量速度和峰值内存。",
    ]);
  }
  const choice = matches.find((m) => m.deployment_status !== "blocked");
  if (!choice)
    return plan("blocked", "模型转换 精度验证", [
      "当前页候选存在验证失败或制品证据冲突。先查对应报告，另选候选或从源模型重新转换。",
    ]);
  const needsValidation = choice.deployment_status === "needs_validation";
  return plan(
    needsValidation ? "verify_on_board" : "validate_candidate",
    "模型部署 推理示例",
    [
      needsValidation ? "缺少完整的板端和精度验证，先复测。" : "目录报告板端和精度通过，仍需在当前环境复核。",
      `核对模型页和示例要求、板型、制品格式与${runtime ? "目标运行时 " + runtime : "本机 SDK 和运行时版本"}。`,
      "核对文件与验证报告的 SHA-256，缺失时保留未核验标记。按示例的输入形状、预处理和后处理复测已知样本。",
      `实测峰值内存${memory_mb ? "（可用 " + memory_mb + " MiB）" : ""}与稳态帧率${target_fps ? "（目标 " + target_fps + " FPS）" : ""}。文件大小不能代替内存测量。`,
    ],
    choice.model.id,
  );
}
