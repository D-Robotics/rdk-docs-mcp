import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KnowledgeStore } from "./knowledge-store.js";
import { createServer } from "./server.js";

const marketplace = vi.fn(async (_url: string) =>
  JSON.stringify({
    success: true,
    data: {
      total: 2,
      items: [
        { skillId: 7, displayName: "x5-camera-bringup", description: "X5 相机接入 camera bringup" },
        { skillId: 8, displayName: "s100-camera-bringup", description: "S100 相机接入 camera bringup" },
      ],
    },
  }),
);
const models = vi.fn(
  async () =>
    "window.MODEL_DATA = " +
    JSON.stringify({
      schemaVersion: 1,
      catalog: { status: "published" },
      models: ["X5", "S100", "S100P"].map((releasePlatform) => ({
        id: "test-" + releasePlatform,
        name: "YOLO11",
        catalogId: "yolo11",
        taskId: "object-detection",
        releaseStatus: "released",
        releasePlatform,
        validation: { board_smoke: "passed", accuracy: "passed" },
        assets: [{ format: "HBM", filename: "a.hbm", url: "https://example.test/a.hbm" }],
      })),
    }),
);
let store: KnowledgeStore;
let client: Client;
let server: ReturnType<typeof createServer>;
const call = async (name: string, args: Record<string, unknown>) => {
  const result = await client.callTool({ name, arguments: args });
  const text = (result.content as Array<{ text: string }>)[0].text;
  expect(result.isError, text).toBeFalsy();
  return JSON.parse(text);
};
const resolve = (query: string, options = {}) => call("resolve_task", { query, ...options });
beforeEach(async () => {
  vi.stubEnv("RDK_DOCS_OFFLINE", "1");
  vi.stubEnv("RDK_KNOWLEDGE_RECALL", "1");
  vi.stubGlobal(
    "fetch",
    vi.fn(() => {
      throw new Error("unexpected network request");
    }),
  );
  store = new KnowledgeStore(mkdtempSync(join(tmpdir(), "rdk-task-")));
  server = createServer({
    knowledgeStore: store,
    modelZooRead: models,
    skillDeps: { marketplaceHttp: marketplace },
    uploadConfig: { enabled: false, source: "none" },
    catalogTimeoutMs: 100,
  });
  client = new Client({ name: "task-test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(a), server.connect(b)]);
});
afterEach(async () => {
  await client.close();
  await server.close();
  rmSync(store.root, { recursive: true, force: true });
  expect(fetch).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

describe("offline task outcomes over MCP", () => {
  it("guides the agent after real observations without treating a question as an experience", async () => {
    for (const task of [
      await call("diagnose_issue", { board:"x5", query:"相机掉帧", log:"do not embed this log" }),
      await resolve("X5 部署 YOLO11"),
    ]) {
      expect(task.after_observation).toMatchObject({ tool:"capture_knowledge", required_if:expect.stringContaining("可复用") });
      expect(task.after_observation.kind).toBe(task.intent === "diagnosis" ? "case" : "method");
      expect(JSON.stringify(task.after_observation)).not.toContain("do not embed");
      expect(task.next?.tool).not.toBe("capture_knowledge");
    }
    expect((await resolve("X5 支持 PoE 吗", {source:"docs"})).after_observation).toBeUndefined();
    expect((await call("search_knowledge", {query:""})).hits).toEqual([]);
  });
  it("does not drop spaced model generations or select a sibling by numeric prefix", async () => {
    expect((await resolve("X5 部署 YOLO 99")).models.matches).toHaveLength(0);
    expect((await resolve("X5 部署 YOLO 11")).models.matches[0].name).toBe("YOLO11");
    expect((await call("search_models", { board: "x5", query: "YOLO 1" })).matches).toHaveLength(0);
    expect((await call("search_models", { board: "x5", query: "YOLO 11" })).matches[0].name).toBe("YOLO11");
  });
  it.each(["只用 BIN", "不要 HBM", "不要 HBM 格式", "不用 HBM", "仅用 BIN"])("respects %s in deployment requests", async format => {
    const result = await resolve("X5 部署 YOLO11，" + format);
    expect(result.models.matches).toHaveLength(0);
    expect(result.models.deployment.route).toBe("adjust_filters");
  });
  it("marks all discovery and reading tools as read-only while keeping writes distinct", async () => {
    const { tools } = await client.listTools();
    for (const name of [
      "get_status",
      "resolve_task",
      "diagnose_issue",
      "search_docs",
      "list_manuals",
      "get_page",
      "list_toc",
      "search_models",
      "search_skills",
      "get_skill",
      "search_knowledge",
      "get_knowledge",
    ]) {
      expect(tools.find((t) => t.name === name)?.annotations, name).toMatchObject({
        readOnlyHint: true,
        destructiveHint: false,
      });
    }
    for (const name of ["capture_knowledge", "knowledge_feedback", "publish_skill", "remove_knowledge"]) {
      expect(tools.find((t) => t.name === name)?.annotations?.readOnlyHint, name).not.toBe(true);
    }
  });
  it("opens the recommended official page offline with real section evidence", async () => {
    const result = await resolve("X5 能不能用网线供电");
    const page = await call(result.next.tool, result.next.arguments);
    expect(page.content_source).toBe("search_index");
    expect(page.evidence_notes.join(" ")).toMatch(/packaged/i);
    expect(page.markdown).toContain("PoE Hat");
    const ip = await resolve("如何查看 X5 的 IP 地址");
    const section = await call(ip.next.tool, ip.next.arguments);
    expect(section.sectionMatched).toBe(true);
    expect(section.markdown).toContain("DHCP");
    expect(section.markdown).not.toContain("## 后续建议");
    const window = await call("get_page", { url: page.url, offset: 0, maxChars: 1000 });
    expect(window.content_hash).toBe(page.content_hash);
    const changed = await client.callTool({
      name: "get_page",
      arguments: { url: page.url, offset: 1, expected_content_hash: "0".repeat(64) },
    });
    expect(changed.isError).toBe(true);
  });
  it("does not treat a missing page or an untrusted host as manual evidence", async () => {
    const page = await call("get_page", { url: "/rdk_x_doc/not-a-page" });
    expect(page.content_source).toBe("unavailable");
    expect(page.markdown).toContain("离线");
    const other = await client.callTool({ name: "get_page", arguments: { url: "https://example.org/rdk_x_doc/poi" } });
    expect(other.isError).toBe(true);
  });
  it.each([
    ["打开串口一直乱码", "serial"],
    ["X5 开不了机怎么办", "boot"],
    ["X5 上 SSH 登不上去", "network"],
    ["S100 摄像头没图", "camera"],
    ["X5 识别不到摄像头", "camera"],
    ["摄像头看不到画面", "camera"],
    ["S100P 跑 YOLO11 很慢怎么办", "model"],
    ["我的板子是 X5，摄像头没有问题，是网络一直掉线", "network"],
    ["X5 的相机没掉帧，模型推理速度太慢了", "model"],
    ["X5 摄像头工作正常，串口全是乱码", "serial"],
    ["X5 摄像头已经正常了，但是 Wi-Fi 连不上", "network"],
    ["X5 SSH 正常，ROS2 节点启动失败", "ros"],
    ["X5 Wi-Fi 搜不到热点", "network"],
    ["X5 接了网线，上不了网", "network"],
    ["X5 SSH 连不上，但摄像头没掉帧", "network"],
  ])("finds the active fault in %s", async (query, category) => {
    const result = await resolve(query);
    expect(result.intent).toBe("diagnosis");
    expect(result.diagnosis.category).toBe(category);
    expect(models).not.toHaveBeenCalled();
    expect(marketplace).not.toHaveBeenCalled();
  });
  it("keeps host launcher errors away from board boot advice", async () => {
    const result = await resolve("npx 启动失败");
    expect(result.diagnosis.category).toBe("host");
    expect(result.missing).toEqual([]);
    expect(JSON.stringify(result)).not.toMatch(/烧录|上电|刷机|Linux/);
    expect(result.next?.tool).not.toBe("get_page");
    for (const scoped of [await resolve("npx 启动失败", { board: "x5" }), await resolve("X5 上 npm 找不到命令")]) {
      expect(scoped.diagnosis.category).toBe("host");
      expect(scoped.docs.hits).toEqual([]);
      expect(scoped.next?.tool).not.toBe("get_page");
    }
  });
  it.each([
    ["X5 开不了机怎么办", /启动|上电/],
    ["我的 X5 摄像头黑屏了怎么办", /无图像|黑屏/],
    ["X5 MIPI 摄像头黑屏", /MIPI 摄像头/],
    ["X5 怎么配置摄像头", /摄像头使用/],
    ["X5 Wi-Fi 搜不到热点", /Wi-Fi 连接失败/],
    ["X5 接了网线，上不了网", /有线网络|有线网口/],
  ])("returns a relevant first reference for %s", async (query, title) => {
    expect((await resolve(query)).docs.hits[0]?.title).toMatch(title);
  });
  it.each([
    ["怎么装系统", "x5", "system-burn"],
    ["怎么刷系统", "s100p", "s100-xburn"],
    ["我想重装一下系统", "s100", "s100-xburn"],
  ])("uses the board supplied in a follow-up to answer %s", async (query, board, route) => {
    const result = await resolve(query, { board, source: "docs" });
    expect(result.missing).toEqual([]);
    expect(result.next?.arguments.url).toContain(route);
  });
  it("asks for a task instead of selecting a random manual for a board-only reply", async () => {
    const response = await resolve("我的板子是 S100P");
    expect(response).toMatchObject({ intent: "clarify", board: "s100p", missing: ["task"] });
    expect(response.next).toBeUndefined();
    const followup = await resolve("部署 YOLO11", { board: response.board });
    expect(followup.models.matches[0].board).toBe("s100p");
    expect(followup.missing).toEqual([]);
  });
  it("does not treat a match on the board alone as proof of an unindexed topic", async () => {
    const result = await call("search_docs", {
      query: "S100 ZQV 多任务训练",
      manual: "oe-s",
      source: "docs",
    });
    expect(result.matchQuality).toBe("weak");
    expect(result.confidence).toBeLessThan(0.5);
  });
  it("keeps the documented runtime API in the first three results for a snake_case name", async () => {
    const result = await call("search_docs", {
      query: "S100 hbm_runtime 推理",
      manual: "rdk-s",
      source: "docs",
      limit: 3,
    });
    expect(result.hits).toContainEqual(
      expect.objectContaining({ url: expect.stringMatching(/\/python-api$/), anchor: "hb_hbmruntime" }),
    );
  });
  it("answers a single-board fact from manuals alone", async () => {
    const data = await resolve("X5 能不能直接用网线供电");
    expect(data).toMatchObject({ intent: "docs", board: "x5", next: { tool: "get_page" } });
    expect(data.docs.hits[0].title).toMatch(/PoE/i);
    expect((await resolve("X5 能不能用网线供电")).intent).toBe("docs");
    expect(marketplace).not.toHaveBeenCalled();
    expect(models).not.toHaveBeenCalled();
  });
  it("retains the product flashing guide alongside XBurn when writing an image fails", async () => {
    const result = await call("search_docs", {
      query: "S100 镜像写不进 eMMC，烧录失败",
      manual: "s100",
      source: "docs",
      limit: 3,
    });
    expect(result.hits[0].url).toContain("s100-xburn");
    expect(result.hits).toContainEqual(expect.objectContaining({ url: expect.stringMatching(/rdk_s100\/burn$/) }));
  });
  it("requires the exact board before recommending artifacts and handles conflicting context", async () => {
    expect(await resolve("帮我部署 YOLO11")).toMatchObject({ intent: "models", missing: ["board"] });
    expect(await resolve("S100 模型部署", { board: "s100p" })).toMatchObject({
      intent: "clarify",
      reason: "board_conflict",
    });
    expect(await resolve("X5 相机黑屏", { environment: "S600 Ubuntu 22.04" })).toMatchObject({ intent: "clarify" });
    expect(await resolve("S100 部署 YOLO11", { model: { query: "S100P YOLO11" } })).toMatchObject({
      intent: "clarify",
    });
    expect(await call("diagnose_issue", { query: "X5 和 S100 SSH 连接不上" })).toMatchObject({ intent: "clarify" });
    expect(models).not.toHaveBeenCalled();
    expect(marketplace).not.toHaveBeenCalled();
  });
  it("preserves runtime and performance goals from a natural model request", async () => {
    const data = await resolve("S100P SDK 3.1 部署 YOLO11 做目标检测，内存 2 GiB，目标 30 FPS");
    expect(data.models.matches[0].name).toBe("YOLO11");
    const checks = data.models.deployment.checks.join(" ");
    expect(checks).toContain("2048 MiB");
    expect(checks).toContain("30 FPS");
    expect(checks).toContain("SDK 3.1");
    expect((await resolve("S100P 想找 BIN 格式的 YOLO11")).models.matches).toHaveLength(0);
  });
  it("routes SDK facts, model failures and explicit workflows separately", async () => {
    expect((await resolve("X5 hrt_model_exec 的模型输入参数是什么")).intent).toBe("docs");
    expect((await resolve("X5 YOLO11 推理报错")).diagnosis.category).toBe("model");
    expect((await resolve("X5 WiFi 连不上")).diagnosis.category).toBe("network");
    expect((await resolve("X5 串口没有输出")).diagnosis.category).toBe("serial");
    expect((await resolve("S100P 有哪些模型部署 Skill")).intent).toBe("workflow");
    expect((await resolve("X5 接入相机，使用 MIPI 接口")).intent).toBe("workflow");
    expect(models).not.toHaveBeenCalled();
  });
  it.each([
    ["X5 connection refused", "network"],
    ["X5 不开机", "boot"],
    ["X5 No module named numpy", "python"],
    ["X5 量化后模型精度下降", "model"],
    ["X5 相机没有画面", "camera"],
    ["S100 登录 SSH 连接被拒绝", "network"],
    ["X5 apt update 返回 NO_PUBKEY", "packages"],
    ["X5 UART 没数据", "serial"],
    ["X5 刷机卡在了启动界面", "boot"],
    ["X5 上装了 hobot_dnn 但 import 不了", "python"],
    ["X5 的摄像头隔几秒就掉一帧", "camera"],
  ])("diagnoses %s before choosing a workflow", async (query, category) => {
    const data = await resolve(query);
    expect(data.diagnosis?.category).toBe(category);
    expect(models).not.toHaveBeenCalled();
    expect(marketplace).not.toHaveBeenCalled();
  });
  it("honours an explicit artifact restriction without guessing a format from a board", async () => {
    const data = await resolve("S100P 部署 YOLO11，只要 BIN");
    expect(data.models.matches).toEqual([]);
    expect(data.models.deployment.route).toBe("adjust_filters");
  });
  it("separates board comparisons from a request for one artifact", async () => {
    const result = await resolve("X3 和 X5 有什么区别");
    expect(result.intent).toBe("comparison");
    expect(result.docs.hits.some((h: any) => h.url.toLowerCase().includes("rdk_x3"))).toBe(true);
    expect(result.docs.hits.some((h: any) => h.url.toLowerCase().includes("rdk_x5"))).toBe(true);
    expect(result.local_matches).toBeUndefined();
    expect(models).not.toHaveBeenCalled();
  });
  it("finds only exact board models, honours a hard constraint and avoids generic matches for unknown names", async () => {
    const result = await resolve("RDK S100P 部署 YOLO11 做目标检测");
    expect(result).toMatchObject({
      intent: "models",
      board: "s100p",
      models: { matches: [{ board: "s100p", name: "YOLO11" }] },
    });
    expect(result.models.deployment.route).toBeTruthy();
    const constrained = await resolve("部署 YOLO11", { board: "s100p", model: { format: "bin" } });
    expect(constrained.models.matches).toHaveLength(0);
    expect((await resolve("X5 能跑 SuperDetector99 模型吗")).models.matches).toHaveLength(0);
    expect((await resolve("X5 部署 YOLO1")).models.matches).toHaveLength(0);
    expect((await resolve("S100P 做目标检测，runtime 2.3")).models.matches).toHaveLength(1);
    expect((await resolve("X5 实例分割部署")).intent).toBe("models");
    expect(marketplace).not.toHaveBeenCalled();
  });
  it("honours an explicit conversion workflow and excludes a different board's Skill", async () => {
    expect((await resolve("X5 把 ONNX 转换成板上模型")).intent).toBe("workflow");
    expect(models).not.toHaveBeenCalled();
    const result = await resolve("S100 camera bringup");
    expect(result.intent).toBe("workflow");
    expect(result.skills.matches.map((x: any) => x.skill_id)).toEqual([8]);
    expect(result.next).toMatchObject({ tool: "get_skill", arguments: { skill_id: 8, include_content: true } });
  });
  it("separates a slow marketplace from the manual result", async () => {
    marketplace.mockImplementationOnce(() => new Promise(() => {}));
    const data = await resolve("X5 相机接入");
    expect(data.skills.status).toBe("timeout");
    expect(data.docs.hits.length).toBeGreaterThan(0);
  });
  it("distinguishes a failed catalog from no matching model", async () => {
    models.mockRejectedValueOnce(new Error("private /Users/test/token"));
    const data = await resolve("X5 部署 YOLO11");
    expect(data.models.status).toBe("unavailable");
    expect(data.next.tool).toBe("get_page");
    expect(data.next.arguments.url).toBe(data.docs.hits[0].url);
    expect(data.guidance).toMatch(/目录/);
    expect(JSON.stringify(data)).not.toMatch(/token|private/);
  });
  it("does not ask the client to repeat a timed-out model lookup", async () => {
    models.mockImplementationOnce(() => new Promise(() => {}));
    const result = await resolve("S100P 帮我部署 YOLO11");
    expect(result.models.status).toBe("timeout");
    expect(result.next?.tool).not.toBe("search_models");
    expect(models).toHaveBeenCalledTimes(1);
  });
  it("isolates Linux checks, omits raw logs, gives a conditional next step and never calls the marketplace", async () => {
    const data = await call("diagnose_issue", {
      query: "RDK X5 摄像头黑屏",
      log: "failed at /home/private/secret.txt -- echo BAD",
    });
    expect(data).toMatchObject({ intent: "diagnosis", board: "x5", diagnosis: { category: "camera" } });
    expect(data.diagnosis.checks[0]).toMatchObject({
      command: expect.stringContaining("video"),
      expected: expect.any(String),
      otherwise: expect.any(String),
    });
    expect(JSON.stringify(data)).not.toMatch(/secret.txt|echo BAD/);
    expect(marketplace).not.toHaveBeenCalled();
    expect(models).not.toHaveBeenCalled();
  });
  it("keeps unknown errors out of recommendations and never builds executable commands from user input", async () => {
    const result = await resolve("ModuleNotFoundError: No module named 'hobot_dnn' && echo BAD");
    expect(result).toMatchObject({ intent: "diagnosis", diagnosis: { category: "python" } });
    expect(result.missing).toContain("board");
    expect(JSON.stringify(result.diagnosis)).not.toContain("echo BAD");
    const unrelated = await resolve("excel 数据透视表怎么做");
    expect(unrelated.docs.hits).toHaveLength(0);
    expect(unrelated.next?.tool).not.toBe("get_page");
  });
  it("uses the original verified case only in the right environment and learns from a failed reproduction", async () => {
    const saved = store.capture({
      kind: "case",
      title: "相机掉帧排查",
      status: "verified",
      environment: ["RDK X5", "Ubuntu 22.04"],
      verified_scope: "核心已验证：单路",
      evidence: "实测帧率 30 fps",
      conclusion: "降低负载恢复了采集帧率。",
    });
    const query = "X5 摄像头丢帧";
    const data = await resolve(query, { environment: "Ubuntu 22.04" });
    expect(data).toMatchObject({
      intent: "diagnosis",
      local_matches: [{ path: saved.path }],
      next: { tool: "get_knowledge", arguments: { path: saved.path, view: "reuse" } },
    });
    expect(JSON.stringify(data)).not.toContain("降低负载");
    expect((await resolve(query, { environment: "Ubuntu 24.04" })).local_matches).toBeUndefined();
    expect((await resolve(query, { log: "Ubuntu 24.04" })).local_matches).toBeUndefined();
    for (const size of [300, 301, 8000 + query.length + 1]) {
      const log = "[camera]".padEnd(size - query.length - 1, ".");
      const diagnosed = await call("diagnose_issue", {query, environment:"Ubuntu 22.04", log});
      expect(diagnosed.local_matches, "combined length " + size).toEqual(data.local_matches);
    }
    const noise = "2026-07-01T10:30:34.999Z [info] frame 0001 ok\n".repeat(70);
    for (const conflict of ["Ubuntu 24.04", "不是掉帧，是黑屏", "S100P", "SDK 3.1", "相机黑屏"]) {
      const result = await resolve(query, { log: noise + conflict + "\n" + noise });
      expect(result.local_matches, conflict).toBeUndefined();
    }
    expect((await resolve(query, {log: noise,environment:"Ubuntu 22.04"})).local_matches).toEqual(data.local_matches);
    expect((await resolve(query, {log: noise,source:"docs"})).local_matches).toBeUndefined();
    expect((await resolve(query, { log: "相机并没有掉帧，实际是黑屏" })).local_matches).toBeUndefined();
    expect((await resolve(query, { source: "docs" })).local_matches).toBeUndefined();
    const feedback_id = data.local_matches[0].feedback_id;
    expect(await call("knowledge_feedback", { feedback_id, outcome: "failed" })).toEqual({ recorded: true });
    expect((await resolve(query, { environment: "Ubuntu 22.04" })).local_matches).toBeUndefined();
  });
  it("checks board variants and supports a manual-only route", async () => {
    const result = await call("search_docs", { query: "相机接口", board: "s100p", source: "docs" });
    for (const query of ["S100P 摄像头接入", "S100P 摄像头黑屏"]) {
      const doc = await resolve(query, { source: "docs" });
      expect(doc.docs.hits[0].title).toMatch(/摄像头|相机/);
    }
    expect(result.warnings.join(" ")).toMatch(/S100P/i);
    expect(result.local_matches).toBeUndefined();
    expect(
      (await client.callTool({ name: "search_docs", arguments: { board: "s100p", query: "S100 部署" } })).isError,
    ).toBe(true);
    const ultra = await resolve("Ultra 硬件简介");
    expect(ultra.docs.hits.length).toBeGreaterThan(0);
    expect(ultra.docs.hits.every((h: any) => h.url.toLowerCase().includes("ultra"))).toBe(true);
    expect(
      (await call("search_docs", { query: "推理", board: "s100p", manual: "oe-llm-s100" })).warnings.join(" "),
    ).toContain("S100P");
    const example = {
      kind: "case" as const,
      title: "模型推理掉帧",
      status: "verified" as const,
      environment: ["S100"],
      verified_scope: "核心已验证：推理侧",
      evidence: "实测 30fps",
      conclusion: "降低负载恢复了推理帧率。",
    };
    const saved = store.capture(example);
    const searchFamily = (board?: string) =>
      call("search_docs", { query: "模型推理掉帧", manual: "oe-llm-s100", board });
    expect((await searchFamily()).local_matches).toBeUndefined();
    store.capture({ update: String(saved.path), environment: ["S100P"] });
    expect((await searchFamily("s100p")).local_matches[0].board).toBe("s100p");
    expect((await resolve("X5 摄像头丢帧", { source: "docs" })).intent).toBe("docs");
  });
});
