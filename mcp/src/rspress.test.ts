import { describe, expect, it } from "vitest";
import { origin, resolveManual } from "./catalog.js";
import {
  compactRspressIndex,
  currentRspressGroups,
  loadRspressDocs,
  dedupeLanguageCopies,
  normalizeDocPath,
  parseRspressIndexGroups,
  routeServedByGroup,
  routeVersion,
  rspressAppBundleUrls,
  searchIndexFilename,
} from "./rspress.js";
import { rankHits } from "./search.js";

const bundle = `
  tn="search_index";
  var B={Z:{"###en":"f110b174","###zh":"3e2be0d7"}};
  fetch(\`/oe_s_doc/static/\${R.t6}\${i}\${a}.\${B.Z[n]}.json\`);
`;

const versionedBundle = `.Z={"latest###en":"eefd76c1","latest###zh":"c217a86a"}`;

describe("Rspress index discovery", () => {
  it("reads version/lang/hash groups from the theme bundle", () => {
    expect(parseRspressIndexGroups(bundle)).toEqual([
      { version: "", lang: "en", hash: "f110b174" },
      { version: "", lang: "zh", hash: "3e2be0d7" },
    ]);
    expect(parseRspressIndexGroups(versionedBundle)).toEqual([
      { version: "latest", lang: "en", hash: "eefd76c1" },
      { version: "latest", lang: "zh", hash: "c217a86a" },
    ]);
  });

  it("builds the hashed search_index filename the site itself fetches", () => {
    expect(searchIndexFilename({ version: "", lang: "zh", hash: "3e2be0d7" })).toBe(
      "search_index.zh.3e2be0d7.json",
    );
    expect(searchIndexFilename({ version: "latest", lang: "en", hash: "eefd76c1" })).toBe(
      "search_index.latest.en.eefd76c1.json",
    );
  });

  it("picks app JS bundles and skips vendor chunks", () => {
    const html = `
      <script src="/oe_s_doc/static/js/lib-react.57316932.js"></script>
      <script src="/oe_s_doc/static/js/styles.f8fd3db6.js"></script>
      <script src="/oe_s_doc/static/js/4778.7688d284.js"></script>
      <script src="/oe_s_doc/static/js/index.d20a6e45.js"></script>
    `;
    expect(rspressAppBundleUrls(html, origin())).toEqual([
      `${origin()}/oe_s_doc/static/js/4778.7688d284.js`,
      `${origin()}/oe_s_doc/static/js/index.d20a6e45.js`,
    ]);
  });

  it("uses the site's first-dot replacement for multi-part versions", () => {
    expect(searchIndexFilename({ version: "v1.0.5", lang: "zh", hash: "2ea47cf2" })).toBe(
      "search_index.v1_0.5.zh.2ea47cf2.json",
    );
  });

  it("loads indexes beside the discovered bundle after the documentation site moves", async () => {
    const manual = { ...resolveManual("oe-llm-s600")!, homeUrl: `${origin()}/oe_llm_s600_doc/index.html`, basePath: "/oe_llm_s600_doc" };
    const requests: string[] = [];
    const http = async (url: string) => {
      requests.push(url);
      if (url === manual.homeUrl) return '<script src="/oe_llm_doc/static/js/app.12345678.js"></script>';
      if (url === `${origin()}/oe_llm_doc/static/js/app.12345678.js`) return 'map={"v1.0.5###zh":"2ea47cf2"}';
      if (url === `${origin()}/oe_llm_doc/static/search_index.v1_0.5.zh.2ea47cf2.json`) {
        return JSON.stringify([{ title: "LLM 接口", routePath: "/oe_llm_doc/guide/api", content: "S600 LLM 接口说明" }]);
      }
      throw new Error(`Unexpected index request: ${url}`);
    };
    const docs = await loadRspressDocs(manual, http);
    expect(docs[0]?.text).toBe("S600 LLM 接口说明");
    expect(requests.at(-1)).toBe(`${origin()}/oe_llm_doc/static/search_index.v1_0.5.zh.2ea47cf2.json`);
  });

  it("keeps one version, and drops a retired numbered version when a newer one is published", () => {
    expect(currentRspressGroups([{ version: "v1.0.5", lang: "zh", hash: "2ea47cf2" }])).toHaveLength(1);
    expect(
      currentRspressGroups([
        { version: "", lang: "zh", hash: "a" },
        { version: "", lang: "en", hash: "b" },
      ]),
    ).toHaveLength(2);
    expect(
      currentRspressGroups([
        { version: "", lang: "zh", hash: "a" },
        { version: "latest", lang: "zh", hash: "b" },
      ]),
    ).toHaveLength(2);
    expect(
      currentRspressGroups([
        { version: "v1.0.5", lang: "zh", hash: "2ea47cf2" },
        { version: "v1.0.5", lang: "en", hash: "6495b737" },
        { version: "v2.0.0", lang: "zh", hash: "0c4d6b47" },
        { version: "v2.0.0", lang: "en", hash: "752b12cb" },
      ]).map((group) => `${group.version}:${group.lang}`),
    ).toEqual(["v2.0.0:zh", "v2.0.0:en"]);
  });

  it("keeps latest, numbered, and unversioned candidates when their default is unknown", async () => {
    const manual = resolveManual("oe-llm-s600")!;
    const requests: string[] = [];
    const indexes = new Map([
      ["search_index.latest.zh.aaaaaaaa.json", "/oe_llm_doc/guide/latest-only"],
      ["search_index.v1_0.5.zh.bbbbbbbb.json", "/oe_llm_doc/v1.0.5/guide/numbered-only"],
      ["search_index.zh.cccccccc.json", "/oe_llm_doc/guide/unversioned-only"],
      ["search_index.v2_0.0.zh.dddddddd.json", "/oe_llm_doc/v2.0.0/guide/numbered-only"],
    ]);
    const http = async (url: string) => {
      requests.push(url);
      if (url === manual.homeUrl) return '<script src="/oe_llm_doc/static/js/app.12345678.js"></script>';
      if (url.endsWith("/app.12345678.js")) {
        return 'map={"latest###zh":"aaaaaaaa","v1.0.5###zh":"bbbbbbbb","###zh":"cccccccc","v2.0.0###zh":"dddddddd"}';
      }
      const path = indexes.get(url.split("/").at(-1)!);
      if (path) return JSON.stringify([{ title: path, routePath: path, content: "Indexed text", lang: "zh" }]);
      throw new Error(`Unexpected index request: ${url}`);
    };

    const docs = await loadRspressDocs(manual, http);
    expect(docs.map((doc) => doc.url).sort()).toEqual(
      [...indexes.values()].map((path) => `${origin()}${path}`).sort(),
    );
    expect(requests.filter((url) => url.includes("search_index")).map((url) => url.split("/").at(-1)).sort())
      .toEqual([...indexes.keys()].sort());
  });

  it("does not fetch a retired Rspress version whose pages no longer exist", async () => {
    const manual = resolveManual("oe-llm-s600")!;
    const requests: string[] = [];
    const http = async (url: string) => {
      requests.push(url);
      if (url === manual.homeUrl) return '<script src="/oe_llm_doc/static/js/app.12345678.js"></script>';
      if (url.endsWith("/app.12345678.js")) {
        return 'map={"v1.0.5###zh":"2ea47cf2","v1.0.5###en":"6495b737","v2.0.0###zh":"0c4d6b47","v2.0.0###en":"752b12cb"}';
      }
      if (url.endsWith("/search_index.v2_0.0.zh.0c4d6b47.json")) {
        return JSON.stringify([
          {
            title: "ASR 推理示例",
            routePath: "/oe_llm_doc/guide/model_deployment/model_infer_sample/asr",
            content: "whisper 模型的音频处理窗口为 30s",
            lang: "zh",
          },
        ]);
      }
      if (url.endsWith("/search_index.v2_0.0.en.752b12cb.json")) return "[]";
      throw new Error(`Unexpected index request: ${url}`);
    };
    const docs = await loadRspressDocs(manual, http);
    expect(docs.some((doc) => doc.url.includes("/model_infer_sample/asr"))).toBe(true);
    expect(requests.some((url) => url.includes("v1_0.5"))).toBe(false);
    expect(requests.filter((url) => url.includes("search_index"))).toEqual([
      `${origin()}/oe_llm_doc/static/search_index.v2_0.0.zh.0c4d6b47.json`,
      `${origin()}/oe_llm_doc/static/search_index.v2_0.0.en.752b12cb.json`,
    ]);
  });
});

