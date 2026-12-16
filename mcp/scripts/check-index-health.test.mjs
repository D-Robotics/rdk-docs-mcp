import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  SOURCES,
  assertSourcesCovered,
  evaluateManual,
  fetchDocCommit,
  fetchLastModified,
  fmtDuration,
  indexUrl,
  isCI,
} from "./check-index-health-lib.mjs";

const HOUR = 3_600_000;
const DAY = 86_400_000;
const NOW = Date.parse("2026-12-14T00:00:00Z");

const okSource = { repo: "rdk_x_doc", path: "docs" };
const releasedSource = {
  repo: "oe_llm_s600_doc",
  path: "j6/docs",
  builtWithSite: true,
  releasedByTag: true,
};

/** 一份默认健康的观测：索引 2 小时前更新，文档提交在 3 小时前（没有滞后）。 */
function baseObs(overrides = {}) {
  return {
    id: "rdk-x",
    title: "RDK X 系列用户手册",
    indexKind: "docusaurus",
    base: 100,
    live: 100,
    loadError: null,
    indexAt: NOW - 2 * HOUR,
    indexError: null,
    docState: "ok",
    docError: null,
    commit: { state: "ok", ts: NOW - 3 * HOUR, sha: "abc1234" },
    source: okSource,
    ...overrides,
  };
}

/** 文档相对索引滞后 11 小时（超过默认 6 小时阈值）。 */
function laggingObs(overrides = {}) {
  return baseObs({
    indexAt: NOW - 12 * HOUR,
    commit: { state: "ok", ts: NOW - 1 * HOUR, sha: "def5678" },
    ...overrides,
  });
}

function evaluate(obs, options = {}) {
  return evaluateManual(obs, { lagHours: 6, minRatio: 0.8, ageDays: 45, now: NOW, ci: false, ...options });
}

// ---------------------------------------------------------------------------
// 基础状态
// ---------------------------------------------------------------------------

test("快照优先的手册不用线上索引绝对年龄报警，只看快照年龄", () => {
  const freshSnapshot = evaluate(baseObs({
    indexAt: NOW - 60 * DAY,
    commit: { state: "ok", ts: NOW - 61 * DAY, sha: "abc1234" },
    snapshotBuiltAt: NOW - 2 * DAY,
    snapshotMaxAgeDays: 14,
  }));
  assert.equal(freshSnapshot.status, "ok");
  assert.deepEqual(freshSnapshot.notes, []);
});

test("包内快照超龄只记 warn，已有 fail 保持 fail", () => {
  const warned = evaluate(baseObs({ snapshotBuiltAt: NOW - 20 * DAY, snapshotMaxAgeDays: 14 }));
  assert.equal(warned.status, "warn");
  assert.match(warned.notes.join("；"), /包内快照构建于 .* maxAgeDays 14/);

  const fresh = evaluate(baseObs({ snapshotBuiltAt: NOW - 2 * DAY, snapshotMaxAgeDays: 14 }));
  assert.equal(fresh.status, "ok");
  assert.equal(fresh.notes.length, 0);

  const failed = evaluate(baseObs({ live: 0, snapshotBuiltAt: NOW - 20 * DAY, snapshotMaxAgeDays: 14 }));
  assert.equal(failed.status, "fail");
  assert.match(failed.notes.join("；"), /包内快照/);
});

test("健康行：索引跟上文档提交时为 ok，无备注", () => {
  const row = evaluate(baseObs());
  assert.equal(row.status, "ok");
  assert.deepEqual(row.notes, []);
  assert.equal(row.live, 100);
  assert.equal(row.indexAt, NOW - 2 * HOUR);
  assert.equal(row.docSha, "abc1234");
});

test("记录数为 0：fail", () => {
  const row = evaluate(baseObs({ live: 0 }));
  assert.equal(row.status, "fail");
  assert.ok(row.notes.includes("0 条记录"));
});

test("加载失败：fail，且不因 releasedByTag 降级", () => {
  const row = evaluate(baseObs({ loadError: "boom", live: null }));
  assert.equal(row.status, "fail");
  assert.ok(row.notes.some((note) => note.startsWith("加载失败：boom")));
});

