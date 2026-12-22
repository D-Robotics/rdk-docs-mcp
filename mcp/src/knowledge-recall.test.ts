import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KnowledgeStore } from "./knowledge-store.js";
import { localMatch } from "./knowledge-recall.js";
import { createServer } from "./server.js";
import { searchDocs } from "./service.js";

vi.mock(import("./service.js"), async (original) => ({ ...(await original()), searchDocs: vi.fn() }));

const official = {
  hits: [], warnings: [], groups: [], guidance: "official", noGoodMatch: true,
  matchQuality: "none" as const, ambiguousBoard: false, confidence: 0,
};
const example = {
  kind: "case" as const, title: "相机掉帧排查", status: "verified" as const,
  conclusion: "降低负载后帧率恢复。", environment: ["RDK X5", "Ubuntu 22.04"],
  verified_scope: "核心已验证：只测了单路。", evidence: "实测单路 30fps，双路 18fps。",
  record_paths: ["/data/private.log"], tags: ["v4l2"],
};
let store: KnowledgeStore;
let client: Client;
let server: ReturnType<typeof createServer>;
const send = async (name: string, args: Record<string, unknown>) => {
  const reply = await client.callTool({ name, arguments: args });
  const content = reply.content as Array<{ text: string }>;
  expect(reply.isError, content[0]?.text).toBeFalsy();
  expect(content).toHaveLength(1);
  return content[0].text;
};
const search = async (query: string, params: Record<string, unknown> = {}) =>
  JSON.parse(await send("search_docs", { query, ...params }));

