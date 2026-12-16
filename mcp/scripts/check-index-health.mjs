#!/usr/bin/env node
/**
 * 索引健康检查（metric H5 / A2），由 .github/workflows/health-index.yml 每 6 小时执行一次。
 *
 * 判定「索引是否跟上了文档」，而不是「站点是否刚部署过」：
 * 拿该手册对应仓库里最后一次改动文档内容的提交时间，与线上索引的
 * last-modified 比较，落后超过 INDEX_LAG_HOURS 才判失败。
 *
 * 其余失败条件：索引加载不出来、记录数为 0、记录数跌破包内快照基线。
 * 基线检查只对 Docusaurus 手册生效：Rspress 只索引最新编号版本，Sphinx 的
 * 记录数由构建决定，包内快照的记录数不可比，对它们只保留「0 记录」检查。
 *
 * 不静默降级（判定逻辑在 check-index-health-lib.mjs，有状态矩阵测试）：
 *   - 线上索引没有 Last-Modified：本地 warn，CI（process.env.CI）fail；
 *   - 无 GITHUB_TOKEN / GitHub API 失败 / 仓库在文档目录下没有提交：
 *     报告写明确 note，本地 warn，CI fail；
 *   - 未确认来源仓库的手册（SOURCES 里的 noSource）：备注「未配置来源仓库，仅检查索引」
 *     并至少 warn，不会静默标 ✅；x5-sdk 已映射到 D-Robotics/sdk_doc 的 html/；
 *   - releasedByTag（按 tag 发布）只把原本 ok 的行降为 warn，绝不会把已 fail 的行
 *     覆盖成 warn；
 *   - 索引绝对年龄超过 INDEX_AGE_DAYS 只记 warn，即使 CI 也不算故障；
 *   - 构建期抓正文的手册（如 rdk-ultra）优先读包内快照，线上索引年龄不参与
 *     该警告；快照超过 manifest 的 maxAgeDays 时记 warn，不升级为 fail。
 *
 * 启动时会断言所有 searchable 手册都在 SOURCES 中配置了 repo 或 noSource。
 *
 * 用法：cd mcp && npm run build && node scripts/check-index-health.mjs
 * 环境变量：
 *   INDEX_LAG_HOURS   索引落后文档提交多少小时判红（默认 6）
 *   INDEX_MIN_RATIO   记录数相对基线的下限比例（默认 0.8，仅 Docusaurus）
 *   INDEX_AGE_DAYS    索引绝对年龄上限，超过只记警告（默认 45）
 *   GITHUB_TOKEN      查仓库最近文档提交用；本地没有则 warn，CI 没有则 fail
 *   HEALTH_GITHUB_TOKEN  可选，能读取私有文档仓库的 PAT；未配置时私有仓库只 warn
 *   HEALTH_REPORT_FILE / HEALTH_FAILS_FILE  报告与失败清单的输出路径（CI 用）
 * 有 fail 时退出码为 1，供 CI 告警；脚本异常时写清「失败清单未产出」并以 1 退出。
 */
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const prebuiltDir = path.resolve(here, "../prebuilt");
const lagHours = Number(process.env.INDEX_LAG_HOURS ?? 6);
const minRatio = Number(process.env.INDEX_MIN_RATIO ?? 0.8);
const ageDays = Number(process.env.INDEX_AGE_DAYS ?? 45);
const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || "";

// dist/ 与 lib 在 main 里动态导入：即使忘记 npm run build，也能由 reportFatal
// 把「失败清单未产出」写进报告与 step summary，而不是只留下一个模块加载堆栈。
let runtime;

function baselineCount(id) {
  try {
    const raw = zlib.gunzipSync(fs.readFileSync(path.join(prebuiltDir, `${id}.json.gz`)));
    const snapshot = JSON.parse(raw.toString("utf8"));
    return snapshot.docCount ?? snapshot.docs?.length ?? 0;
  } catch {
    return 0;
  }
}

/** 包内快照的构建时间与公告的保鲜期；缺失或损坏时返回空对象，不阻断检查。 */
function snapshotAge(id) {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(prebuiltDir, "manifest.json"), "utf8"));
    const snapshot = JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(prebuiltDir, `${id}.json.gz`))).toString("utf8"));
    const builtAt = Date.parse(snapshot.builtAt ?? "");
    const maxAgeDays = Number(manifest.maxAgeDays);
    if (!Number.isFinite(builtAt) || !Number.isFinite(maxAgeDays)) return {};
    return { snapshotBuiltAt: builtAt, snapshotMaxAgeDays: maxAgeDays };
  } catch {
    return {};
  }
}