test("索引不可达：fail，不产生 last-modified 备注", () => {
  const row = evaluate(baseObs({ indexAt: null, indexError: "HTTP 503" }));
  assert.equal(row.status, "fail");
  assert.ok(row.notes.includes("索引不可达：HTTP 503"));
  assert.equal(row.notes.some((note) => note.includes("last-modified")), false);
});

// ---------------------------------------------------------------------------
// releasedByTag 状态矩阵（回归：不能把已 fail 的行覆盖成 warn）
// ---------------------------------------------------------------------------

test("releasedByTag 矩阵：只有原本 ok 的行滞后才降级为 warn", () => {
  const cases = [
    {
      name: "ok + 滞后 + releasedByTag → warn",
      obs: laggingObs({ source: releasedSource }),
      status: "warn",
      tagNote: true,
    },
    {
      name: "ok + 滞后 + 非 releasedByTag → fail",
      obs: laggingObs(),
      status: "fail",
      tagNote: false,
    },
    {
      name: "ok + 未滞后 + releasedByTag → ok",
      obs: baseObs({ source: releasedSource }),
      status: "ok",
      tagNote: false,
    },
    {
      // 回归：旧实现 `row.status = source.releasedByTag ? "warn" : "fail"` 会把这里的 fail 覆盖成 warn。
      name: "加载失败 + 记录数 0 + 滞后 + releasedByTag → fail",
      obs: laggingObs({ source: releasedSource, live: 0 }),
      status: "fail",
      tagNote: true,
    },
    {
      name: "加载失败 + 基线跌破 + 滞后 + releasedByTag → fail",
      obs: laggingObs({ source: releasedSource, live: 10 }),
      status: "fail",
      tagNote: true,
    },
    {
      name: "加载异常 + 滞后 + releasedByTag → fail",
      obs: laggingObs({ source: releasedSource, loadError: "network down", live: null }),
      status: "fail",
      tagNote: true,
    },
    {
      name: "加载失败 + 未滞后 + releasedByTag → fail",
      obs: baseObs({ source: releasedSource, live: 0 }),
      status: "fail",
      tagNote: false,
    },
  ];

  for (const testCase of cases) {
    const row = evaluate(testCase.obs);
    assert.equal(row.status, testCase.status, testCase.name);
    assert.equal(
      row.notes.some((note) => note.includes("按 tag 发布，main 有未发版改动")),
      testCase.tagNote,
      `${testCase.name} 的 tag 备注`,
    );
    if (testCase.obs.commit.ts > testCase.obs.indexAt + 6 * HOUR) {
      assert.ok(
        row.notes.some((note) => note.includes("索引未跟上")),
        `${testCase.name} 必须记录滞后备注`,
      );
    }
  }
});

test("releasedByTag 回归：滞后备注使用小时（<48h）而不是「0 天」", () => {
  const row = evaluate(laggingObs({ source: releasedSource }));
  assert.equal(row.status, "warn");
  assert.ok(row.notes.some((note) => note.includes("比索引新 11 小时")), row.notes.join("；"));
  assert.equal(row.notes.some((note) => note.includes("0 天")), false);
});

test("releasedByTag 只用于真实未发版改动：未滞后不产生 tag 备注", () => {
  const row = evaluate(baseObs({ source: releasedSource }));
  assert.equal(row.status, "ok");
  assert.equal(row.notes.some((note) => note.includes("按 tag 发布")), false);
});

// ---------------------------------------------------------------------------
// 基线只对 Docusaurus 生效
// ---------------------------------------------------------------------------

test("基线检查只对 Docusaurus：Rspress / Sphinx 记录数低于基线不判 fail", () => {
  for (const indexKind of ["rspress", "sphinx"]) {
    const row = evaluate(baseObs({ indexKind, live: 10, base: 100 }));
    assert.equal(row.status, "ok", indexKind);
    assert.equal(row.notes.length, 0, indexKind);
  }
});