describe("retired routes inside one index", () => {
  it("reads the version segment directly under the manual's base path", () => {
    expect(routeVersion("/oe_s_doc", "/oe_s_doc/v3.7.0/guide/x")).toBe("v3.7.0");
    expect(routeVersion("/oe_s_doc", "https://developer.d-robotics.cc/oe_s_doc/v3.7.0/guide/x.html")).toBe("v3.7.0");
    expect(routeVersion("/oe_s_doc", "/oe_s_doc/guide/x")).toBeUndefined();
    expect(routeVersion("/oe_s_doc", "/oe_s_doc/latest/guide/x")).toBeUndefined();
    // Only the segment right under the base path counts as a version.
    expect(routeVersion("/oe_s_doc", "/oe_s_doc/guide/v3.7.0/x")).toBeUndefined();
    // A manual whose site moved keeps everything: the prefix no longer matches.
    expect(routeVersion("/oe_s_doc", "/oe_s_doc_new/v3.7.0/guide/x")).toBeUndefined();
  });

  it("keeps a versioned route only when its own group serves that version", () => {
    const unversioned = { version: "", lang: "zh", hash: "a" };
    const v2 = { version: "v2.0.0", lang: "zh", hash: "b" };
    expect(routeServedByGroup(unversioned, "/oe_s_doc", "/oe_s_doc/v3.7.0/guide/x")).toBe(false);
    expect(routeServedByGroup(unversioned, "/oe_s_doc", "/oe_s_doc/guide/x")).toBe(true);
    expect(routeServedByGroup(v2, "/oe_llm_doc", "/oe_llm_doc/v2.0.0/guide/x")).toBe(true);
    expect(routeServedByGroup(v2, "/oe_llm_doc", "/oe_llm_doc/v1.0.5/guide/x")).toBe(false);
  });

  it("drops a retired snapshot's pages and headings from an unversioned index", async () => {
    const manual = resolveManual("oe-s")!;
    const http = async (url: string) => {
      if (url === manual.homeUrl) return '<script src="/oe_s_doc/static/js/app.12345678.js"></script>';
      if (url.endsWith("/app.12345678.js")) return 'map={"###zh":"3e2be0d7"}';
      if (url.endsWith("/search_index.zh.3e2be0d7.json")) {
        return JSON.stringify([
          {
            title: "BEV多任务模型训练",
            routePath: "/oe_s_doc/guide/advanced_content/hat/examples/bev",
            content: "BEV 参考算法基于 Horizon Torch",
            lang: "zh",
            toc: [{ text: "训练流程", id: "训练流程" }],
          },
          {
            title: "AI Benchmark",
            routePath: "/oe_s_doc/v3.7.0/guide/ucp/runtime/ai_benchmark",
            content: "已退役快照里的页面",
            lang: "zh",
            toc: [{ text: "旧小节", id: "旧小节" }],
          },
        ]);
      }
      throw new Error(`Unexpected request: ${url}`);
    };

    const docs = await loadRspressDocs(manual, http);
    expect(docs.map((doc) => doc.url)).toEqual([
      "https://developer.d-robotics.cc/oe_s_doc/guide/advanced_content/hat/examples/bev",
      "https://developer.d-robotics.cc/oe_s_doc/guide/advanced_content/hat/examples/bev#训练流程",
    ]);
  });

  it("filters pages through the keep option", () => {
    const docs = compactRspressIndex(
      [
        { title: "live", routePath: "/oe_s_doc/guide/x", content: "a" },
        { title: "retired", routePath: "/oe_s_doc/v3.7.0/guide/x", content: "b" },
      ],
      "oe-s",
      { keep: (routePath) => !routePath.includes("/v3.7.0/") },
    );
    expect(docs.map((doc) => doc.title)).toEqual(["live"]);
  });
});