/** 收集单本手册的原始观测；所有失败都转成观测字段，交由 evaluateManual 判定。 */
async function collect(manual) {
  const { SOURCES, origin, loadIndexFromOrigin, fetchText, fetchDocCommit, fetchLastModified, indexUrl } = runtime;
  const source = SOURCES[manual.id];
  const obs = {
    id: manual.id,
    title: manual.title,
    indexKind: manual.indexKind,
    base: baselineCount(manual.id),
    live: null,
    loadError: null,
    indexAt: null,
    indexError: null,
    docState: "skipped-no-source",
    docError: null,
    commit: null,
    source,
    ...(manual.expandBodies ? snapshotAge(manual.id) : {}),
  };

  try {
    const docs = await loadIndexFromOrigin(manual, fetchText);
    obs.live = docs.length;
  } catch (error) {
    obs.loadError = error?.message ?? String(error);
  }

  try {
    obs.indexAt = await fetchLastModified(indexUrl(manual, source, origin()));
  } catch (error) {
    obs.indexError = error?.message ?? String(error);
  }

  try {
    const result = await fetchDocCommit(source, { token });
    obs.docState = result.state;
    if (result.state === "ok") obs.commit = result;
  } catch (error) {
    obs.docState = "error";
    obs.docError = error?.message ?? String(error);
  }

  return obs;
}

/** 脚本级异常（启动断言、写报告失败等）：明确写清失败清单未产出，避免空清单被误读。 */
function reportFatal(error) {
  const message = `索引健康检查脚本异常，失败清单未产出：${error?.message ?? String(error)}`;
  console.error(message);
  const report = `${message}\n`;
  try {
    if (process.env.GITHUB_STEP_SUMMARY) {
      fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, report);
    }
  } catch {
    /* 摘要写不进去不影响退出码 */
  }
  try {
    if (process.env.HEALTH_REPORT_FILE) {
      fs.writeFileSync(process.env.HEALTH_REPORT_FILE, report);
    }
  } catch {
    /* 报告写不进去也已在 stderr 输出 */
  }
  try {
    // 不写失败清单：让 workflow 明确显示「未产出」，不把脚本异常误当成某些手册失败。
    if (process.env.HEALTH_FAILS_FILE) {
      fs.rmSync(process.env.HEALTH_FAILS_FILE, { force: true });
    }
  } catch {
    /* ignore */
  }
  process.exitCode = 1;
}

async function main() {
  const [
    { MANUALS, origin },
    { loadIndexFromOrigin },
    { fetchText },
    { SOURCES, assertSourcesCovered, evaluateManual, fetchDocCommit, fetchLastModified, indexUrl, isCI },
  ] = await Promise.all([
    import("../dist/catalog.js"),
    import("../dist/service.js"),
    import("../dist/http.js"),
    import("./check-index-health-lib.mjs"),
  ]);
  runtime = { SOURCES, origin, loadIndexFromOrigin, fetchText, fetchDocCommit, fetchLastModified, indexUrl };
  const ci = isCI();

  const manuals = MANUALS.filter((manual) => manual.searchable);
  assertSourcesCovered(manuals, SOURCES);
  if (manuals.length === 0) throw new Error("没有可检查的 searchable 手册");

  const now = Date.now();
  const rows = [];
  for (const manual of manuals) {
    const obs = await collect(manual);
    rows.push(evaluateManual(obs, { lagHours, minRatio, ageDays, now, ci }));
  }

  rows.sort((a, b) => (a.id < b.id ? -1 : 1));

  let failures = 0;
  let warnings = 0;
  for (const row of rows) {
    if (row.status === "fail") failures += 1;
    if (row.status === "warn") warnings += 1;
  }

  const lines = [];
  lines.push("| 手册 | 仓库 | 记录数 | 索引时间 | 最近文档提交 | 状态 | 备注 |");
  lines.push("| --- | --- | ---: | --- | --- | --- | --- |");
  for (const row of rows) {
    const iso = (ts) => (ts == null ? "—" : new Date(ts).toISOString().slice(0, 16).replace("T", " "));
    lines.push(
      `| ${row.title}（${row.id}） | ${row.repo ?? "—"} | ${row.live ?? "—"} | ${iso(row.indexAt)} | ${
        row.docSha ? `${iso(row.docAt)} ${row.docSha}` : "—"
      } | ${row.status === "ok" ? "✅" : row.status === "warn" ? "⚠️" : "❌"} | ${row.notes.join("；")} |`,
    );
  }
  lines.push("");
  lines.push(`共 ${rows.length} 本手册：${failures} 失败，${warnings} 警告。`);

  const report = lines.join("\n");
  console.log(report);

  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${report}\n`);
  }
  if (process.env.HEALTH_REPORT_FILE) {
    fs.writeFileSync(process.env.HEALTH_REPORT_FILE, `${report}\n`);
  }
  // 失败手册清单（按 id 排序），供 workflow 判断「结论有没有变化」；0 失败时写空文件。
  if (process.env.HEALTH_FAILS_FILE) {
    const failed = rows.filter((row) => row.status === "fail").map((row) => row.id);
    fs.writeFileSync(process.env.HEALTH_FAILS_FILE, failed.join(","));
  }

  process.exitCode = failures > 0 ? 1 : 0;
}

main().catch(reportFatal);
