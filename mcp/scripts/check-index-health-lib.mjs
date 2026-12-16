/**
 * 索引健康检查的配置与纯逻辑。
 *
 * 这个模块不依赖 `dist/`、网络或进程环境副作用，`node:test` 可以直接导入并
 * 覆盖状态判定矩阵；真正发请求、读快照与写报告的部分在
 * `check-index-health.mjs`。
 */

/**
 * 手册 → 文档来源仓库与内容目录（只看中文内容目录，构建配置改动不算文档更新）。
 * Rspress / Sphinx 站点的索引与站点一起构建，用站点部署时间代替索引时间。
 *
 * 未确认公开来源仓库的手册必须显式写 `noSource: true`（可带 `note`），
 * 启动时 `assertSourcesCovered` 会拒绝任何既没有 `repo` 也没有 `noSource` 的
 * searchable 手册，避免新手册被静默标成 ✅。
 */
export const SOURCES = {
  "rdk-x": { repo: "rdk_x_doc", path: "docs" },
  "rdk-s": { repo: "rdk_s_doc", path: "docs" },
  "rdk-ultra": { repo: "rdk_doc", path: "docs" },
  tros: { repo: "tros_doc", path: "docs" },
  "model-zoo": { repo: "model_zoo_doc", path: "docs" },
  "case-s600": { repo: "case_doc", path: "docs" },
  "x5-cases": { repo: "x5_cases_doc", path: "docs" },
  magicbox: { repo: "magicbox_doc", path: "docs" },
  "stereo-camera": { repo: "accessories_stereo_camera_doc", path: "docs" },
  bmi088: { repo: "accessories_bmi088_doc", path: "docs" },
  "audio-kit": { repo: "accessories_audio_kit_doc", path: "docs" },
  "rdk-studio": { repo: "rdk_studio_doc", path: "docs" },
  xburn: { repo: "xburn_doc", path: "docs" },
  "oe-s": { repo: "oe_s_doc", private: true, path: "j6/docs", builtWithSite: true },
  "oe-llm-s100": { repo: "oe_llm_s100p_doc", private: true, path: "j6/docs", builtWithSite: true },
  // oe_* 是私有仓库：Actions 内置 GITHUB_TOKEN 只覆盖本仓库，读不到它们；
  // 配置 HEALTH_GITHUB_TOKEN 后可读；读不到时标 warn，不把工作流判红。
  // oe-llm-s600 只在打 tag 时发布，main 上的改动未发版属预期，只把原本 ok 的行降为警告。
  "oe-llm-s600": { repo: "oe_llm_s600_doc", private: true, path: "j6/docs", builtWithSite: true, releasedByTag: true },
  "oe-x5": { repo: "oe_x5_doc", private: true, path: "x5/cn", builtWithSite: true },
  "oe-x3": { repo: "oe_x3_doc", private: true, path: "xj3/cn", builtWithSite: true },
  // 文档源是 Sphinx 构建后的静态 HTML（D-Robotics/sdk_doc 的 html/）；
  // 索引 last-modified 与最后改动 html/ 的提交做比对。
  "x5-sdk": { repo: "sdk_doc", path: "html" },
};

/** 启动断言：每个 searchable 手册都必须有 SOURCES 配置（repo 或 noSource）。 */
export function assertSourcesCovered(manuals, sources = SOURCES) {
  const missing = manuals
    .filter((manual) => manual.searchable !== false && !sources[manual.id])
    .map((manual) => manual.id);
  if (missing.length > 0) {
    throw new Error(
      `索引健康检查缺少 SOURCES 配置（需配置来源仓库或 noSource: true）：${missing.join(", ")}`,
    );
  }
  for (const manual of manuals) {
    if (manual.searchable === false) continue;
    const source = sources[manual.id];
    if (!source.noSource && !source.repo) {
      throw new Error(`SOURCES.${manual.id} 需要配置 repo 或 noSource: true`);
    }
    if (source.noSource && source.repo) {
      throw new Error(`SOURCES.${manual.id} 不能同时配置 repo 与 noSource: true`);
    }
  }
}

/** CI 环境判定：GitHub Actions 等 CI 会设置 CI=true/1；显式 false/0 视为本地。 */
export function isCI(env = process.env) {
  const value = env?.CI;
  return value !== undefined && value !== "" && value !== "false" && value !== "0";
}

/** 时长文案：48 小时内输出小时，避免「落后 0 天」这种看不出问题的静默表述。 */
export function fmtDuration(ms) {
  const abs = Math.abs(ms);
  if (abs < 48 * 3_600_000) {
    if (abs < 3_600_000) return "不到 1 小时";
    return `${Math.round(abs / 3_600_000)} 小时`;
  }
  return `${Math.round(abs / 86_400_000)} 天`;
}

