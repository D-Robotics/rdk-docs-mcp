import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { expect, it, vi } from "vitest";
import { createModelSearch } from "./model-zoo.js";
import { createServer } from "./server.js";

const row = (id: string, releasePlatform: string, releaseStatus: string, validation?: object) => ({
  id, catalogId: "ultralytics_yolo/yolo11/detect", name: "YOLO11", variantName: id,
  releasePlatform, releaseStatus, taskId: "object-detection", validation,
  assets: [{ format: releasePlatform === "X5" ? "bin" : "HBM", filename: `${id}.model`, url: `https://example.com/${id}` }],
});
const fixture = {
  schemaVersion: 1, catalog: { status: "published" },
  models: [row("yolo11n-x5", "X5", "released"), row("yolo11n-s100", "S100", "released"),
    row("yolo11s-x5", "X5", "converted", { board_smoke: "not-run" }), row("yolo11s-s600", "S600", "official")],
};

async function call(args: Record<string, unknown>, body = `window.MODEL_DATA = ${JSON.stringify(fixture)};`) {
  const server = createServer({ modelZooRead: async () => body });
  const client = new Client({ name: "model-zoo-test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(a), server.connect(b)]);
  try {
    return await client.callTool({ name: "search_models", arguments: args });
  } finally { await client.close(); }
}

it("finds a downloadable, board-verified artifact for the exact requested board", async () => {
  const result = await call({ query: "YOLO11", board: "x5", verified_only: true });
  expect(result.isError).toBeFalsy();
  const data = JSON.parse((result.content as {text: string}[])[0].text);
  expect(data.total).toBe(1);
  expect(data.matches[0]).toMatchObject({ id: "yolo11n-x5", board: "x5", board_verified: true,
    assets: [{ format: "BIN", url: "https://example.com/yolo11n-x5" }] });
});

it("browses task aliases with paging, preserving the unverified status of converted and official entries", async () => {
  const first = await call({ board: "x5", task: "目标检测", limit: 1 });
  expect(JSON.parse((first.content as {text: string}[])[0].text)).toMatchObject({ total: 2, next_offset: 1 });
  const next = await call({ board: "x5", task: "目标检测", limit: 1, offset: 1 });
  expect(JSON.parse((next.content as {text: string}[])[0].text)).toMatchObject({ next_offset: null,
    matches: [{ release_status: "converted", board_verified: false, verification: "not-run" }] });
  const official = await call({ board: "s600", verified_only: true });
  expect(JSON.parse((official.content as {text: string}[])[0].text).total).toBe(0);
});

it("rejects script expressions instead of reporting an empty catalog", async () => {
  const result = await call({}, 'window.MODEL_DATA = {}; throw new Error("unexpected script");');
  expect(result.isError).toBe(true);
});

it("preserves accuracy failures independently of successful board smoke tests", async () => {
  const url = "https://example.com/evaluation/data.json";
  const catalog = { ...fixture, models: [row("pico-x5", "X5", "converted", {
    board_smoke: "passed", accuracy: "failed", evidence: { accuracy: { url, job_id: "pico--x5" } },
  })] };
  const result = await call({ board: "x5", verified_only: true }, `window.MODEL_DATA = ${JSON.stringify(catalog)};`);
  expect(JSON.parse((result.content as {text: string}[])[0].text).matches[0]).toMatchObject({
    board_verified: true, accuracy_status: "failed", accuracy_evidence: { url, job_id: "pico--x5" },
    deployment_status: "blocked", blockers: ["accuracy_failed"],
  });
  expect(JSON.parse((result.content as {text: string}[])[0].text).deployment).not.toHaveProperty("model_id");
});

function searchFixture(models = fixture.models) {
  return createModelSearch(async () => `window.MODEL_DATA = ${JSON.stringify({ ...fixture, models })};`);
}

it("infers the exact variant, never substitutes another board, and catches conflicts before loading", async () => {
  const search = searchFixture([...fixture.models, row("s100p-yolo", "S100P", "released")]);
  expect((await search({ query: "RDK S100P YOLO11" })).matches).toMatchObject([{ board: "s100p" }]);
  expect((await search({ query: "S100 YOLO11" })).matches).toMatchObject([{ board: "s100" }]);
  expect(await search({ query: "YOLO11", board: "x3" })).toMatchObject({
    total: 0, deployment: { route: "convert_or_refine", next: { tool: "search_docs", arguments: { query: expect.stringContaining("X3") } } },
  });
  const reader = vi.fn();
  await expect(createModelSearch(reader)({ query: "S100 YOLO11", board: "s100p" })).rejects.toThrow(/board/i);
  await expect(createModelSearch(reader)({ query: "S100 S100P YOLO11" })).rejects.toThrow(/board/i);
  expect(reader).not.toHaveBeenCalled();
});

it("prefers board smoke and accuracy evidence, distinguishes published-only records and reports deployment checks", async () => {
  const search = searchFixture([
    row("a", "X5", "released"),
    row("b", "X5", "converted", { board_smoke: "passed", accuracy: "passed" }),
    row("c", "X5", "released", { board_smoke: "failed", accuracy: "passed" }),
    row("d", "X5", "released", { board_smoke: "passed", accuracy: "FAILED" }),
  ]);
  const result = await search({ query: "YOLO11", board: "x5", runtime: "SDK 1.2", memory_mb: 4096, target_fps: 30 });
  expect(result.matches).toMatchObject([
    { id: "b", deployment_status: "candidate", verification: "board_smoke_passed" },
    { id: "a", deployment_status: "needs_validation", verification: "published_board_verified" },
    { id: "c", deployment_status: "blocked", blockers: ["board_smoke_failed"] },
    { id: "d", deployment_status: "blocked", blockers: ["accuracy_failed"] },
  ]);
  expect(result.deployment).toMatchObject({ route: "validate_candidate", model_id: "b", next: { tool: "search_docs" } });
  const checks = result.deployment.checks.join(" ");
  for (const term of ["4096", "30", "SDK 1.2", "SHA-256"]) expect(checks).toContain(term);
  expect((await search({ query: "YOLO11" })).deployment).toMatchObject({ route: "confirm_board" });
  expect((await search({ board: "x5" })).deployment).toMatchObject({ route: "choose_task" });
  expect((await searchFixture()({ query: "YOLO11", board: "x5" })).deployment.route).toBe("verify_on_board");
});

it("enforces artifact filters and refuses mismatched evidence, without interpreting file size as RAM", async () => {
  const base = row("x", "X5", "released", {
    board_smoke: "passed", accuracy: "passed",
    evidence: { board_smoke: { url: "https://example.com/check", artifact_sha256: "f".repeat(64) } },
  });
  const sized = { ...base, assets: [{ ...base.assets[0], sizeBytes: 400, sha256: "e".repeat(64) }] };
  const search = searchFixture([sized, row("unknown-size", "X5", "released")]);
  const result = await search({ task: "目标检测", board: "x5", format: "BIN", max_asset_bytes: 400 });
  expect(result.matches).toMatchObject([{ id: "x", deployment_status: "blocked", blockers: ["artifact_mismatch"] }]);
  expect(result.deployment).not.toHaveProperty("model_id");
  expect(await search({ task: "目标检测", board: "x5", max_asset_bytes: 399 })).toMatchObject({
    total: 0, deployment: { route: "adjust_filters" },
  });
  expect((await search({ task: "目标检测", board: "x5", format: "hbm" })).total).toBe(0);
  expect((await search({ query: "YOLO11", board: "x5", offset: 99 })).deployment.route).toBe("page_empty");
});

it("accepts deployment inputs over MCP and rejects invalid targets", async () => {
  const result = await call({ board: "x5", query: "YOLO11", format: "bin", memory_mb: 2048, target_fps: 15, runtime: "v2" });
  expect(result.isError).toBeFalsy();
  expect(JSON.parse((result.content as { text: string }[])[0].text).deployment).toMatchObject({ route: "verify_on_board" });
  expect((await call({ board: "ultra", task: "目标检测" })).isError).toBeFalsy();
  expect((await call({ memory_mb: -1 })).isError).toBe(true);
  expect((await call({ target_fps: 0 })).isError).toBe(true);
});

it("does not select a different model referenced in prose or infer the task from a mixed family", async () => {
  const exact = row("exact-x5", "X5", "released");
  const other = { ...row("other-x5", "X5", "converted", { board_smoke: "passed", accuracy: "passed" }),
    name: "YOLO12", catalogId: "yolo12", description: "successor to YOLO11" };
  const search = searchFixture([exact, other]);
  expect((await search({ board: "x5", query: "YOLO11" })).deployment.model_id).toBe("exact-x5");
  const mixed = searchFixture([exact, { ...exact, id: "segment-x5", taskId: "instance-segmentation" }]);
  expect((await mixed({ board: "x5", query: "YOLO11", limit: 1 })).deployment.route).toBe("choose_task");
  expect((await mixed({ board: "x5", query: "YOLO11", task: "实例分割" })).deployment.model_id).toBe("segment-x5");
});

it("recovers from a transient upstream connection reset", async () => {
  const request = vi.fn().mockRejectedValueOnce(new TypeError("fetch failed", {
    cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
  })).mockResolvedValueOnce(new Response(`window.MODEL_DATA = ${JSON.stringify(fixture)};`));
  vi.stubGlobal("fetch", request);
  vi.stubEnv("RDK_DOCS_OFFLINE", "0");
  try {
    expect((await createModelSearch()({ board: "x5" })).total).toBe(2);
    expect(request).toHaveBeenCalledTimes(2);
  } finally { vi.unstubAllGlobals(); vi.unstubAllEnvs(); }
});