test("Docusaurus 记录数跌破基线比例：fail", () => {
  const row = evaluate(baseObs({ live: 70, base: 100 }));
  assert.equal(row.status, "fail");
  assert.ok(row.notes.some((note) => note.includes("低于基线 100 的 80%")));
});

test("非 Docusaurus 记录数为 0 仍判 fail", () => {
  const row = evaluate(baseObs({ indexKind: "sphinx", live: 0, base: 100 }));
  assert.equal(row.status, "fail");
  assert.ok(row.notes.includes("0 条记录"));
});

// ---------------------------------------------------------------------------
// 静默降级修复：无 Last-Modified / 无 token / API 失败 / 空提交
// ---------------------------------------------------------------------------

test("无 Last-Modified：本地 warn，CI fail，均写明备注", () => {
  const obs = baseObs({ indexAt: null });
  const local = evaluate(obs, { ci: false });
  assert.equal(local.status, "warn");
  assert.ok(local.notes.includes("索引无 last-modified，无法判定索引时间"));

  const ci = evaluate(obs, { ci: true });
  assert.equal(ci.status, "fail");
  assert.ok(ci.notes.includes("索引无 last-modified，无法判定索引时间"));
});

test("无 token：本地 warn，CI fail，备注写明 GITHUB_TOKEN", () => {
  const obs = baseObs({ docState: "skipped-no-token", commit: null });
  const local = evaluate(obs, { ci: false });
  assert.equal(local.status, "warn");
  assert.ok(local.notes.includes("未配置 GITHUB_TOKEN，跳过文档提交比对"));

  const ci = evaluate(obs, { ci: true });
  assert.equal(ci.status, "fail");
  assert.ok(ci.notes.includes("未配置 GITHUB_TOKEN，跳过文档提交比对"));
});

test("GitHub API 失败：本地 warn，CI fail，保留错误信息", () => {
  const obs = baseObs({ docState: "error", docError: "GitHub API 403", commit: null });
  const local = evaluate(obs, { ci: false });
  assert.equal(local.status, "warn");
  assert.ok(local.notes.includes("文档提交查询失败：GitHub API 403"));

  const ci = evaluate(obs, { ci: true });
  assert.equal(ci.status, "fail");
  assert.ok(ci.notes.includes("文档提交查询失败：GitHub API 403"));
});

test("仓库在文档目录下没有提交：本地 warn，CI fail，不静默当作没变化", () => {
  const obs = baseObs({ docState: "empty", commit: null });
  const local = evaluate(obs, { ci: false });
  assert.equal(local.status, "warn");
  assert.ok(local.notes.some((note) => note.includes("没有文档提交，无法比对")));

  const ci = evaluate(obs, { ci: true });
  assert.equal(ci.status, "fail");
  assert.ok(ci.notes.some((note) => note.includes("没有文档提交，无法比对")));
});

test("降级只升不降：已有 fail 遇到无 token/API 失败/无 Last-Modified 仍是 fail", () => {
  const cases = [
    baseObs({ loadError: "boom", docState: "skipped-no-token", commit: null }),
    baseObs({ loadError: "boom", docState: "error", docError: "GitHub API 500", commit: null }),
    baseObs({ loadError: "boom", indexAt: null }),
    baseObs({ live: 0, indexAt: null }),
  ];
  for (const obs of cases) {
    const row = evaluate(obs, { ci: false });
    assert.equal(row.status, "fail", row.notes.join("；"));
  }
});

test("所有降级备注都保留在 notes 中，不会被后续判定丢弃", () => {
  const row = evaluate(
    baseObs({ indexAt: null, docState: "error", docError: "boom", commit: null }),
    { ci: false },
  );
  assert.equal(row.status, "warn");
  assert.ok(row.notes.includes("索引无 last-modified，无法判定索引时间"));
  assert.ok(row.notes.includes("文档提交查询失败：boom"));
});

// ---------------------------------------------------------------------------
// noSource（未来未确认来源仓库的手册）
// ---------------------------------------------------------------------------