describe("compactRspressIndex", () => {
  const docs = compactRspressIndex(
    [
      {
        title: "BEV多任务模型训练",
        content: "BEV参考算法基于 Horizon Torch。量化后可以部署到板端。",
        routePath: "/oe_s_doc/guide/advanced_content/hat/examples/bev",
        lang: "zh",
        toc: [{ text: "训练流程", id: "训练流程", depth: 2 }],
      },
    ],
    "oe-s",
  );

  it("turns pages and headings into indexed docs with official URLs", () => {
    const page = docs.find((doc) => doc.kind === "page");
    expect(page?.title).toBe("BEV多任务模型训练");
    expect(page?.url).toBe(
      "https://developer.d-robotics.cc/oe_s_doc/guide/advanced_content/hat/examples/bev",
    );
    expect(page?.text).toContain("量化");
    expect(docs.some((doc) => doc.kind === "heading" && doc.title === "训练流程")).toBe(true);
  });

  it("lets body text match even when the title does not", () => {
    const hits = rankHits(docs, "量化", 5);
    expect(hits[0]?.url).toContain("/oe_s_doc/guide/advanced_content/hat/examples/bev");
  });

  it("adds .html to dotted routes whose clean URL the gateway cannot rewrite", () => {
    const dotted = compactRspressIndex(
      [
        {
          title: "Qwen2.5 模型性能 Benchmark",
          content: "测试条件 实测数据",
          routePath: "/oe_llm_s100p_doc/guide/benchmark/qwen2.5",
          lang: "zh",
          toc: [{ text: "测试条件", id: "测试条件", depth: 2 }],
        },
      ],
      "oe-llm-s100",
    );
    expect(dotted.find((doc) => doc.kind === "page")?.url).toBe(
      "https://developer.d-robotics.cc/oe_llm_s100p_doc/guide/benchmark/qwen2.5.html",
    );
    expect(dotted.find((doc) => doc.kind === "heading")?.url).toBe(
      "https://developer.d-robotics.cc/oe_llm_s100p_doc/guide/benchmark/qwen2.5.html#测试条件",
    );
  });
});