beforeEach(async () => {
  vi.stubEnv("RDK_KNOWLEDGE_NUDGE", "0");
  vi.stubEnv("RDK_KNOWLEDGE_RECALL", "");
  vi.mocked(searchDocs).mockResolvedValue(official);
  store = new KnowledgeStore(mkdtempSync(join(tmpdir(), "rdk-recall-")));
  server = createServer({ knowledgeStore: store, uploadConfig: { enabled: false, source: "none" } });
  client = new Client({ name: "recall-test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(a), server.connect(b)]);
});
afterEach(async () => {
  await client.close();
  await server.close();
  rmSync(store.root, { recursive: true, force: true });
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe("recalling a local solution during search_docs", () => {
  it.each([
    { conditions: "仅支持 RDK S100" },
    { conditions: "X5 不适用" },
    { conditions: "Ubuntu 22.04 不支持" },
    { verified_scope: "核心已验证：未在 X5 复现" },
    { verified_scope: "核心已验证：X5 未测试" },
    { conditions: "仅适用于 Ubuntu 24.04" },
    { verified_scope: "核心已验证：仅 Ubuntu 24.04" },
    { verified_scope: "核心已验证：仅 Windows 11" },
  ])("rejects conflicts between environment and applicability text %j", patch => {
    const saved = store.capture({ ...example, ...patch });
    expect(localMatch(store, { query: "X5 相机掉帧" })).toBeUndefined();
    expect(localMatch(store, { query: "X5 Ubuntu 22.04 相机掉帧" })).toBeUndefined();
    const compatible = store.capture({ ...example, title: "另一个相机掉帧排查", conditions: "仅支持 RDK X5",
      verified_scope: "核心已验证：仅 Ubuntu 22.04。" });
    expect(compatible.path).not.toBe(saved.path);
    expect(localMatch(store, { query: "X5 Ubuntu 22.04 相机掉帧" })?.path).toBe(compatible.path);
  });

  it("distinguishes exclusions on a different platform from exclusions on the recorded target", () => {
    const saved = store.capture({ ...example, conditions: "S100 不适用，Ubuntu 24.04 不支持", verified_scope: "核心已验证：未在 Windows 复现" });
    expect(localMatch(store, { query: "X5 相机掉帧" })?.path).toBe(saved.path);
  });

  it("keeps a version bound to the correct product even at sentence boundaries", () => {
    const saved = store.capture({ ...example, environment: ["X5", "SDK 3.2", "RDK OS 3.1"] });
    for (const text of ["SDK 3.1.", "SDK v3.1. ", "SDK 3.1. RDK OS 3.1", "SDK 3.1.x", "SDK >= 3.1"]) {
      expect(localMatch(store, { query: "X5 相机掉帧 " + text }), text).toBeUndefined();
      expect(localMatch(store, { query: "X5 相机掉帧", environment: text }), text).toBeUndefined();
    }
    expect(localMatch(store, { query: "X5 相机掉帧 SDK 3.2." })?.path).toBe(saved.path);
    expect(localMatch(store, { query: "X5 相机掉帧", environment: "SDK 3.2." })?.path).toBe(saved.path);
  });

  it("distinguishes an excluded platform from the verified environment in a real-world troubleshooting pattern", () => {
    const saved = store.capture({
      ...example, title:"从同名源码目录启动 npx 报 command not found 时用独立 prefix 验证",
      environment:["macOS 14.5", "Node.js 25.9.0", "npm 11.12.1"],
      verified_scope:"核心已验证：在上述 macOS 和 npm 版本下复现，未覆盖 Windows、空缓存或其他 npm 版本。",
      conclusion:"同名目录要区分启动路径。", tags:["npx", "prefix"],
    });
    for (const query of ["npx command not found", "同名目录 npx 找不到命令", "npx 启动失败", "独立 prefix npx"]) {
      expect(localMatch(store,{query})?.path,query).toBe(saved.path);
    }
    for (const query of ["Windows npx command not found", "npx 依赖安装失败", "npx 连接超时", "npx 权限不足"]) {
      expect(localMatch(store,{query}),query).toBeUndefined();
    }
    store.capture({update:String(saved.path),verified_scope:"核心已验证：其他平台，未覆盖 macOS。"});
    expect(localMatch(store,{query:"npx command not found"})).toBeUndefined();
  });

  it.each([
    ["USB 相机黑屏", ["USB camera no image", "USB 摄像头没有图像"], ["USB 相机", "USB 相机没掉帧但偏色"]],
    ["WiFi 断连", ["Wi-Fi keeps disconnecting", "无线网络老掉线"], ["wifi 断连已恢复正常", "WiFi 连不上"]],
    ["串口权限不足", ["serial port permission denied", "串口没有访问权限"], ["权限不足", "串口打不开"]],
    ["模型推理超时", ["model inference timed out", "模型推理 timeout"], ["model inference", "模型推理崩溃"]],
    ["SSH 连接被拒绝", ["ssh connection refused", "ssh 拒绝连接"], ["SSH connection timeout", "拒绝连接"]],
  ] as const)("distinguishes the subject from the symptom for %s", (title, positive, negative) => {
    const saved = store.capture({ ...example, title, conclusion: "故障复现后已修复。" });
    const lookup = (query: string) => localMatch(store, { query, board: "x5" });
    for (const query of positive) expect(lookup(query)?.path, query).toBe(saved.path);
    for (const query of negative) expect(lookup(query), query).toBeUndefined();
  });

  it("binds OS, SDK and hardware constraints to their own values and accepts exact aliases", () => {
    const saved = store.capture({ ...example, environment: ["RDK S100P", "Ubuntu 22.04", "SDK v3.1", "IMX219"] });
    const lookup = (environment: string, query = "相机掉帧") => localMatch(store, { query, board: "s100p", environment });
    expect(lookup("Ubuntu22.04 SDK 3.1")?.path).toBe(saved.path);
    expect(lookup("RDK S100-P, IMX219", "SDK 3.1 相机掉帧")?.path).toBe(saved.path);
    for (const context of ["S100", "X5", "Ubuntu24.04", "SDK 22.04", "SDK 3.10", "IMX219P", "IMX477", "RDK OS 3.1"]) {
      expect(lookup(context), context).toBeUndefined();
    }
    expect(lookup("Ubuntu 22.04", "SDK 22.04 相机掉帧")).toBeUndefined();
    expect(lookup("SDK 3.1", "S100相机掉帧")).toBeUndefined();
  });

  it("separates how to investigate from the symptom while retaining configuration and log evidence", () => {
    const saved = store.capture({ ...example, title: "相机显示掉帧与归档积压", conditions: "单路，共用缓冲池" });
    const lookup = (query: string, environment = "Ubuntu 22.04，单路摄像头", log = "camera frame drops observed. ".repeat(25)) =>
      localMatch(store, { board: "x5", query, environment, log });
    for (const question of ["单路摄像头老是丢帧，如何用只读计数先定位？", "单路相机掉帧怎么办？只用测试台的两项只读计数定位，别改设备。",
      "单路相机掉帧，附日志，先帮我排查"]) {
      expect(lookup(question)?.path, question).toBe(saved.path);
    }
    expect(lookup("双路相机掉帧", "Ubuntu 22.04")).toBeUndefined();
    expect(lookup("单路相机掉帧，先查 IMX219")).toBeUndefined();
    expect(lookup("单路相机掉帧", "Ubuntu 22.04，双路相机")).toBeUndefined();
    expect(lookup("单路相机掉帧", "Ubuntu 22.04", "Ubuntu 24.04")).toBeUndefined();
    expect(lookup("单路相机掉帧，如何用只读计数先定位？", "Ubuntu 22.04", "camera black screen")).toBeUndefined();
    expect(lookup("单路相机掉帧", "Ubuntu 22.04", "2026-01-01T03:00:00.123Z [  3.125422] frame drops")?.path).toBe(saved.path);
  });

  it("honors sensors named only inside a log and does not grant excluded channels", () => {
    const saved = store.capture({ ...example, environment: [...example.environment, "IMX219"],
      verified_scope: "核心已验证：端口输出，双路未验证。" });
    const query = "X5 相机掉帧";
    expect(localMatch(store, {query,log:"camera=IMX219"})?.path).toBe(saved.path);
    for (const log of ["sensor=IMX477","camera=IMX477","imx477 sensor detected","sensor=OV5647","sensor=XX993"]) {
      expect(localMatch(store, {query,log}),log).toBeUndefined();
      expect(localMatch(store, {query:query+"\n"+log}),log).toBeUndefined();
    }
    expect(localMatch(store, {query:"X5 双路相机掉帧"})).toBeUndefined();
  });

  it("leaves an ambiguous display problem out of camera results when the component was never recorded", () => {
    store.capture({ ...example, title: "单路归档开启可复现显示掉帧", conditions: "归档与显示共用缓冲池" });
    expect(localMatch(store, { query: "X5 单路相机掉帧" })).toBeUndefined();
  });

  it("treats equivalent camera symptoms as one concept and rejects negation or a different symptom", () => {
    const saved = store.capture(example);
    const id = localMatch(store, { query:"X5 相机掉帧" })?.feedback_id;
    for (const query of ["X5 的相机老掉帧", "X5 摄像头偶尔掉帧", "X5 的摄像头隔几秒就掉一帧",
      "我的 X5 摄像头最近老是丢帧，要怎么解决", "X5 摄像头今天又开始丢帧了", "X5 这个板子的摄像头总掉帧，咋整"]) {
      expect(localMatch(store,{ query })?.feedback_id, query).toBe(id);
    }
    for (const query of ["摄像头老是丢帧怎么办", "camera keeps dropping frames", "相机画面跳帧"]) {
      expect(localMatch(store, { query, board: "x5" })?.path, query).toBe(saved.path);
    }
    for (const query of ["相机不掉帧", "不是相机掉帧", "摄像头没有出现丢帧", "camera is not dropping frames",
      "相机无掉帧", "相机黑屏后又掉帧", "相机画面卡顿", "相机掉帧已经解决", "dropping frames",
      "摄像头没有掉过一帧", "相机不再偶尔掉帧", "相机没有丢帧，只有卡顿", "摄像头偶尔花屏", "相机与显示器一起掉帧"]) {
      expect(localMatch(store, { query, board: "x5" }), query).toBeUndefined();
    }
  });

  it("keeps a reference when URLs alone exceed the nominal compact budget", async () => {
    store.capture(example);
    const hits = Array.from({ length: 5 }, (_, i) => ({
      title: "RDK " + i, url: "https://example.test/" + "chapter/".repeat(70) + i, snippet: "x",
    }));
    vi.mocked(searchDocs).mockResolvedValue({ ...official, hits } as Awaited<ReturnType<typeof searchDocs>>);
    const baseline = await send("search_docs", { query: "X5 相机掉帧", source: "docs" });
    const withMatch = await send("search_docs", { query: "X5 相机掉帧" });
    expect(baseline.length).toBeGreaterThan(2000);
    expect(withMatch.length).toBeLessThanOrEqual(baseline.length);
    const { local_matches, ...manuals } = JSON.parse(withMatch);
    expect(local_matches).toHaveLength(1);
    expect(manuals).toEqual(JSON.parse(baseline));
  });

  it("preserves a relative project file name used as an applicability condition", async () => {
    const conditions = "本地 mcp/package.json 与目标包同名";
    store.capture({ ...example, conditions, record_paths: ["mcp/package.json", "mcp/src/index.ts"] });
    const result = await search("X5 相机掉帧");
    expect(result.local_matches).toHaveLength(1);
    const details = JSON.parse(await send("get_knowledge", { path: result.local_matches[0].path, view: "reuse" }));
    expect(details.conditions).toBe(conditions);
    expect(details.record_paths).toBeUndefined();
  });

  it("does not auto-read a stale or oversized case or expose a raw record path in evidence", async () => {
    const saved = store.capture({ ...example, evidence: "实测单路 30fps，见 /data/private.log" });
    const args = { path: saved.path, view: "reuse" };
    const text = await send("get_knowledge", args);
    expect(text).not.toContain("private.log");
    expect(JSON.parse(text).omitted).toContain("evidence");
    store.capture({ update: String(saved.path), conditions: "限定范围".repeat(600) });
    expect((await search("X5 相机掉帧")).local_matches).toBeUndefined();
    store.capture({ update: String(saved.path), conditions: "单路" });
    const file = join(store.root, String(saved.path));
    writeFileSync(file, readFileSync(file, "utf8").replace("降低负载", "替换现有结论"));
    expect((await search("X5 相机掉帧")).local_matches).toBeUndefined();
  });

  it("requires precise variants, matching OS versions and a reproduced core", async () => {
    const saved = store.capture({ ...example, verified_scope: "核心未复现" });
    expect((await search("X5 相机掉帧")).local_matches).toBeUndefined();
    expect(JSON.parse(await send("get_knowledge", { path: saved.path, view: "reuse" })).available).toBe(false);
    store.capture({ update: String(saved.path), verified_scope: example.verified_scope });
    expect((await search("X5 Ubuntu 22.04 相机掉帧")).local_matches?.[0].path).toBe(saved.path);
    expect((await search("X5 Windows 11 相机掉帧")).local_matches).toBeUndefined();
    store.capture({ update: String(saved.path), environment: ["RDK S100P"] });
    expect((await search("S100 相机掉帧")).local_matches).toBeUndefined();
    expect((await search("S100P 相机掉帧")).local_matches?.[0].path).toBe(saved.path);
    store.capture({ update: String(saved.path), environment: ["RDK Ultra"] });
    expect((await search("相机掉帧")).local_matches).toBeUndefined();
  });

  it("skips conflicts in the recorded scope or conclusion", async () => {
    const saved = store.capture({ ...example, verified_scope: "核心已验证：仅 S100" });
    expect((await search("X5 相机掉帧")).local_matches).toBeUndefined();
    store.capture({ update: String(saved.path), verified_scope: example.verified_scope, conclusion: "只支持 S100" });
    expect((await search("X5 相机掉帧")).local_matches).toBeUndefined();
  });

  it("reads a bounded reuse view from the current file without logs, notes or attachment data", async () => {
    const saved = store.capture({
      ...example, conditions: "单摄像头", steps: ["检查采集端输出", "记录基线帧率"],
      pitfalls: ["不要混用不同分辨率"], body: "内部过程日志",
      attachments: [{ name: "raw.txt", purpose: "内部日志", content: "不对外复用" }],
    });
    const args = { path: saved.path, view: "reuse" };
    const text = await send("get_knowledge", args);
    expect(JSON.parse(text)).toMatchObject({
      status: "verified", conclusion: example.conclusion, environment: example.environment,
      verified_scope: example.verified_scope, conditions: "单摄像头", evidence: example.evidence,
      steps: ["检查采集端输出", "记录基线帧率"], pitfalls: ["不要混用不同分辨率"],
    });
    expect(text).not.toMatch(/内部|private.log|raw.txt|不对外复用/);
    const full = await send("get_knowledge", { path: saved.path });
    expect(full).toContain("内部过程日志");
    const file = join(store.root, String(saved.path));
    const original = readFileSync(file, "utf8");
    writeFileSync(file, original.replace("降低负载", "新结论"));
    expect(JSON.parse(await send("get_knowledge", args)).available).toBe(false);
    writeFileSync(file, original);
    store.capture({ update: String(saved.path), steps: ["do-not-truncate-command".repeat(120)] });
    const short = JSON.parse(await send("get_knowledge", args));
    expect(short.steps).toBeUndefined();
    expect(short.omitted).toContain("steps");
    store.capture({ update: String(saved.path), status: "unverified" });
    expect(JSON.parse(await send("get_knowledge", args))).toMatchObject({ available: false });
    const notes = await client.callTool({ name: "get_knowledge", arguments: { path: "CAPTURE/", view: "reuse" } });
    expect(notes.isError).toBe(true);
    const remove = await client.callTool({ name: "remove_knowledge", arguments: args });
    expect(remove.isError).toBe(true);
  });

  it("abstains if the device symptom or named tool changes, even when generic terms agree", async () => {
    store.capture({ ...example, title: "USB 相机控制器掉帧", tags: ["v4l2-ctl"] });
    for (const query of ["X5 USB 相机控制器黑屏", "X5 USB 相机控制器 PermissionError",
      "X5 USB 相机接线", "X5 USB 相机控制器偏色", "X5 相机控制器分辨率",
      "X5 USB 相机控制器 v4l2-ctl-extra", "X5 USB 相机控制器 IMX219", "X5 USB 相机控制器绿屏异响"]) {
      expect((await search(query)).local_matches, query).toBeUndefined();
    }
  });

  it("does not surface contradicted, ambiguous or unverified records", async () => {
    const saved = store.capture(example);
    const file = join(store.root, String(saved.path));
    const first = readFileSync(file, "utf8");
    writeFileSync(file, first.replace("核心已验证", "核心未验证：实验取消"));
    expect((await search("相机掉帧", { board: "x5" })).local_matches).toBeUndefined();
    writeFileSync(file, first.replace("降低负载", "[待验证] 降低负载"));
    expect((await search("相机掉帧", { board: "x5" })).local_matches).toBeUndefined();
    writeFileSync(file, first);
    store.capture({ ...example, title: "另一次相机掉帧排查" });
    expect((await search("相机掉帧", { board: "x5" })).local_matches).toBeUndefined();
    store.capture({ update: String(saved.path), status: "draft" });
    const match = (await search("相机掉帧", { board: "x5" })).local_matches[0];
    expect(match.path).not.toBe(saved.path);
    store.remove(match.path);
    store.note({ label: "已确认", content: "RDK X5 相机掉帧" });
    expect((await search("相机掉帧", { board: "x5" })).local_matches).toBeUndefined();
  });

  it("keeps the original response on explicit sources, opt-out or an unreadable store", async () => {
    store.capture(example);
    const list = vi.spyOn(store, "list");
    for (const params of [{ source: "docs" }, { source: "all" }, { source: "forum" }, { manual: "社区" }]) {
      expect((await search("X5 相机掉帧", params)).local_matches).toBeUndefined();
    }
    vi.stubEnv("RDK_KNOWLEDGE_RECALL", "0");
    expect(await search("X5 相机掉帧", { verbose: true })).toEqual(official);
    expect(JSON.parse(await send("get_status", {})).capabilities.knowledge_recall).toBe(false);
    expect(list).not.toHaveBeenCalled();
    vi.stubEnv("RDK_KNOWLEDGE_RECALL", "1");
    list.mockImplementation(() => { throw new Error("unreadable"); });
    expect(await search("X5 相机掉帧", { verbose: true })).toEqual(official);
    expect(list).toHaveBeenCalledOnce();
  });

  it("does not change official results or expand compact responses beyond budget", async () => {
    store.capture(example);
    const hits = Array.from({ length: 5 }, (_, i) => ({
      title: "Official " + i, url: "https://example.test/" + i, snippet: "例".repeat(300),
    }));
    vi.mocked(searchDocs).mockResolvedValue({ ...official, hits } as Awaited<ReturnType<typeof searchDocs>>);
    const baseline = await search("X5 相机掉帧", { source: "docs" });
    const text = await send("search_docs", { query: "X5 相机掉帧" });
    expect(text.length).toBeLessThanOrEqual(2000);
    const { local_matches, ...manuals } = JSON.parse(text);
    expect(manuals).toEqual(baseline);
    expect(local_matches).toHaveLength(1);
    const verbose = await search("X5 相机掉帧", { verbose: true, limit: 1 });
    expect(verbose.hits).toEqual(hits);
    expect(verbose.local_matches).toEqual(local_matches);
    expect(client.getInstructions()).toContain("local_matches");
  });

  it("recognizes rephrased symptoms, but requires more than a board, topic or generic failure", async () => {
    const saved = store.capture(example);
    expect((await search("摄像头丢帧怎么排查", { board: "x5" })).local_matches?.[0].path).toBe(saved.path);
    expect((await search("camera 掉帧", { manual: "x5", verbose: true })).local_matches?.[0].path).toBe(saved.path);
    for (const query of ["RDK X5", "X5 相机", "X5 摄像头", "X5 安装失败", "X5 相机黑屏", "X5 降低负载"]) {
      expect((await search(query)).local_matches, query).toBeUndefined();
    }
  });

  it("matches a specific command exactly, avoids a missing identifier and supports non-board work", async () => {
    store.capture({ ...example, title: "hrt_model_executor 参数报错" });
    expect((await search("X5 hrt_model_exec")).local_matches).toBeUndefined();
    const saved = store.capture({ ...example, title: "模型输入报错", tags: ["hrt_model_exec"] });
    expect((await search("X5 hrt_model_exec")).local_matches?.[0].path).toBe(saved.path);
    expect((await search("X5 hrt_model_exec_bad 模型输入报错")).local_matches).toBeUndefined();
    const generic = store.capture({ ...example, title: "npx 同名源码目录启动失败", environment: ["macOS", "Node 22"], tags: ["npx"] });
    expect((await search("npx 启动失败")).local_matches).toEqual([
      { path: generic.path, status: "verified", feedback_id: expect.stringMatching(/^[0-9a-f]{32}$/) },
    ]);
    expect((await search("Ubuntu npx 启动失败")).local_matches).toBeUndefined();
    expect((await search("Node 20 npx 启动失败")).local_matches).toBeUndefined();
    expect((await search("Node 22 npx 启动失败")).local_matches?.[0].path).toBe(generic.path);
  });

  it("checks the recorded environment before ranking and refuses mixed, conflicting or missing scope", async () => {
    for (const [i, environment] of [["RDK S100"], ["RDK X5", "S100"], ["Ubuntu"], ["RDK X5"]].entries()) {
      store.capture({ ...example, environment, title: "相机掉帧" + (i === 3 ? " S600" : String(i)) });
    }
    expect((await search("相机掉帧", { board: "x5" })).local_matches).toBeUndefined();
    const saved = store.capture(example);
    expect((await search("相机掉帧", { board: "x5" })).local_matches?.[0].path).toBe(saved.path);
    expect((await search("X5 S100 相机掉帧")).local_matches).toBeUndefined();
    const conflict = await client.callTool({ name: "search_docs", arguments: { query: "S100 相机掉帧", board: "x5" } });
    expect(conflict.isError).toBe(true);
    expect(JSON.stringify(conflict.content)).not.toContain("local_matches");
    expect((await search("X5 Ubuntu 24.04 相机掉帧")).local_matches).toBeUndefined();
  });

  it("finds a prior session's verified solution with one manual lookup and no extra text", async () => {
    const saved = new KnowledgeStore(store.root).capture(example);
    const result = await search("X5 相机掉帧");
    expect(result.local_matches).toEqual([
      { path: saved.path, status: "verified", board: "x5", feedback_id: expect.stringMatching(/^[0-9a-f]{32}$/) },
    ]);
    expect(result.hits).toEqual(official.hits);
    expect(result.noGoodMatch).toBe(true);
    expect(searchDocs).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(vi.mocked(searchDocs).mock.calls)).not.toContain("private.log");
    expect(JSON.stringify(result)).not.toMatch(/单路|private.log|Ubuntu|降低负载|30fps/);
    const read = JSON.parse(await send("get_knowledge", { path: result.local_matches[0].path }));
    expect(JSON.stringify(read)).toContain("实测单路 30fps");
  });
});
