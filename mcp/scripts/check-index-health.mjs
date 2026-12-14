#!/usr/bin/env node
/**
 * 每日索引健康检查（metric H5 / A2）。
 *
 * 判定「索引是否跟上了文档」，而不是「站点是否刚部署过」：
 * 拿该手册对应仓库里最后一次改动文档内容的提交时间，与线上索引的
 * last-modified 比较，落后超过 INDEX_LAG_HOURS 才判失败。
 *
 * 其余失败条件：索引加载不出来、记录数为 0、记录数跌破包内快照基线。
 *
 * 用法：cd mcp && npm run build && node scripts/check-index-health.mjs
 * 环境变量：
 *   INDEX_LAG_HOURS   索引落后文档提交多少小时判红（默认 6）
 *   INDEX_MIN_RATIO   记录数相对基线的下限比例（默认 0.8）
 *   INDEX_AGE_DAYS    索引绝对年龄上限，超过只记警告（默认 45）
 *   GITHUB_TOKEN      查仓库最近文档提交用；没有则跳过该维度
 *   HEALTH_REPORT_FILE / HEALTH_FAILS_FILE  报告与失败清单的输出路径（CI 用）
 * 有 fail 时退出码为 1，供 CI 告警。
 */
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import { MANUALS, origin } from "../dist/catalog.js";
import { loadIndexFromOrigin } from "../dist/service.js";
import { fetchText } from "../dist/http.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const prebuiltDir = path.resolve(here, "../prebuilt");
const lagHours = Number(process.env.INDEX_LAG_HOURS ?? 6);
const minRatio = Number(process.env.INDEX_MIN_RATIO ?? 0.8);
const ageDays = Number(process.env.INDEX_AGE_DAYS ?? 45);
const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || "";

/**
 * 手册 → 文档来源仓库与内容目录（只看中文内容目录，构建配置改动不算文档更新）。
 * Rspress / Sphinx 站点的索引与站点一起构建，用站点部署时间代替索引时间。
 */
const SOURCES = {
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
  "oe-s": { repo: "oe_s_doc", path: "j6/docs", builtWithSite: true },
  "oe-llm-s100": { repo: "oe_llm_s100p_doc", path: "j6/docs", builtWithSite: true },
  // 只在打 tag 时发布，main 上的改动未发版属预期，只记警告。
  "oe-llm-s600": { repo: "oe_llm_s600_doc", path: "j6/docs", builtWithSite: true, releasedByTag: true },
  "oe-x5": { repo: "oe_x5_doc", path: "x5/cn", builtWithSite: true },
  "oe-x3": { repo: "oe_x3_doc", path: "xj3/cn", builtWithSite: true },
};

function baselineCount(id) {
  try {
    const raw = zlib.gunzipSync(fs.readFileSync(path.join(prebuiltDir, `${id}.json.gz`)));
    const snapshot = JSON.parse(raw.toString("utf8"));
    return snapshot.docCount ?? snapshot.docs?.length ?? 0;
  } catch {
    return 0;
  }
}

async function headTimestamp(url) {
  const res = await fetch(url, { method: "HEAD", signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const value = res.headers.get("last-modified");
  const ts = value ? Date.parse(value) : NaN;
  return Number.isFinite(ts) ? ts : null;
}

/** 线上索引的时间：Docusaurus 取索引文件本身；Rspress / Sphinx 取站点首页（索引随构建产出）。 */
async function indexTimestamp(manual, source) {
  if (source?.builtWithSite || !manual.indexPath) {
    return headTimestamp(`${origin()}${manual.basePath}/`);
  }
  return headTimestamp(`${origin()}${manual.indexPath}`);
}

/** 仓库里最后一次改动文档内容的提交时间（走 GitHub API，无 token 时跳过）。 */
async function lastDocCommit(source) {
  if (!source || !token) return { skipped: true };
  const url = `https://api.github.com/repos/D-Robotics/${source.repo}/commits?path=${encodeURIComponent(
    source.path,
  )}&per_page=1`;
  const res = await fetch(url, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "User-Agent": "rdk-docs-mcp-index-health",
    },
    signal: AbortSignal.timeout(30_000),
  });
  if (res.status === 409) return { empty: true }; // 空仓库
  if (!res.ok) throw new Error(`GitHub API ${res.status}`);
  const list = await res.json();
  if (!Array.isArray(list) || list.length === 0) return { empty: true };
  const commit = list[0].commit;
  const ts = Date.parse(commit.committer?.date ?? commit.author?.date ?? "");
  return {
    ts: Number.isFinite(ts) ? ts : null,
    sha: list[0].sha?.slice(0, 7),
    message: (commit.message ?? "").split("\n")[0],
  };
}