/** 线上索引的取时地址：Docusaurus 取索引文件本身；Rspress / Sphinx 取站点首页。 */
export function indexUrl(manual, source, origin) {
  if (source?.builtWithSite || !manual.indexPath) {
    return `${origin}${manual.basePath}/`;
  }
  return `${origin}${manual.indexPath}`;
}

/**
 * 取线上资源的 Last-Modified 时间戳（毫秒）。
 * 返回 null 表示响应正常但没有可解析的 Last-Modified；HTTP 失败直接抛错。
 */
export async function fetchLastModified(url, { fetchImpl = fetch, timeoutMs = 30_000 } = {}) {
  const res = await fetchImpl(url, { method: "HEAD", signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const value = res.headers.get("last-modified");
  const ts = value ? Date.parse(value) : NaN;
  return Number.isFinite(ts) ? ts : null;
}

/**
 * 查仓库里最后一次改动文档内容的提交（走 GitHub API）。
 * 返回带 state 的结果，调用方把 state 交给 evaluateManual 统一判定；
 * 网络/HTTP/解析异常直接抛错，由调用方记为 docState = "error"。
 */
export async function fetchDocCommit(source, { token = "", fetchImpl = fetch, timeoutMs = 30_000 } = {}) {
  if (!source || source.noSource) return { state: "skipped-no-source" };
  if (!token) return { state: "skipped-no-token" };
  const url = `https://api.github.com/repos/D-Robotics/${source.repo}/commits?path=${encodeURIComponent(
    source.path,
  )}&per_page=1`;
  const res = await fetchImpl(url, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "User-Agent": "rdk-docs-mcp-index-health",
    },
    signal: AbortSignal.timeout(timeoutMs),
  });
  // GitHub returns 409 for an empty or unavailable repository; both cannot be compared.
  if (res.status === 409) return { state: "empty" };
  // A token scoped to this repository sees another private repository as 404.
  // That is a token-scope limit, not a broken check; report a warning so CI stays usable.
  if (res.status === 404 && source.private) return { state: "private-unavailable" };
  if (!res.ok) throw new Error(`GitHub API ${res.status}`);
  const list = await res.json();
  if (!Array.isArray(list) || list.length === 0) return { state: "empty" };
  const entry = list[0] ?? {};
  const commit = entry.commit ?? {};
  const ts = Date.parse(commit.committer?.date ?? commit.author?.date ?? "");
  if (!Number.isFinite(ts)) throw new Error("最近文档提交的时间无法解析");
  return {
    state: "ok",
    ts,
    sha: typeof entry.sha === "string" ? entry.sha.slice(0, 7) : null,
    message: (commit.message ?? "").split("\n")[0],
  };
}

/**
 * 根据一次检查观测到的原始事实，判定单本手册的状态与备注（纯函数）。
 *
 * 观测对象：
 *   { id, title, indexKind, base, live, loadError,
 *     indexAt, indexError, docState, docError, commit, source }
 *
 * 判定规则（重要）：
 *   - fail 只升不降：releasedByTag 只能把原本 ok 的行降为 warn，绝不会把已有
 *     fail 覆盖成 warn；基线超限、加载失败、索引不可达始终是 fail。
 *   - 基线检查只对 Docusaurus 生效（Rspress 仅索引最新编号版本、Sphinx 记录数
 *     由构建决定，包内快照记录数不可比）。
 *   - 无 Last-Modified、无 token、GitHub API 失败、仓库无文档提交都属于「无法
 *     完成判定」：本地 warn，CI（ci: true）fail，绝不静默放过。
 *   - 标记 private 的文档源在 token 无权限（GitHub 返回 404）时只 warn，提示
 *     配置 HEALTH_GITHUB_TOKEN，不把整条 CI 判红。
 *   - 显式 noSource 的手册备注「未配置来源仓库，仅检查索引」并至少 warn。
 *   - 索引绝对年龄超限只记 warn（即使 CI 也不算故障）。
 *   - 构建期抓正文的手册（如 rdk-ultra）优先读包内快照；快照年龄超过 manifest
 *     的 maxAgeDays 时记 warn，提醒刷新快照（不升级为 fail，CI 不会因此变红）。
 */