test("noSource 手册：本地与 CI 都 warn 并备注，不静默标 ✅", () => {
  const source = { noSource: true, note: "未配置来源仓库，仅检查索引" };
  const obs = baseObs({ id: "unknown-manual", source, docState: "skipped-no-source", commit: null });
  for (const ci of [false, true]) {
    const row = evaluate(obs, { ci });
    assert.equal(row.status, "warn", `ci=${ci}`);
    assert.equal(row.repo, null);
    assert.ok(row.notes.includes("未配置来源仓库，仅检查索引"));
  }
});

test("x5-sdk 使用 D-Robotics/sdk_doc 的 html/ 作为来源，不再是无来源警告", () => {
  const source = SOURCES["x5-sdk"];
  assert.ok(source, "x5-sdk must be configured in SOURCES");
  assert.equal(source.repo, "sdk_doc");
  assert.equal(source.path, "html");
  assert.equal(Boolean(source.noSource), false);
  const row = evaluate(baseObs({ id: "x5-sdk", source }));
  assert.equal(row.status, "ok");
  assert.equal(row.repo, "sdk_doc");
  assert.equal(row.notes.length, 0);
});

test("noSource + 其他 fail：noSource 不会把 fail 降级成 warn", () => {
  const source = { noSource: true, note: "未配置来源仓库，仅检查索引" };
  const row = evaluate(
    baseObs({ id: "unknown-manual", source, docState: "skipped-no-source", commit: null, live: 0 }),
  );
  assert.equal(row.status, "fail");
  assert.ok(row.notes.includes("0 条记录"));
  assert.ok(row.notes.includes("未配置来源仓库，仅检查索引"));
});

// ---------------------------------------------------------------------------
// 索引绝对年龄（只记 warn，CI 也不升级为 fail）
// ---------------------------------------------------------------------------

test("索引超过绝对年龄上限：只记 warn（CI 同样是 warn 而非 fail）", () => {
  const obs = baseObs({ indexAt: NOW - 50 * DAY, commit: { state: "ok", ts: NOW - 60 * DAY, sha: "abc1234" } });
  for (const ci of [false, true]) {
    const row = evaluate(obs, { ci });
    assert.equal(row.status, "warn", `ci=${ci}`);
    assert.ok(row.notes.includes("索引 50 天未更新"), row.notes.join("；"));
  }
});

test("索引年龄未超限：不影响 ok", () => {
  const row = evaluate(baseObs({ indexAt: NOW - 44 * DAY, commit: { state: "ok", ts: NOW - 60 * DAY, sha: "abc1234" } }));
  assert.equal(row.status, "ok");
});

// ---------------------------------------------------------------------------
// 时间格式
// ---------------------------------------------------------------------------

test("fmtDuration：48 小时内输出小时，避免 0 天", () => {
  assert.equal(fmtDuration(30 * 60_000), "不到 1 小时");
  assert.equal(fmtDuration(6 * HOUR), "6 小时");
  assert.equal(fmtDuration(30 * HOUR), "30 小时");
  assert.equal(fmtDuration(47 * HOUR), "47 小时");
  assert.equal(fmtDuration(48 * HOUR), "2 天");
  assert.equal(fmtDuration(10 * DAY), "10 天");
});

// ---------------------------------------------------------------------------
// 启动断言与 SOURCES 覆盖
// ---------------------------------------------------------------------------

test("SOURCES 覆盖 catalog.ts 里所有手册；每项要么 repo 要么 noSource", () => {
  const catalog = readFileSync(new URL("../src/catalog.ts", import.meta.url), "utf8");
  const ids = [...catalog.matchAll(/^\s{4}id: "([^"]+)",$/gm)].map((match) => match[1]);
  assert.ok(ids.length >= 19, `catalog.ts 至少应有 19 本手册，实际 ${ids.length}`);
  assert.doesNotThrow(() => assertSourcesCovered(ids.map((id) => ({ id, searchable: true })), SOURCES));
  for (const id of ids) {
    const source = SOURCES[id];
    assert.ok(source.repo || source.noSource, `${id} 需要 repo 或 noSource`);
    assert.equal(Boolean(source.repo && source.noSource), false, `${id} 不能同时配置 repo 与 noSource`);
  }
});