const fmtDays = (ms) => `${Math.round(ms / 86_400_000)} 天`;

const manuals = MANUALS.filter((manual) => manual.searchable);
const rows = [];
let failures = 0;
let warnings = 0;

for (const manual of manuals) {
  const source = SOURCES[manual.id];
  const row = {
    id: manual.id,
    title: manual.title,
    repo: source?.repo ?? null,
    live: null,
    base: baselineCount(manual.id),
    indexAt: null,
    docAt: null,
    docSha: null,
    status: "ok",
    notes: [],
  };

  try {
    const docs = await loadIndexFromOrigin(manual, fetchText);
    row.live = docs.length;
    if (docs.length === 0) {
      row.status = "fail";
      row.notes.push("0 条记录");
    } else if (manual.indexKind === "docusaurus" && row.base > 0 && docs.length < row.base * minRatio) {
      // Rspress 只索引最新编号版本，记录数随版本数量变化；Sphinx 的记录数由构建决定。
      // 这两类的包内快照基线不可比，只保留「0 记录」检查。
      row.status = "fail";
      row.notes.push(`记录数 ${docs.length} 低于基线 ${row.base} 的 ${Math.round(minRatio * 100)}%`);
    }
  } catch (error) {
    row.status = "fail";
    row.notes.push(`加载失败：${error.message}`);
  }

  try {
    row.indexAt = await indexTimestamp(manual, source);
    if (row.indexAt == null) row.notes.push("索引无 last-modified");
  } catch (error) {
    row.status = "fail";
    row.notes.push(`索引不可达：${error.message}`);
  }

  try {
    const commit = await lastDocCommit(source);
    if (commit.ts) {
      row.docAt = commit.ts;
      row.docSha = commit.sha;
      // 核心判定：文档改了，索引却还是旧的。
      if (row.indexAt != null && row.indexAt + lagHours * 3_600_000 < commit.ts) {
        row.status = source.releasedByTag ? "warn" : "fail";
        if (source.releasedByTag) row.notes.push("按 tag 发布，main 有未发版改动");
        row.notes.push(
          `文档提交 ${commit.sha} 比索引新 ${fmtDays(commit.ts - row.indexAt)}，索引未跟上`,
        );
      }
    }
  } catch (error) {
    if (row.status === "ok") row.status = "warn";
    row.notes.push(`文档提交查询失败：${error.message}`);
  }

  // 兜底：文档没变也确实很久没动索引，只记警告，不当故障。
  if (row.indexAt != null && row.status === "ok") {
    const age = Date.now() - row.indexAt;
    if (age > ageDays * 86_400_000) {
      row.status = "warn";
      row.notes.push(`索引 ${Math.round(age / 86_400_000)} 天未更新`);
    }
  }

  if (row.status === "fail") failures += 1;
  if (row.status === "warn") warnings += 1;
  rows.push(row);
}

rows.sort((a, b) => (a.id < b.id ? -1 : 1));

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
// 失败手册清单（按 id 排序），供 workflow 判断「结论有没有变化」。
if (process.env.HEALTH_FAILS_FILE) {
  const failed = rows.filter((row) => row.status === "fail").map((row) => row.id);
  fs.writeFileSync(process.env.HEALTH_FAILS_FILE, failed.join(","));
}

process.exit(failures > 0 ? 1 : 0);