export function evaluateManual(obs, options = {}) {
  const lagHours = options.lagHours ?? 6;
  const minRatio = options.minRatio ?? 0.8;
  const ageDays = options.ageDays ?? 45;
  const now = options.now ?? Date.now();
  const ci = options.ci ?? false;

  const source = obs.source ?? {};
  const row = {
    id: obs.id,
    title: obs.title,
    repo: source.repo ?? null,
    live: null,
    base: obs.base ?? 0,
    indexAt: null,
    docAt: null,
    docSha: null,
    status: "ok",
    notes: [],
  };
  let status = "ok";
  const notes = row.notes;

  // 降级：本地 warn，CI fail；已有 fail 保持 fail，已有 warn 保持 warn。
  const degrade = (note) => {
    notes.push(note);
    if (status === "ok") status = ci ? "fail" : "warn";
  };
  // 已知但非故障的配置状态（如 noSource）：至少 warn，CI 下也不升级为 fail。
  const warnAtLeast = (note) => {
    notes.push(note);
    if (status === "ok") status = "warn";
  };

  // 1) 索引加载与记录数基线。
  if (obs.loadError) {
    status = "fail";
    notes.push(`加载失败：${obs.loadError}`);
  } else {
    row.live = obs.live ?? 0;
    if (row.live === 0) {
      status = "fail";
      notes.push("0 条记录");
    } else if (obs.indexKind === "docusaurus" && row.base > 0 && row.live < row.base * minRatio) {
      status = "fail";
      notes.push(`记录数 ${row.live} 低于基线 ${row.base} 的 ${Math.round(minRatio * 100)}%`);
    }
  }

  // 2) 线上索引时间。
  if (obs.indexError) {
    status = "fail";
    notes.push(`索引不可达：${obs.indexError}`);
  } else if (obs.indexAt == null) {
    degrade("索引无 last-modified，无法判定索引时间");
  } else {
    row.indexAt = obs.indexAt;
  }

  // 3) 仓库最近文档提交：先算 lag，再决定状态，最后记录备注。
  const docState = obs.docState ?? "skipped-no-source";
  if (docState === "ok") {
    const commit = obs.commit;
    if (!commit || !Number.isFinite(commit.ts)) {
      degrade("文档提交查询失败：缺少有效的提交时间");
    } else {
      row.docAt = commit.ts;
      row.docSha = commit.sha ?? null;
      const lagging = row.indexAt != null && row.indexAt + lagHours * 3_600_000 < commit.ts;
      if (lagging) {
        // releasedByTag 只把原本 ok 的行降为 warn；已有 fail/warn 不降级。
        if (source.releasedByTag) {
          notes.push("按 tag 发布，main 有未发版改动");
          if (status === "ok") status = "warn";
        } else {
          status = "fail";
        }
        notes.push(
          `文档提交 ${commit.sha ?? "?"} 比索引新 ${fmtDuration(commit.ts - row.indexAt)}，索引未跟上`,
        );
      }
    }
  } else if (docState === "empty") {
    degrade(`仓库 ${source.repo ?? "?"} 在 ${source.path ?? "?"} 下没有文档提交，无法比对`);
  } else if (docState === "skipped-no-token") {
    degrade("未配置 GITHUB_TOKEN，跳过文档提交比对");
  } else if (docState === "skipped-no-source") {
    warnAtLeast(source.note ?? "未配置来源仓库，仅检查索引");
  } else if (docState === "private-unavailable") {
    warnAtLeast(
      `私有仓库 ${source.repo ?? "?"}，当前 token 无读取权限，跳过文档提交比对（可配置 HEALTH_GITHUB_TOKEN）`,
    );
  } else if (docState === "error") {
    degrade(`文档提交查询失败：${obs.docError ?? "未知错误"}`);
  } else {
    throw new Error(`未知的 docState：${docState}`);
  }

  // 4) 兜底：文档没变也确实很久没动索引，只记警告，不当故障。
  //    expandBodies 手册检索的是包内快照，线上索引年龄不代表用户看到的旧内容；
  //    这类手册由下面的快照年龄检查负责。
  if (row.indexAt != null && status === "ok" && !Number.isFinite(obs.snapshotBuiltAt)) {
    const age = now - row.indexAt;
    if (age > ageDays * 86_400_000) {
      status = "warn";
      notes.push(`索引 ${fmtDuration(age)}未更新`);
    }
  }

  // 5) 包内快照年龄：expandBodies 手册检索的是仓库里的快照，不是线上索引。
  //    快照过老只记 warn（不升级 fail），让报告能看见而 CI 不因此长期红灯。
  if (Number.isFinite(obs.snapshotBuiltAt) && Number.isFinite(obs.snapshotMaxAgeDays)) {
    const snapshotAge = now - obs.snapshotBuiltAt;
    if (snapshotAge > obs.snapshotMaxAgeDays * 86_400_000) {
      const built = new Date(obs.snapshotBuiltAt).toISOString().slice(0, 10);
      warnAtLeast(`包内快照构建于 ${built}（${fmtDuration(snapshotAge)}前，超过 maxAgeDays ${obs.snapshotMaxAgeDays}）`);
    }
  }

  row.status = status;
  return row;
}