test("启动断言忽略非 searchable 手册，拒绝缺失或配置不完整的 searchable 手册", () => {
  assert.doesNotThrow(() =>
    assertSourcesCovered([{ id: "not-searchable", searchable: false }], SOURCES),
  );
  assert.throws(
    () => assertSourcesCovered([{ id: "brand-new", searchable: true }], SOURCES),
    /缺少 SOURCES 配置.*brand-new/,
  );
  assert.throws(
    () => assertSourcesCovered([{ id: "rdk-x", searchable: true }], { "rdk-x": {} }),
    /需要配置 repo 或 noSource/,
  );
  assert.throws(
    () =>
      assertSourcesCovered([{ id: "rdk-x", searchable: true }], {
        "rdk-x": { repo: "rdk_x_doc", noSource: true },
      }),
    /不能同时配置 repo 与 noSource/,
  );
});

// ---------------------------------------------------------------------------
// 纯网络解析函数（注入 mock fetch，不访问真实网络）
// ---------------------------------------------------------------------------

test("fetchDocCommit：noSource / 无 token 不发请求，返回 skipped", async () => {
  let called = false;
  const fetchImpl = async () => {
    called = true;
    throw new Error("should not be called");
  };
  assert.deepEqual(await fetchDocCommit({ repo: "rdk_x_doc", path: "docs" }, { token: "", fetchImpl }), {
    state: "skipped-no-token",
  });
  assert.deepEqual(
    await fetchDocCommit({ noSource: true, note: "x" }, { token: "t", fetchImpl }),
    { state: "skipped-no-source" },
  );
  assert.equal(called, false);
});

test("fetchDocCommit：409 与空列表都返回 empty", async () => {
  const notFound = async () => ({ ok: false, status: 409, json: async () => ({}) });
  assert.deepEqual(
    await fetchDocCommit(okSource, { token: "t", fetchImpl: notFound }),
    { state: "empty" },
  );
  const emptyList = async () => ({ ok: true, status: 200, json: async () => [] });
  assert.deepEqual(
    await fetchDocCommit(okSource, { token: "t", fetchImpl: emptyList }),
    { state: "empty" },
  );
});

test("fetchDocCommit：私有仓库无权限的 404 返回 private-unavailable，公开仓库仍抛错", async () => {
  const notFound = async () => ({ ok: false, status: 404, json: async () => ({}) });
  assert.deepEqual(
    await fetchDocCommit({ repo: "oe_s_doc", path: "j6/docs", private: true }, { token: "t", fetchImpl: notFound }),
    { state: "private-unavailable" },
  );
  await assert.rejects(
    () => fetchDocCommit(okSource, { token: "t", fetchImpl: notFound }),
    /GitHub API 404/,
  );
});

test("私有仓库无权限只 warn（CI 也不变红），已有 fail 保持 fail", () => {
  const source = { repo: "oe_s_doc", path: "j6/docs", private: true };
  for (const ci of [false, true]) {
    const row = evaluate(baseObs({ id: "oe-s", source, docState: "private-unavailable", commit: null }), { ci });
    assert.equal(row.status, "warn", `ci=${ci}`);
    assert.match(row.notes.join("；"), /私有仓库 oe_s_doc.*HEALTH_GITHUB_TOKEN/);
  }
  const failed = evaluate(
    baseObs({ id: "oe-s", source, docState: "private-unavailable", commit: null, live: 0 }),
  );
  assert.equal(failed.status, "fail");
});

test("fetchDocCommit：成功时解析 SHA/时间并带 token 请求文档路径", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return {
      ok: true,
      status: 200,
      json: async () => [
        {
          sha: "abcdef1234567890",
          commit: {
            message: "docs: update x5 guide\n\nbody",
            committer: { date: "2026-12-13T12:34:56Z" },
          },
        },
      ],
    };
  };
  const result = await fetchDocCommit(okSource, { token: "secret-token", fetchImpl });
  assert.deepEqual(result, {
    state: "ok",
    ts: Date.parse("2026-12-13T12:34:56Z"),
    sha: "abcdef1",
    message: "docs: update x5 guide",
  });
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /api\.github\.com\/repos\/D-Robotics\/rdk_x_doc\/commits\?path=docs&per_page=1/);
  assert.equal(calls[0].init.method, undefined);
  assert.equal(calls[0].init.headers.Authorization, "Bearer secret-token");
  assert.equal(calls[0].init.headers.Accept, "application/vnd.github+json");
});