describe("dedupeLanguageCopies", () => {
  it("drops the English copy when the same page exists without /en/", () => {
    const docs = dedupeLanguageCopies([
      {
        manualId: "oe-s",
        title: "BEV",
        url: "https://developer.d-robotics.cc/oe_s_doc/guide/advanced_content/hat/examples/bev",
        kind: "page",
      },
      {
        manualId: "oe-s",
        title: "训练流程",
        url: "https://developer.d-robotics.cc/oe_s_doc/guide/advanced_content/hat/examples/bev#train",
        kind: "heading",
      },
      {
        manualId: "oe-s",
        title: "BEV",
        url: "https://developer.d-robotics.cc/oe_s_doc/en/guide/advanced_content/hat/examples/bev",
        kind: "page",
      },
      {
        manualId: "oe-s",
        title: "Training",
        url: "https://developer.d-robotics.cc/oe_s_doc/en/guide/advanced_content/hat/examples/bev#train",
        kind: "heading",
      },
      {
        manualId: "oe-s",
        title: "English only",
        url: "https://developer.d-robotics.cc/oe_s_doc/en/guide/only-en",
        kind: "page",
      },
    ]);
    const urls = docs.map((doc) => doc.url);
    expect(urls).toContain("https://developer.d-robotics.cc/oe_s_doc/guide/advanced_content/hat/examples/bev");
    expect(urls).toContain("https://developer.d-robotics.cc/oe_s_doc/guide/advanced_content/hat/examples/bev#train");
    expect(urls.some((url) => url.includes("/en/guide/advanced_content"))).toBe(false);
    expect(urls).toContain("https://developer.d-robotics.cc/oe_s_doc/en/guide/only-en");
  });
});

describe("normalizeDocPath", () => {
  it("treats .html, trailing slash, and absolute URLs as the same page", () => {
    expect(normalizeDocPath("https://developer.d-robotics.cc/oe_s_doc/guide/foo.html")).toBe(
      "/oe_s_doc/guide/foo",
    );
    expect(normalizeDocPath("/oe_s_doc/guide/foo/")).toBe("/oe_s_doc/guide/foo");
  });
});
