import { describe, expect, it, vi } from "vitest";
import { resolveManual } from "./catalog.js";
import * as indexStore from "./index-store.js";
import { getPage, listToc, loadIndexFromOrigin, searchDocs } from "./service.js";
import { fetchText, type HttpGet } from "./http.js";

const docusaurusIndex = JSON.stringify([
  {
    documents: [
      {
        t: "PoE 供电使用",
        u: "/rdk_x_doc/Advanced_development/hardware_development/rdk_x5/POE",
        b: ["7 进阶开发"],
      },
      {
        t: "WiFi 配置",
        u: "/rdk_x_doc/Quick_start/wifi",
        b: ["快速开始"],
      },
      {
        t: "WiFi 天线",
        u: "/rdk_x_doc/Quick_start/wifi-antenna",
        b: ["快速开始"],
      },
      {
        t: "WiFi 排障",
        u: "/rdk_x_doc/Quick_start/wifi-troubleshoot",
        b: ["快速开始"],
      },
    ],
  },
]);

const html = `
  <article class="theme-doc-markdown">
    <h1>PoE 供电使用</h1>
    <p>电压与功率因标准而异。</p>
  </article>
`;

const rspressHome = `
  <html>
    <head>
      <meta name="generator" content="Rspress v1.23.1" />
      <title>Rspress</title>
      <script src="/oe_s_doc/static/js/lib-react.abc.js"></script>
      <script src="/oe_s_doc/static/js/4778.hash.js"></script>
    </head>
    <body><div id="__rspress_root"></div></body>
  </html>
`;

const rspressBundle = `
  tn="search_index";
  var B={Z:{"###zh":"3e2be0d7","###en":"f110b174"}};
`;

const rspressZhIndex = JSON.stringify([
  {
    title: "BEV多任务模型训练",
    content: "BEV参考算法基于 Horizon Torch。量化后可以部署到板端。",
    routePath: "/oe_s_doc/guide/advanced_content/hat/examples/bev",
    lang: "zh",
    toc: [{ text: "训练流程", id: "训练流程", depth: 2 }],
  },
]);

const forumSearch = JSON.stringify({
  topics: [{ id: 33210, title: "RDK S100没有wifi", slug: "topic", tags: ["rdx-s100"] }],
  posts: [{ topic_id: 33210, username: "RiChouu", blurb: "rdk s100右上角设置无wifi图标，且搜索不到wifi设备。" }],
});

const forumTopic = JSON.stringify({
  id: 33210,
  title: "RDK S100没有wifi",
  slug: "topic",
  tags: ["rdx-s100"],
  post_stream: {
    posts: [{ post_number: 1, username: "RiChouu", cooked: "<p>右上角没有 wifi 图标。</p>" }],
  },
});

const boardDev = JSON.stringify({
  topic_list: {
    topics: [
      { id: 1, title: "关于“开发与问题”类别", slug: "topic", pinned: true },
      { id: 35610, title: "yolo模型量化精度问题", slug: "topic", tags: ["求助帖"] },
    ],
  },
});

const boardGeneral = JSON.stringify({
  topic_list: {
    topics: [
      { id: 2, title: "欢迎来到地瓜机器人社区！", slug: "topic", pinned: true },
      { id: 35500, title: "S100连接摄像头稳定掉线", slug: "topic", tags: ["rdx-s100"] },
    ],
  },
});

const http: HttpGet = async (url: string) => {
  if (url.includes("/search.json")) return forumSearch;
  if (url.includes("/c/kai-fa-yu-wen-ti/39/l/latest.json")) return boardDev;
  if (url.includes("/c/general/4/l/latest.json")) return boardGeneral;
  if (url.includes("/c/7/l/latest.json")) return boardDev;
  if (url.includes("/t/33210.json")) return forumTopic;
  if (url.endsWith("search-index.json")) return docusaurusIndex;
  if (url.includes("/POE")) return html;
  if (url.includes("/oe_s_doc/static/js/lib-react")) {
    throw new Error("vendor bundle should not be fetched");
  }
  if (url.includes("/oe_s_doc/static/js/4778.hash.js")) return rspressBundle;
  if (url.endsWith("/oe_s_doc/static/search_index.zh.3e2be0d7.json")) return rspressZhIndex;
  if (url.endsWith("/oe_s_doc/static/search_index.en.f110b174.json")) return "[]";
  if (url.includes("/oe_s_doc")) return rspressHome;
  throw new Error(`unexpected url ${url}`);
};