test("fetchDocCommit：HTTP 失败、时间不可解析、网络异常都抛错（由调用方记为 error）", async () => {
  const http500 = async () => ({ ok: false, status: 500, json: async () => ({}) });
  await assert.rejects(() => fetchDocCommit(okSource, { token: "t", fetchImpl: http500 }), /GitHub API 500/);

  const badDate = async () => ({
    ok: true,
    status: 200,
    json: async () => [{ sha: "abc1234", commit: { message: "m", committer: { date: "not-a-date" } } }],
  });
  await assert.rejects(() => fetchDocCommit(okSource, { token: "t", fetchImpl: badDate }), /时间无法解析/);

  const network = async () => {
    throw new Error("ECONNRESET");
  };
  await assert.rejects(() => fetchDocCommit(okSource, { token: "t", fetchImpl: network }), /ECONNRESET/);
});

test("fetchLastModified：无/不可解析的 Last-Modified 返回 null；HTTP 失败抛错", async () => {
  const withHeader = async () => ({
    ok: true,
    status: 200,
    headers: { get: (name) => (name.toLowerCase() === "last-modified" ? "Sun, 13 Dec 2026 00:00:00 GMT" : null) },
  });
  assert.equal(
    await fetchLastModified("https://example.test/index.json", { fetchImpl: withHeader }),
    Date.parse("Sun, 13 Dec 2026 00:00:00 GMT"),
  );

  const withoutHeader = async () => ({
    ok: true,
    status: 200,
    headers: { get: () => null },
  });
  assert.equal(
    await fetchLastModified("https://example.test/index.json", { fetchImpl: withoutHeader }),
    null,
  );

  const badHeader = async () => ({
    ok: true,
    status: 200,
    headers: { get: () => "garbage" },
  });
  assert.equal(
    await fetchLastModified("https://example.test/index.json", { fetchImpl: badHeader }),
    null,
  );

  const http404 = async () => ({ ok: false, status: 404, headers: { get: () => null } });
  await assert.rejects(
    () => fetchLastModified("https://example.test/index.json", { fetchImpl: http404 }),
    /HTTP 404/,
  );
});

test("indexUrl：Docusaurus 取索引文件，Rspress/Sphinx 取站点首页", () => {
  const origin = "https://developer.d-robotics.cc";
  assert.equal(
    indexUrl({ basePath: "/rdk_x_doc", indexPath: "/rdk_x_doc/search-index.json" }, okSource, origin),
    `${origin}/rdk_x_doc/search-index.json`,
  );
  assert.equal(
    indexUrl({ basePath: "/oe_s_doc" }, { repo: "oe_s_doc", path: "j6/docs", builtWithSite: true }, origin),
    `${origin}/oe_s_doc/`,
  );
  assert.equal(
    indexUrl(
      { basePath: "/oe_x5_doc/cn", indexPath: "/oe_x5_doc/cn/searchindex.js" },
      { repo: "oe_x5_doc", path: "x5/cn", builtWithSite: true },
      origin,
    ),
    `${origin}/oe_x5_doc/cn/`,
  );
  assert.equal(indexUrl({ basePath: "/no-index" }, okSource, origin), `${origin}/no-index/`);
});

test("isCI：CI=true/1 视为 CI，未设置或 false/0 视为本地", () => {
  assert.equal(isCI({ CI: "true" }), true);
  assert.equal(isCI({ CI: "1" }), true);
  assert.equal(isCI({}), false);
  assert.equal(isCI({ CI: "" }), false);
  assert.equal(isCI({ CI: "false" }), false);
  assert.equal(isCI({ CI: "0" }), false);
});