describe("page fallback", () => {
  it("ignores indexed error pages including their headings and navigation snippets", async () => {
    vi.stubEnv("RDK_DOCS_OFFLINE", "1");
    try {
      const url = "/tros_doc/apps/hobot_llamacpp";
      const indexed = await listToc({ manual: "tros" }, fetchText);
      expect(indexed.pages.some(p => p.title === "找不到页面")).toBe(false);
      expect((await getPage({ url }, fetchText)).content_source).toBe("unavailable");
      const result = await searchDocs({ query: "找不到页面", manual: "tros" }, fetchText);
      expect(result.hits.some(h => h.title.includes("我们找不到您要找的页面"))).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it.each([
    "/oe_x5_doc/cn/oe_mapper/source/appendix/dataset_link.html",
    "/oe_x3_doc/cn/oe_mapper/source/advanced_content/efficient_model_advice.html",
    "/sdk_doc/versions/latest/",
    "/tros_doc/",
  ])("does not present identifier lists or title-only entries as page evidence for %s", async url => {
    vi.stubEnv("RDK_DOCS_OFFLINE", "1");
    vi.stubEnv("RDK_DOCS_PREBUILT", "1");
    try {
      const page = await getPage({ url }, fetchText);
      expect(page.content_source).toBe("unavailable");
      expect(page.markdown).not.toMatch(/eval_object|align_shap|src_over|TROS 用户手册/);
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it("stops waiting on a slow interactive page only when it has matching evidence", async () => {
    const allow = vi.spyOn(indexStore, "prebuiltEnabled").mockReturnValue(true);
    vi.stubEnv("RDK_DOCS_FAIL_ON_STALE", "0");
    vi.useFakeTimers();
    try {
      const slow = vi.fn(() => new Promise<string>(resolve =>
        setTimeout(() => resolve("<article><p>online page</p></article>"), 6000)));
      const url = "/rdk_x_doc/Advanced_development/hardware_development/rdk_x5/POE";
      const fast = getPage({ url }, slow);
      const linear = getPage({ url, offset: 0 }, slow);
      const unknown = getPage({ url: "/rdk_x_doc/no-bundled-page" }, slow);
      await vi.advanceTimersByTimeAsync(2000);
      expect(await Promise.race([fast.then(r => r.content_source), Promise.resolve().then(() => "pending")])).toBe("search_index");
      await vi.advanceTimersByTimeAsync(4000);
      expect((await linear).content_source).toBe("html");
      expect((await unknown).content_source).toBe("html");
      expect(slow).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
      vi.unstubAllEnvs();
      allow.mockRestore();
    }
  });
  it("supports transient failures but preserves strict reads and client errors", async () => {
    const input = { url: "/rdk_x_doc/Advanced_development/hardware_development/rdk_x5/POE" };
    const allow = vi.spyOn(indexStore, "prebuiltEnabled").mockReturnValue(true);
    const failed = async () => { throw new Error("HTTP 503 for page"); };
    try {
      vi.stubEnv("RDK_DOCS_FAIL_ON_STALE", "0");
      const recovered = await getPage(input, failed);
      expect(recovered.content_source).toBe("search_index");
      expect(recovered.markdown).toContain("PoE Hat");
      await expect(getPage(input, async () => { throw new Error("HTTP 404 for page"); })).rejects.toThrow(/404/);
      vi.stubEnv("RDK_DOCS_FAIL_ON_STALE", "1");
      await expect(getPage(input, failed)).rejects.toThrow(/503/);
    } finally {
      allow.mockRestore();
      vi.unstubAllEnvs();
    }
  });
});

describe("searchDocs", () => {
  it("uses packaged evidence on a task timeout without caching it over a live read", async () => {
    const allow = vi.spyOn(indexStore, "prebuiltEnabled").mockReturnValue(true);
    let release!: (value: string) => void;
    const blocked = new Promise<string>(resolve => { release = resolve; });
    const read = vi.fn(async () => blocked);
    try {
      const task = await searchDocs({ query: "PoE", manual: "x5", indexTimeoutMs: 10 }, read);
      expect(task.hits[0]?.title).toMatch(/PoE/i);
      expect(task.warnings.join(" ")).toMatch(/rdk-x.*packaged snapshot.*timed out/);
      const ordinary = searchDocs({ query: "live", manual: "x5" }, read);
      release(JSON.stringify([{ documents: [{ t: "Live guide", u: "/rdk_x_doc/live" }] }]));
      expect((await ordinary).hits[0]?.title).toBe("Live guide");
      expect(read).toHaveBeenCalledTimes(1);
    } finally {
      allow.mockRestore();
      release("[]");
    }
  });

  it("keeps responsive manuals while a slow one misses its task budget", async () => {
    let release!: (value:string) => void;
    const blocked = new Promise<string>(resolve => { release = resolve; });
    let loads = 0;
    const mock: HttpGet = async url => {
      if (url.endsWith("/tros_doc/search-index.json")) { loads++; return blocked; }
      if (url.endsWith("/rdk_x_doc/search-index.json")) return docusaurusIndex;
      throw new Error("no fixture");
    };
    const safety = setTimeout(() => release("[]"), 200);
    try {
      const first = await searchDocs({ query: "X5 PoE", indexTimeoutMs: 10 }, mock);
      expect(first.hits[0]?.title).toContain("PoE");
      expect(first.warnings.join(" ")).toMatch(/tros.*timed out/);
      const ordinary = searchDocs({ query:"tros", manual:"tros" }, mock);
      release(JSON.stringify([{ documents: [{ t: "TROS guide", u: "/tros_doc/guide" }] }]));
      expect((await ordinary).hits[0]?.title).toBe("TROS guide");
      expect(loads).toBe(1);
    } finally {
      clearTimeout(safety);
      release("[]");
    }
  });

  it("does not let a fragment hide a documented error code in an FAQ answer", async () => {
    vi.stubEnv("RDK_DOCS_OFFLINE", "1");
    vi.stubEnv("RDK_DOCS_PREBUILT", "1");
    try {
      expect((await searchDocs({query:"NO_PUBKEY"}, fetchText)).hits[0]?.title).toMatch(/GPG/i);
      expect((await searchDocs({query:"X5 相机掉帧"}, fetchText)).hits[0]?.title).toMatch(/摄像头|相机|帧率/i);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("accepts command names that are ordinary JavaScript object properties", async () => {
    await expect(searchDocs({query:"constructor", manual:"rdk-x"}, http)).resolves.toHaveProperty("hits");
  });

  it("applies the board parameter before limiting results even when omitted from the query", async () => {
    const mock: HttpGet = async () => JSON.stringify([{documents: [
      { t: "HDMI", u: "/rdk_x_doc/rdk_x5/hdmi" },
      { t: "RDK X3 硬件接口 HDMI 使用", u: "/rdk_x_doc/rdk_x3/intro" },
    ]}]);
    const first = await searchDocs({query:"HDMI", board:"x3", limit:1, manual:"rdk-x"}, mock);
    expect(first.hits[0]?.board).toBe("x3");
    const otherOnly = await searchDocs({query:"网线供电", board:"x3", manual:"rdk-x"}, http);
    expect(otherOnly.hits.some(hit => hit.board === "x5")).toBe(false);
  });

  it("does not let a related overview or an alternate validate an unknown command", async () => {
    const result = await searchDocs({ query: "X5 PoE fake_shell", manual: "x5", altQueries: ["PoE"] }, http);
    expect(result.noGoodMatch).toBe(true);
    expect(result.matchQuality).toBe("weak");
  });

  it("shares one in-flight load and retries after a failed read", async () => {
    let loads = 0;
    const read: HttpGet = async () => {
      loads++;
      if (loads === 1) throw new Error("index unavailable");
      return docusaurusIndex;
    };
    const first = () => searchDocs({ query: "PoE", manual: "x5" }, read);
    const [left, right] = await Promise.all([first(), first()]);
    expect(loads).toBe(1);
    expect(left.warnings).toEqual(right.warnings);
    expect(left.warnings.join(" ")).toContain("index unavailable");
    expect((await first()).hits[0]?.title).toContain("PoE");
    expect(loads).toBe(2);
  });

  it("opens an indexed hardware page per board only on a general comparison", async () => {
    const demo = { t: "RDK X3 与 X5 的摄像头", u: "/rdk_x_doc/FAQ/camera" };
    const mock: HttpGet = async () => JSON.stringify([{ documents: [demo,
      { t: "硬件简介", u: "/rdk_x_doc/Quick_start/hardware_introduction/rdk_x3" },
      { t: "硬件简介", u: "/rdk_x_doc/Quick_start/hardware_introduction/rdk_x5" },
    ] }]);
    for (const query of ["X3 和 X5 的区别", "RDK X3 vs X5", "X3 跟 X5 硬件差很多吗"]) {
      const result = await searchDocs({ query, limit: 2, manual: "rdk-x" }, mock);
      expect(result.hits.map(h => h.board).sort()).toEqual(["x3", "x5"]);
      expect(result.hits.every(h => h.role === "official-start")).toBe(true);
    }
    const camera = await searchDocs({ query: "X3 与 X5 的摄像头有何区别", manual: "rdk-x" }, mock);
    expect(camera.hits[0]?.url).toContain("FAQ/camera");
    const partial = await searchDocs({ query: "X3 vs X5", limit: 1, manual: "rdk-x" }, mock);
    expect(partial.warnings.join(" ")).toContain("incomplete");
  });

  it("recognizes Ethernet power only when power is part of the request", async () => {
    for (const query of ["X5 能不能直接用网线供电", "可以通过网口取电吗", "power over ethernet"]) {
      const result = await searchDocs({ query, manual: "x5" }, http);
      expect(result.hits[0]?.role).toBe("official-start");
      expect(result.hits[0]?.title).toContain("PoE");
    }
    expect((await searchDocs({ query: "网线连接", manual: "x5" }, http)).hits[0]?.role).toBeUndefined();
  });

  it("reports one offline snapshot summary, including on subsequent cache hits", async () => {
    vi.stubEnv("RDK_DOCS_OFFLINE", "1");
    vi.stubEnv("RDK_DOCS_PREBUILT", "1");
    try {
      for (let i = 0; i < 2; i++) {
        const result = await searchDocs({ query: "x5 gpio" }, fetchText);
        expect(result.warnings.filter(w => w.includes("packaged snapshot"))).toHaveLength(1);
        expect(result.warnings.join(" ")).not.toContain("refused network fetch");
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("returns the current S600 Whisper page from the packaged offline index", async () => {
    vi.stubEnv("RDK_DOCS_OFFLINE", "1");
    vi.stubEnv("RDK_DOCS_PREBUILT", "1");
    try {
      const result = await searchDocs({ query: "S600 Whisper", manual: "oe-llm-s600", limit: 5 }, fetchText);
      expect(result.hits[0]?.url).toContain("/model_deployment/model_infer_sample/asr");
      expect(result.warnings.join(" ")).toContain("packaged snapshot");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("searches a docusaurus manual", async () => {
    const result = await searchDocs({ query: "PoE", manual: "x5", limit: 5 }, http);
    expect(result.hits[0]?.title).toMatch(/PoE/);
    expect(result.hits[0]?.url).toContain("developer.d-robotics.cc");
    expect(result.hits[0]?.role).toBe("official-start");
    expect(result.hits[0]?.url).toContain("/rdk_x5/POE");
    expect(result.warnings).toEqual([]);
  });

  it("promotes an official page only when that page is already indexed", async () => {
    const index = JSON.stringify([
      {
        documents: [
          { t: "5.1.3 源码安装", u: "/tros_doc/quick_start/cross_compile" },
          { t: "5.1.2 apt 安装与升级", u: "/tros_doc/quick_start/install_tros" },
        ],
      },
    ]);
    const mock: HttpGet = async (url) => {
      if (url.endsWith("/tros_doc/search-index.json")) return index;
      throw new Error(`unexpected url ${url}`);
    };
    const result = await searchDocs({ query: "安装 tros", manual: "tros", limit: 5 }, mock);
    expect(result.hits[0]?.role).toBe("official-start");
    expect(result.hits[0]?.url).toBe("https://developer.d-robotics.cc/tros_doc/quick_start/install_tros");
    expect(result.hits.some((hit) => hit.url.includes("cross_compile"))).toBe(true);
  });

  it("does not open an X5-only page first when the question names X3", async () => {
    const index = JSON.stringify([
      {
        documents: [
          {
            t: "PoE 供电使用",
            u: "/rdk_x_doc/Advanced_development/hardware_development/rdk_x5/POE",
          },
          {
            t: "RDK X3 硬件简介",
            u: "/rdk_x_doc/Quick_start/hardware_introduction/rdk_x3",
          },
        ],
      },
    ]);
    const mock: HttpGet = async (url) => {
      if (url.endsWith("/rdk_x_doc/search-index.json")) return index;
      throw new Error(`unexpected url ${url}`);
    };
    const result = await searchDocs({ query: "RDK X3 是否支持 PoE", manual: "rdk-x", limit: 5 }, mock);
    expect(result.hits[0]?.url).toContain("rdk_x3");
    expect(result.hits[0]?.url.toLowerCase()).not.toContain("/poe");
    expect(result.hits.some((hit) => hit.url.includes("/rdk_x5/POE"))).toBe(true);
  });

  it("returns the whole page when a full read lands on an empty anchor", async () => {
    const memory = `
      <article class="theme-doc-markdown">
        <h1>Linux 系统内存使用情况</h1>
        <p>DDR 内存范围如下，可以调整。</p>
        <h2>ION 内存</h2>
        <h2>其他</h2>
        <p>其他说明。</p>
      </article>
    `;
    const mock: HttpGet = async (url) => {
      if (url.includes("/memory")) return memory;
      throw new Error(`unexpected url ${url}`);
    };
    const page = await getPage(
      {
        url: "https://developer.d-robotics.cc/rdk_x_doc/Advanced_development/linux_development/driver_development_x5/memory#ion-内存",
        full: true,
      },
      mock,
    );
    expect(page.markdown).toContain("DDR 内存范围如下");
  });

  it("ranks the indexed page that contains the query terms", async () => {
    const result = await searchDocs({ query: "S100 烧录镜像", manual: "s100" }, http);
    expect(result.hits[0]?.role).not.toBe("official-start");
    expect(result.hits.every((hit) => hit.manual === "rdk-s" || hit.manual === "xburn" || hit.manual === "rdk-studio")).toBe(
      true,
    );
  });

  it("discovers the Rspress search_index for S 系列 OE", async () => {
    const result = await searchDocs({ query: "量化", manual: "oe-s", source: "docs" }, http);
    expect(result.hits[0]?.title).toMatch(/BEV/);
    expect(result.hits[0]?.url).toContain("/oe_s_doc/guide/advanced_content/hat/examples/bev");
    expect(result.warnings).toEqual([]);
  });

  it("searches the official forum when asked", async () => {
    const result = await searchDocs({ query: "S100 wifi", manual: "forum" }, http);
    expect(result.hits[0]?.source).toBe("forum");
    expect(result.hits[0]?.url).toBe("https://forum.d-robotics.cc/t/topic/33210");
    expect(result.hits[0]?.title).toMatch(/wifi/i);
  });

  it("keeps ordinary search on manuals only", async () => {
    const result = await searchDocs({ query: "wifi", limit: 5 }, http);
    expect(result.hits.length).toBeGreaterThan(0);
    expect(result.hits.every((hit) => hit.source === "docs")).toBe(true);
  });

  it("mixes official docs and forum hits only when source=all", async () => {
    const result = await searchDocs({ query: "wifi", limit: 5, source: "all" }, http);
    const docs = result.hits.filter((hit) => hit.source === "docs");
    const forum = result.hits.filter((hit) => hit.source === "forum");
    expect(result.hits[0]?.source).toBe("docs");
    expect(docs.length).toBeGreaterThanOrEqual(3);
    expect(forum.length).toBeGreaterThan(0);
    expect(docs.length).toBeGreaterThan(forum.length);
  });

  it("matches a search that omits alt queries, including an empty list", async () => {
    const plain = await searchDocs({ query: "PoE", manual: "x5", limit: 5 }, http);
    const empty = await searchDocs({ query: "PoE", manual: "x5", limit: 5, altQueries: ["", "  "] }, http);
    expect(JSON.stringify(empty)).toBe(JSON.stringify(plain));
  });

  it("drops an alt query longer than 300 characters and still searches", async () => {
    const plain = await searchDocs({ query: "PoE", manual: "x5", limit: 5 }, http);
    const dropped = await searchDocs({ query: "PoE", manual: "x5", limit: 5, altQueries: ["a".repeat(301)] }, http);
    expect(dropped.warnings.some((warning) => /300/.test(warning))).toBe(true);
    expect(dropped.hits.map((hit) => hit.url)).toEqual(plain.hits.map((hit) => hit.url));
    const kept = await searchDocs(
      { query: "PoE", manual: "x5", limit: 5, altQueries: ["a".repeat(301), "WiFi 天线"] },
      http,
    );
    expect(kept.warnings.some((warning) => /300/.test(warning))).toBe(true);
    expect(kept.hits.some((hit) => hit.url.includes("wifi-antenna"))).toBe(true);
  });

  it("merges an alternate query into the same hit list", async () => {
    const fused = await searchDocs(
      { query: "PoE", manual: "x5", limit: 5, altQueries: ["WiFi 天线"] },
      http,
    );
    const urls = fused.hits.map((hit) => hit.url);
    expect(urls.some((url) => url.includes("/POE"))).toBe(true);
    expect(urls.some((url) => url.includes("wifi-antenna"))).toBe(true);
  });

  it("stays inside one manual when the caller names it", async () => {
    const result = await searchDocs({ query: "wifi", manual: "x5", limit: 5 }, http);
    expect(result.hits.length).toBeGreaterThan(0);
    expect(result.hits.every((hit) => hit.source === "docs")).toBe(true);
    expect(result.hits.every((hit) => hit.manual === "rdk-x")).toBe(true);
  });

  it("still finds board latest topics when Discourse search is empty", async () => {
    const emptySearch: HttpGet = async (url) => {
      if (url.includes("/search.json")) return JSON.stringify({ topics: [], posts: [] });
      return http(url);
    };
    const result = await searchDocs({ query: "量化", manual: "forum" }, emptySearch);
    expect(result.hits[0]?.url).toBe("https://forum.d-robotics.cc/t/topic/35610");
  });

  it("keeps requested-board and shared camera evidence with BM25", async () => {
    const mixedIndex = JSON.stringify([
      {
        documents: [
          {
            t: "RDK X5 USB 摄像头配置",
            u: "/rdk_x_doc/Advanced_development/rdk_x5/camera/usb_camera",
          },
          {
            t: "RDK X3 摄像头接入",
            u: "/rdk_x_doc/Basic_Application/rdk_x3/camera",
          },
          {
            t: "摄像头通用排障",
            u: "/rdk_x_doc/Basic_Application/camera/troubleshooting",
          },
        ],
      },
    ]);
    const mock: HttpGet = async (url) => {
      if (url.endsWith("/rdk_x_doc/search-index.json")) return mixedIndex;
      throw new Error(`unexpected url ${url}`);
    };

    const result = await searchDocs({ query: "X3 摄像头", manual: "rdk-x", limit: 10 }, mock);
    expect(result.hits.some((hit) => hit.url.includes("rdk_x3"))).toBe(true);
    expect(result.hits.some((hit) => hit.url.includes("camera/troubleshooting"))).toBe(true);
  });

  it("does not re-inject an S600 official route after filtering an X3 case search", async () => {
    const x3Cases = JSON.stringify([
      {
        documents: [
          {
            t: "RDK X3 应用案例",
            u: "/rdk_x_doc/Basic_Application/rdk_x3/case",
          },
          {
            t: "应用案例通用说明",
            u: "/rdk_x_doc/Basic_Application/case/overview",
          },
        ],
      },
    ]);
    const mock: HttpGet = async (url) => {
      if (url.endsWith("/rdk_x_doc/search-index.json")) return x3Cases;
      if (url.endsWith("search-index.json")) return "[]";
      throw new Error(`unavailable ${url}`);
    };

    const result = await searchDocs({ query: "X3 案例", limit: 10 }, mock);
    expect(result.hits.some((hit) => hit.url.includes("/rdk_x_doc/Basic_Application/case/overview"))).toBe(true);
    expect(result.hits.some((hit) => hit.url.includes("/case_doc/case"))).toBe(false);
    expect(result.hits.some((hit) => hit.role === "official-start" && hit.manual === "case-s600")).toBe(false);
  });

  it("uses an explicit board alias as scope even when the query omits the board", async () => {
    const mixedIndex = JSON.stringify([
      {
        documents: [
          {
            t: "RDK X5 摄像头配置",
            u: "/rdk_x_doc/Advanced_development/rdk_x5/camera",
          },
          {
            t: "RDK X3 摄像头接入",
            u: "/rdk_x_doc/Basic_Application/rdk_x3/camera",
          },
          {
            t: "摄像头通用排障",
            u: "/rdk_x_doc/Basic_Application/camera/troubleshooting",
          },
        ],
      },
    ]);
    const mock: HttpGet = async (url) => {
      if (url.endsWith("/rdk_x_doc/search-index.json")) return mixedIndex;
      throw new Error(`unexpected url ${url}`);
    };

    const result = await searchDocs({ query: "摄像头", manual: "x3", limit: 10 }, mock);
    expect(result.hits.some((hit) => hit.url.includes("rdk_x3"))).toBe(true);
    expect(result.hits.some((hit) => hit.url.includes("camera/troubleshooting"))).toBe(true);
  });

  it("rejects a query board that conflicts with an explicit board alias", async () => {
    const never: HttpGet = async (url) => {
      throw new Error(`should not fetch ${url}`);
    };
    await expect(searchDocs({ query: "X5 摄像头", manual: "x3" }, never)).rejects.toThrow(
      /board conflict.*x3.*x5/i,
    );
  });
});

describe("listToc", () => {
  it("lists page titles from the docusaurus page shard", async () => {
    const toc = await listToc({ manual: "rdk-x" }, http);
    expect(toc.pages[0]?.title).toBe("PoE 供电使用");
  });

  it("lists Rspress OE-S pages from the discovered index", async () => {
    const toc = await listToc({ manual: "oe-s" }, http);
    expect(toc.pages.map((page) => page.title)).toContain("BEV多任务模型训练");
  });

  it("lists recent topics from 开发与问题 and 通用", async () => {
    const toc = await listToc({ manual: "forum" }, http);
    expect(toc.pages.map((page) => page.title)).toEqual([
      "yolo模型量化精度问题",
      "S100连接摄像头稳定掉线",
    ]);
    expect(toc.pages[0]?.breadcrumbs).toContain("开发与问题");
    expect(toc.pages[1]?.breadcrumbs).toContain("通用");
  });
});

describe("getPage", () => {
  it("returns relevant sections by default and the whole page when full is set", async () => {
    const filler = (label: string) => `<h2>${label}</h2><p>${"甲".repeat(2500)}</p>`;
    const html = `<html><body><article class="theme-doc-markdown"><h1>手册</h1>${filler("开头")}${filler("接口")}${filler("网络")}<h2>烧录步骤</h2><p>烧录镜像的命令写在这一节。</p>${filler("结尾")}</article></body></html>`;
    const url = "https://developer.d-robotics.cc/rdk_x_doc/FAQ/hardware_and_system";
    const mock: HttpGet = async (requested) => {
      if (requested.startsWith(url)) return html;
      throw new Error(`unexpected url ${requested}`);
    };
    const brief = await getPage({ url, maxChars: 40000 }, mock);
    expect(brief.markdown.length).toBeGreaterThan(6000);
    expect(brief.markdown.length).toBeLessThanOrEqual(40000);
    expect(brief.markdown).toContain(`Source: ${url}`);
    expect(brief.markdown).toContain("烧录镜像");

    const capped = await getPage({ url }, mock);
    expect(capped.markdown.length).toBeLessThanOrEqual(6000);
    expect(capped.markdown).toContain(`Source: ${url}`);
    expect(capped.markdown).toContain("## 开头");
    expect(capped.markdown).not.toContain("烧录镜像");
    expect(capped.markdown).toContain("… omitted sections:");
    expect(capped.truncated).toBe(true);

    const asked = await getPage({ url, query: "烧录镜像", maxChars: 40000 }, mock);
    expect(asked.markdown).toContain("烧录镜像");
    expect(asked.markdown).toContain(`Source: ${url}`);
    expect(asked.sectionMatched).toBe(true);
    expect(asked.markdown).toContain("… omitted sections:");

    const focused = await getPage({ url, query: "烧录镜像" }, mock);
    expect(focused.markdown).toContain("烧录镜像");
    expect(focused.markdown).not.toContain("甲".repeat(20));
    expect(focused.sectionMatched).toBe(true);
    const focusedBody = focused.markdown.split("… omitted sections:")[0] ?? focused.markdown;
    expect(focusedBody.length).toBeLessThanOrEqual(2000);

    const anchored = await getPage({ url: `${url}#烧录步骤` }, mock);
    expect(anchored.markdown).toContain("烧录镜像");
    expect(anchored.markdown).not.toContain("甲".repeat(20));
    expect((anchored.markdown.split("… omitted sections:")[0] ?? anchored.markdown).length).toBeLessThanOrEqual(2000);

    const whole = await getPage({ url, full: true }, mock);
    expect(whole.markdown.length).toBeGreaterThan(6000);
    expect(whole.markdown).toContain("烧录镜像");
    expect(whole.markdown).toContain("甲");
  });

  it("keeps a long page body when the omitted-section list would otherwise fill the cap", async () => {
    const sections = Array.from(
      { length: 70 },
      (_, index) => `<h2>步骤${String(index).padStart(3, "0")} ${"说明".repeat(8)}</h2><p>${"甲".repeat(180)}</p>`,
    ).join("");
    const html = `<html><body><article class="theme-doc-markdown"><h1>手册</h1>${sections}</article></body></html>`;
    const url = "https://developer.d-robotics.cc/oe_x5_doc/cn/oe_mapper/source/ptq/ptq_process.html";
    const mock: HttpGet = async (requested) => {
      if (requested.startsWith(url)) return html;
      throw new Error(`unexpected url ${requested}`);
    };
    const page = await getPage({ url, maxChars: 6000 }, mock);
    const at = page.markdown.indexOf("… omitted sections:");
    expect(at).toBeGreaterThan(5000);
    expect(page.markdown.slice(at).length).toBeLessThanOrEqual(800);
    expect(page.markdown.slice(at)).toMatch(/…and \d+ more/);
    expect(page.markdown.slice(0, at)).toContain("步骤000");
    expect(page.markdown.slice(0, at)).not.toContain("步骤060");
  });

  it("returns markdown for an allowed documentation URL", async () => {
    const page = await getPage(
      { url: "https://developer.d-robotics.cc/rdk_x_doc/Advanced_development/hardware_development/rdk_x5/POE" },
      http,
    );
    expect(page.title).toBe("PoE 供电使用");
    expect(page.markdown).toContain("电压与功率");
    expect(page.content_source).toBe("html");
    expect(page.content_hash).toMatch(/^[a-f0-9]{64}$/);
    expect(page.next_offset).toBeNull();
  });

  it("reads Rspress CSR pages from the search index instead of the empty shell", async () => {
    const page = await getPage(
      { url: "https://developer.d-robotics.cc/oe_s_doc/guide/advanced_content/hat/examples/bev" },
      http,
    );
    expect(page.title).toBe("BEV多任务模型训练");
    expect(page.markdown).toContain("Horizon Torch");
    expect(page.content_source).toBe("search_index");
  });

  it("renders a Discourse topic from the forum JSON API", async () => {
    const page = await getPage({ url: "https://forum.d-robotics.cc/t/topic/33210" }, http);
    expect(page.title).toBe("RDK S100没有wifi");
    expect(page.content_source).toBe("forum");
    expect(page.markdown).toContain("@RiChouu");
    expect(page.markdown).toContain("wifi");
  });

  it("lists recent topics when given a forum category URL", async () => {
    const page = await getPage(
      { url: "https://forum.d-robotics.cc/c/39-category/yykf/7" },
      http,
    );
    expect(page.title).toBe("应用开发");
    expect(page.markdown).toContain("yolo模型量化精度问题");
    expect(page.markdown).toContain("https://forum.d-robotics.cc/t/topic/35610");
  });

  const x3HardwareUrl =
    "https://developer.d-robotics.cc/rdk_x_doc/Quick_start/hardware_introduction/rdk_x3";
  const retiredX3HardwareUrl =
    "https://developer.d-robotics.cc/rdk_doc/Quick_start/hardware_introduction/rdk_x3";
  const x3ShellHtml = `
    <html>
      <head><title>RDK X3/X5 DOC</title></head>
      <body><article class="theme-doc-markdown"></article></body>
    </html>
  `;
  const x3IndexWithSnippet = JSON.stringify([
    { documents: [{ u: "/rdk_x_doc/Quick_start/hardware_introduction/rdk_x3" }] },
    {
      documents: [
        {
          t: "开发板提供一路 USB 3.0 Type A 接口。",
          s: "USB 接口",
          u: "/rdk_x_doc/Quick_start/hardware_introduction/rdk_x3",
        },
      ],
    },
  ]);
  const x3IndexWithoutSnippet = JSON.stringify([
    {
      documents: [
        {
          t: "PoE 供电使用",
          u: "/rdk_x_doc/Advanced_development/hardware_development/rdk_x5/POE",
        },
      ],
    },
  ]);

  it("restores X3 hardware intro text from the search index when the live page is a shell", async () => {
    const mock: HttpGet = async (url) => {
      if (url.endsWith("/rdk_x_doc/search-index.json")) return x3IndexWithSnippet;
      if (url === x3HardwareUrl || url === `${x3HardwareUrl}/`) return x3ShellHtml;
      throw new Error(`unexpected url ${url}`);
    };
    const page = await getPage({ url: x3HardwareUrl }, mock);
    expect(page.markdown).toContain("开发板提供一路 USB 3.0 Type A 接口。");
    expect(page.title.length).toBeGreaterThan(0);
  });

  it("labels a Docusaurus shell when the index has no snippet for that URL", async () => {
    const mock: HttpGet = async (url) => {
      if (url.endsWith("/rdk_x_doc/search-index.json")) return x3IndexWithoutSnippet;
      if (url === x3HardwareUrl || url === `${x3HardwareUrl}/`) return x3ShellHtml;
      throw new Error(`unexpected url ${url}`);
    };
    const page = await getPage({ url: x3HardwareUrl }, mock);
    expect(page.markdown).toContain("这是现网空壳页");
    expect(page.markdown).toContain(x3HardwareUrl);
    expect(page.markdown.length).toBeGreaterThan(0);
  });

  it("restores S100 kit text from the search index when the live page is an S-series shell", async () => {
    const s100KitUrl =
      "https://developer.d-robotics.cc/rdk_s_doc/01_Quick_start/01_hardware_introduction/01_rdk_s100/01_rdk_s100_kit";
    const s100ShellHtml = `
      <html>
        <head><title>RDK S100/S600 DOC</title></head>
        <body><div id="__docusaurus"></div></body>
      </html>
    `;
    const s100Index = JSON.stringify([
      { documents: [{ u: "/rdk_s_doc/01_Quick_start/01_hardware_introduction/01_rdk_s100/01_rdk_s100_kit" }] },
      {
        documents: [
          {
            t: "S100 提供 80 TOPS 算力和 4 个 USB 3.0 接口。",
            s: "接口",
            u: "/rdk_s_doc/01_Quick_start/01_hardware_introduction/01_rdk_s100/01_rdk_s100_kit",
          },
        ],
      },
    ]);
    const mock: HttpGet = async (url) => {
      if (url.endsWith("/rdk_s_doc/search-index.json")) return s100Index;
      if (url === s100KitUrl || url === `${s100KitUrl}/`) return s100ShellHtml;
      throw new Error(`unexpected url ${url}`);
    };
    const page = await getPage({ url: s100KitUrl }, mock);
    expect(page.markdown).toContain("80 TOPS");
    expect(page.title.length).toBeGreaterThan(0);
  });

  it("rewrites retired /rdk_doc/ urls onto /rdk_x_doc/ before fetching", async () => {
    const requested: string[] = [];
    const mock: HttpGet = async (url) => {
      requested.push(url);
      if (url.endsWith("/rdk_x_doc/search-index.json")) return x3IndexWithSnippet;
      if (url.includes("/rdk_x_doc/Quick_start/hardware_introduction/rdk_x3")) return x3ShellHtml;
      throw new Error(`unexpected url ${url}`);
    };
    await getPage({ url: retiredX3HardwareUrl }, mock);
    expect(requested.some((url) => url.includes("/rdk_x_doc/Quick_start/hardware_introduction/rdk_x3"))).toBe(
      true,
    );
    expect(requested.some((url) => url.includes("/rdk_doc/"))).toBe(false);
  });

  it("marks a nonempty Rspress loading shell unavailable when index recovery fails", async () => {
    const url = "https://developer.d-robotics.cc/oe_s_doc/guide/missing";
    const loadingShell = `
      <html>
        <head><meta name="generator" content="Rspress v1.23.1" /></head>
        <body><div id="__rspress_root">Loading...</div></body>
      </html>
    `;
    const mock: HttpGet = async (requested) => {
      if (requested === url || requested === `${url}/`) return loadingShell;
      throw new Error(`index unavailable ${requested}`);
    };

    const page = await getPage({ url }, mock);
    expect(page.content_source).toBe("unavailable");
    expect(page.markdown).toContain("这是现网空壳页");
    expect(page.markdown).not.toContain("Loading...");
    expect(page.evidence_notes.join(" ")).toMatch(/no page body/i);
  });

  it("returns hash-guarded page windows that reassemble without truncation markers", async () => {
    const first = await getPage(
      {
        url: "https://developer.d-robotics.cc/rdk_x_doc/Advanced_development/hardware_development/rdk_x5/POE",
        maxChars: 12,
        offset: 0,
      },
      http,
    );
    expect(first.truncated).toBe(true);
    expect(first.next_offset).toBe(12);
    expect(first.markdown).not.toContain("[truncated]");

    const second = await getPage(
      {
        url: first.url,
        offset: first.next_offset ?? 0,
        maxChars: 1000,
        expected_content_hash: first.content_hash,
      },
      http,
    );
    expect(first.markdown + second.markdown).toContain("电压与功率因标准而异。");
    expect(second.content_hash).toBe(first.content_hash);
    expect(second.offset).toBe(12);
    expect(second.next_offset).toBeNull();
  });

  it("rejects page continuation when the fetched body changed", async () => {
    let body = html;
    const changing: HttpGet = async (url) => {
      if (url.includes("/POE")) return body;
      throw new Error(`unexpected url ${url}`);
    };
    const first = await getPage(
      {
        url: "https://developer.d-robotics.cc/rdk_x_doc/Advanced_development/hardware_development/rdk_x5/POE",
        maxChars: 12,
        offset: 0,
      },
      changing,
    );
    body = html.replace("电压与功率因标准而异。", "页面内容已更新。");

    await expect(
      getPage(
        {
          url: first.url,
          offset: first.next_offset ?? 0,
          maxChars: 12,
          expected_content_hash: first.content_hash,
        },
        changing,
      ),
    ).rejects.toThrow(/content.*changed/i);
  });
});

describe("loadIndexFromOrigin", () => {
  const ultraIndex = JSON.stringify([
    {
      documents: [
        { t: "安装", u: "/rdk_doc/Quick_start/install_os/rdk_ultra" },
      ],
    },
  ]);

  it("dedupes Ultra at query time and fetches page bodies only when building", async () => {
    const ultra = resolveManual("ultra");
    expect(ultra?.expandBodies).toBe(true);
    const seen: string[] = [];
    const http: HttpGet = async (url) => {
      seen.push(url);
      if (url.endsWith("/rdk_doc/search-index.json")) return ultraIndex;
      return `<html><body><article class="theme-doc-markdown"><h1>安装</h1><p>${"供电与烧录步骤。".repeat(40)}</p></article></body></html>`;
    };
    const queried = await loadIndexFromOrigin(ultra!, http);
    expect(seen.every((url) => url.endsWith("/rdk_doc/search-index.json"))).toBe(true);
    expect(queried.some((doc) => doc.kind === "page")).toBe(true);
    seen.length = 0;
    const built = await loadIndexFromOrigin(ultra!, http, { fillBodies: true });
    expect(seen.some((url) => url.endsWith("/rdk_ultra/"))).toBe(true);
    const page = built.find((doc) => doc.kind === "page");
    expect(page?.text ?? "").toContain("供电与烧录步骤");
  });
});

describe("migrated OE LLM pages", () => {
  it("recovers a legacy S600 URL from the current site's index", async () => {
    const base = "https://developer.d-robotics.cc/oe_llm_doc";
    const shell = '<meta name="generator" content="Rspress v1.23.1"><div id="__rspress_root"></div>';
    const mock: HttpGet = async url => {
      if (url === `${base}/guide/api`) return shell;
      if (url === `${base}/index.html`) return shell + '<script src="/oe_llm_doc/static/js/app.12345678.js"></script>';
      if (url === `${base}/static/js/app.12345678.js`) return 'map={"###zh":"abcdef12"}';
      if (url === `${base}/static/search_index.zh.abcdef12.json`) {
        return JSON.stringify([{ title: "LLM 接口", routePath: "/oe_llm_doc/guide/api", content: "S600 LLM 接口说明" }]);
      }
      throw new Error(`Unexpected page request: ${url}`);
    };
    const page = await getPage({url:"https://developer.d-robotics.cc/oe_llm_s600_doc/guide/api"}, mock);
    expect(page.url).toBe(`${base}/guide/api`);
    expect(page.markdown).toContain("S600 LLM 接口说明");
  });
});
