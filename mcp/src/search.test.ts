import { describe, expect, it } from "vitest";
import { compactDocusaurusIndex } from "./docusaurus.js";
import { compactSphinxIndex } from "./sphinx.js";
import { fusePageHits, groupHits, matchQuality, normalizeAltQueries, rankHits } from "./search.js";
import type { IndexedDoc, SearchHit } from "./types.js";

const docusaurusFixture = [
  {
    documents: [
      {
        i: 8,
        t: "PoE 供电使用",
        u: "/rdk_x_doc/Advanced_development/hardware_development/rdk_x5/POE",
        b: ["7 进阶开发", "7.1 RDK X5硬件说明"],
      },
      {
        i: 20,
        t: "系统烧录",
        u: "/rdk_x_doc/Quick_start/flash",
        b: ["1 快速开始"],
      },
    ],
  },
  {
    documents: [
      {
        i: 10,
        t: "协议简介",
        u: "/rdk_x_doc/Advanced_development/hardware_development/rdk_x5/POE",
        h: "#协议简介",
        p: 8,
      },
    ],
  },
  {
    documents: [
      {
        i: 8,
        t: "目前查阅到 PoE 有多种标准，每个标准的电压，功率都不相同。",
        s: "PoE 供电使用",
        u: "/rdk_x_doc/Advanced_development/hardware_development/rdk_x5/POE",
        p: 8,
      },
    ],
  },
];

const sphinxFixture = `Search.setIndex({"docnames":["index","linux_development/board_bring_up"],"filenames":["index.rst","linux_development/board_bring_up.rst"],"titles":{"index":"X5 SDK","linux_development/board_bring_up":"Board bring up"},"terms":{},"titleterms":{}});`;

describe("docusaurus index", () => {
  it("compacts pages, headings, and snippets into searchable docs", () => {
    const docs = compactDocusaurusIndex(docusaurusFixture, "rdk-x");
    expect(docs.some((d) => d.title === "PoE 供电使用" && d.kind === "page")).toBe(true);
    expect(docs.some((d) => d.title === "协议简介" && d.kind === "heading")).toBe(true);
    expect(docs.some((d) => d.snippet?.includes("多种标准"))).toBe(true);
  });

  it("merges answer chunks under one FAQ question", () => {
    const raw = [
      {
        documents: [
          {
            t: "8.1 硬件、系统与环境配置",
            u: "/rdk_x_doc/FAQ/hardware_and_system",
            b: ["FAQ"],
          },
        ],
      },
      {
        documents: [
          {
            t: "Q5: RDK X3 的调试串口线如何正确连接?",
            u: "/rdk_x_doc/FAQ/hardware_and_system",
            h: "#q5",
          },
        ],
      },
      {
        documents: [
          {
            s: "Q5: RDK X3 的调试串口线如何正确连接?",
            t: "连接到 DEBUG 串口，TX 接 RX。",
            u: "/rdk_x_doc/FAQ/hardware_and_system",
            h: "#q5",
          },
          {
            s: "Q5: RDK X3 的调试串口线如何正确连接?",
            t: "再用 USB 转串口模块接到电脑。",
            u: "/rdk_x_doc/FAQ/hardware_and_system",
            h: "#q5",
          },
        ],
      },
    ];
    const docs = compactDocusaurusIndex(raw, "rdk-x");
    const questions = docs.filter((doc) => doc.kind === "heading" && doc.url.includes("#q5"));
    expect(questions).toHaveLength(1);
    expect(questions[0]?.title).toContain("调试串口");
    expect(questions[0]?.answer).toContain("TX 接 RX");
    expect(questions[0]?.answer).toContain("USB 转串口");
    expect(questions[0]?.text ?? "").not.toContain("TX 接 RX");
  });

  it("keeps untitled page urls and copies snippet text onto the page", () => {
    const raw = [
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
    ];
    const docs = compactDocusaurusIndex(raw, "rdk-x");
    const page = docs.find((d) => d.kind === "page" && d.url.includes("rdk_x3"));
    expect(page).toBeTruthy();
    expect(page?.title.length).toBeGreaterThan(0);
    expect(page?.text).toContain("USB 3.0");
    const headingOrSnippet = docs.find((d) => d.url.includes("rdk_x3") && d.kind !== "page");
    expect(headingOrSnippet?.snippet || headingOrSnippet?.text).toBeTruthy();
  });
});

describe("sphinx index", () => {
  it("reads docnames and titles from Search.setIndex", () => {
    const docs = compactSphinxIndex(sphinxFixture, "x5-sdk", "/x5_sdk_doc");
    expect(docs.map((d) => d.title)).toEqual(
      expect.arrayContaining(["X5 SDK", "Board bring up"]),
    );
    expect(docs.find((d) => d.title === "Board bring up")?.url).toBe(
      "https://developer.d-robotics.cc/x5_sdk_doc/linux_development/board_bring_up.html",
    );
  });
});

describe("rankHits", () => {
  const docs: IndexedDoc[] = compactDocusaurusIndex(docusaurusFixture, "rdk-x");

  it("ranks title matches above unrelated pages and dedupes by url", () => {
    const hits = rankHits(docs, "PoE", 5);
    expect(hits[0]?.title).toMatch(/PoE/);
    expect(hits[0]?.url).toContain("/rdk_x_doc/");
    expect(hits.filter((h) => h.url.includes("/POE")).length).toBe(1);
  });

  it("understands a full Chinese sentence without spaces", () => {
    const hits = rankHits(
      [
        {
          manualId: "rdk-x",
          title: "示例概述",
          url: "https://developer.d-robotics.cc/rdk_x_doc/Basic_Application/overview",
          kind: "page",
        },
        {
          manualId: "rdk-x",
          title: "Q40: 如何扩展 swap 交换内存？",
          url: "https://developer.d-robotics.cc/rdk_x_doc/FAQ/hardware_and_system",
          kind: "heading",
          text: "通过 swapfile 扩大交换内存",
        },
      ],
      "怎么扩大swap内存",
      5,
    );
    expect(hits[0]?.url).toContain("FAQ/hardware_and_system");
  });

  it("does not let short ascii tokens match inside longer words", () => {
    const hits = rankHits(
      [
        {
          manualId: "rdk-x",
          title: "zip",
          url: "https://developer.d-robotics.cc/rdk_x_doc/Appendix/linux-command-manual/cmd_zip",
          kind: "page",
        },
        {
          manualId: "rdk-x",
          title: "ip",
          url: "https://developer.d-robotics.cc/rdk_x_doc/Appendix/linux-command-manual/cmd_ip",
          kind: "page",
        },
      ],
      "怎么查看板子的IP地址",
      5,
    );
    expect(hits[0]?.url).toContain("cmd_ip");
    expect(hits.some((h) => h.url.includes("cmd_zip"))).toBe(false);
  });

  it("does not match bin inside Binocular", () => {
    const hits = rankHits(
      [
        {
          manualId: "oe-s",
          title: "Binocular depth estimation",
          url: "https://developer.d-robotics.cc/oe_s_doc/en/guide/model_zoo",
          kind: "page",
        },
        {
          manualId: "oe-x5",
          title: "模型转换：编译生成 bin 模型",
          url: "https://developer.d-robotics.cc/oe_x5_doc/cn/ptq/quantize_compile.html",
          kind: "page",
        },
      ],
      "怎么把pt模型转成bin模型",
      5,
    );
    expect(hits[0]?.url).toContain("quantize_compile");
    expect(hits.some((h) => h.url.includes("model_zoo"))).toBe(false);
  });

  it("ignores question filler words like 怎么 / 如何", () => {
    const hits = rankHits(
      [
        {
          manualId: "rdk-x",
          title: "Q1: 怎么办？如何处理常见问题",
          url: "https://developer.d-robotics.cc/rdk_x_doc/FAQ/misc",
          kind: "page",
        },
        {
          manualId: "rdk-x",
          title: "温度与散热",
          url: "https://developer.d-robotics.cc/rdk_x_doc/System_configuration/thermal",
          kind: "page",
        },
      ],
      "板子温度太高怎么办",
      5,
    );
    expect(hits[0]?.url).toContain("thermal");
  });

  it("finds Chinese queries such as 烧录", () => {
    const hits = rankHits(docs, "烧录", 5);
    expect(hits[0]?.title).toBe("系统烧录");
  });

  it("maps glossary alias 刷机 to canonical 烧录", () => {
    const hits = rankHits(docs, "刷机", 5);
    expect(hits[0]?.title).toBe("系统烧录");
  });

  it("puts the official how-to page first for S100 flashing", () => {
    const hits = rankHits(
      [
        {
          manualId: "rdk-s",
          title: "S100",
          url: "https://developer.d-robotics.cc/rdk_s_doc/Basic_Application/audio/audio_board_super",
          kind: "page",
        },
        {
          manualId: "rdk-studio",
          title: "3.7.4 S100 烧录",
          url: "https://developer.d-robotics.cc/rdk_studio_doc/user-guide/system-flashing/s100-xburn",
          kind: "page",
        },
      ],
      "S100 烧录镜像",
      5,
    );
    expect(hits[0]?.url).toContain("s100-xburn");
  });

  it("prefers the 40pin GPIO how-to over config_txt", () => {
    const hits = rankHits(
      [
        {
          manualId: "rdk-x",
          title: "config.txt 启动配置",
          url: "https://developer.d-robotics.cc/rdk_x_doc/System_configuration/config_txt",
          kind: "page",
          text: "可以在配置里改 gpio 电平",
        },
        {
          manualId: "rdk-x",
          title: "GPIO 应用",
          url: "https://developer.d-robotics.cc/rdk_x_doc/Basic_Application/01_40pin_user_sample/gpio",
          kind: "page",
        },
      ],
      "GPIO",
      5,
    );
    expect(hits[0]?.url).toContain("/01_40pin_user_sample/gpio");
  });

  it("finds the 40pin define page for every common 40PIN spelling", () => {
    // Issue #5 minimal repro: tokens("40PIN") used to split into "40" + "pin",
    // both blocked by the short-word boundary rule against "40pin" text.
    const target: IndexedDoc = {
      manualId: "rdk-x",
      kind: "page",
      title: "管脚定义与应用",
      url: "https://developer.d-robotics.cc/rdk_x_doc/Basic_Application/01_40pin_user_sample/40pin_define",
      text: "开发板上的 40PIN 功能管脚",
    };
    for (const query of ["40PIN", "40pin", "40 pin", "40-PIN"]) {
      const hits = rankHits([target], query, 5);
      expect(hits.length, `query ${query} should hit`).toBeGreaterThan(0);
      expect(hits[0]?.title, `query ${query}`).toBe("管脚定义与应用");
    }
  });

  it("ranks the 40pin define page first for the full question over generic x5 pages", () => {
    const docs: IndexedDoc[] = [
      {
        manualId: "rdk-x",
        kind: "page",
        title: "管脚定义与应用",
        url: "https://developer.d-robotics.cc/rdk_x_doc/Basic_Application/01_40pin_user_sample/40pin_define",
        text: "开发板上的 40PIN 功能管脚",
      },
      {
        manualId: "rdk-x",
        kind: "page",
        title: "X5 驱动开发指南",
        url: "https://developer.d-robotics.cc/rdk_x_doc/Advanced_development/linux_development/driver_development_x5/driver_gpio_dev",
        text: "Linux 驱动开发流程",
      },
      {
        manualId: "rdk-x",
        kind: "page",
        title: "RDK 套件首页",
        url: "https://developer.d-robotics.cc/rdk_x_doc/",
        text: "开发套件概述",
      },
      {
        manualId: "rdk-x",
        kind: "page",
        title: "1.8 配件清单",
        url: "https://developer.d-robotics.cc/rdk_x_doc/Quick_start/accessory",
        text: "配件列表",
      },
    ];
    const long = rankHits(docs, "RDK X5 40PIN 接口定义", 5);
    expect(long[0]?.url).toContain("40pin_define");
    const short = rankHits(docs, "40PIN", 5);
    expect(short[0]?.url).toContain("40pin_define");
  });

  it("keeps letter-boundary protection while allowing digit neighbours", () => {
    const docs: IndexedDoc[] = [
      {
        manualId: "rdk-x",
        kind: "page",
        title: "Pinmux 引脚复用",
        url: "https://developer.d-robotics.cc/rdk_x_doc/pin-mux",
        text: "40pin 引脚复用配置",
      },
      {
        manualId: "rdk-x",
        kind: "page",
        title: "pinion 齿轮",
        url: "https://developer.d-robotics.cc/rdk_x_doc/pinion",
        text: "小齿轮 pinion",
      },
    ];
    const hits = rankHits(docs, "40 pin", 5);
    expect(hits[0]?.url).toContain("pin-mux");
    expect(hits.some((h) => h.url.includes("pinion"))).toBe(false);
  });

  it("ranks a title mention above a body-only mention", () => {
    const hits = rankHits(
      [
        {
          manualId: "rdk-x",
          title: "1.8 配件清单",
          url: "https://developer.d-robotics.cc/rdk_x_doc/Quick_start/accessory",
          kind: "page",
          text: "WiFi 天线",
        },
        {
          manualId: "rdk-x",
          title: "WiFi 连接",
          url: "https://developer.d-robotics.cc/rdk_x_doc/Quick_start/remote_login",
          kind: "page",
          text: "连接无线网络",
        },
      ],
      "WiFi",
      5,
    );
    expect(hits[0]?.url).toContain("remote_login");
  });

  it("puts the case handbook first for a case survey", () => {
    const hits = rankHits(
      [
        {
          manualId: "case-s600",
          title: "示例应用",
          url: "https://developer.d-robotics.cc/case_doc/getting_started/uart",
          kind: "page",
        },
        {
          manualId: "case-s600",
          title: "RDK S600 应用案例",
          url: "https://developer.d-robotics.cc/case_doc/case",
          kind: "page",
        },
      ],
      "应用案例",
      5,
    );
    expect(hits[0]?.url).toMatch(/\/case$/);
  });

  it("does not treat XBurn as a generic burn query", () => {
    const hits = rankHits(
      [
        {
          manualId: "xburn",
          title: "烧录完成自动重启与启动检查",
          url: "https://developer.d-robotics.cc/xburn_doc/basics/auto-reboot",
          kind: "page",
        },
        {
          manualId: "xburn",
          title: "XBurn 概述",
          url: "https://developer.d-robotics.cc/xburn_doc/overview",
          kind: "page",
        },
      ],
      "XBurn",
      5,
    );
    expect(hits[0]?.url).toContain("/overview");
  });

  it("prefers install_tros over cross compile", () => {
    const hits = rankHits(
      [
        {
          manualId: "tros",
          title: "安装 tros.b",
          url: "https://developer.d-robotics.cc/tros_doc/quick_start/cross_compile",
          kind: "page",
        },
        {
          manualId: "tros",
          title: "安装 tros.b",
          url: "https://developer.d-robotics.cc/tros_doc/quick_start/install_tros",
          kind: "page",
        },
      ],
      "安装 tros",
      5,
    );
    expect(hits[0]?.url).toContain("/install_tros");
  });

  it("demotes the other board when the question names only one", () => {
    const docs: IndexedDoc[] = [
      {
        manualId: "rdk-x",
        title: "1.1.2 硬件简介",
        url: "https://developer.d-robotics.cc/rdk_x_doc/Quick_start/hardware_introduction/rdk_x5",
        kind: "page",
        text: "4 路 USB 3.0 Type A 接口",
      },
      {
        manualId: "rdk-x",
        title: "Q18: RDK X3 不同系统版本的有线网口的 IP 是什么？",
        url: "https://developer.d-robotics.cc/rdk_x_doc/FAQ/hardware_and_system",
        kind: "page",
        text: "RDK X3 USB 3.0",
      },
    ];
    const hits = rankHits(docs, "RDK X3 几路 USB 3.0 Type-A", 5);
    expect(hits[0]?.url).toContain("hardware_and_system");
    expect(hits[0]?.url).not.toContain("rdk_x5");
  });

  it("keeps X3 and shared camera evidence while filtering other board families", () => {
    const cameraDocs: IndexedDoc[] = [
      {
        manualId: "rdk-x",
        title: "RDK X5 USB 摄像头完整配置指南",
        url: "https://developer.d-robotics.cc/rdk_x_doc/Advanced_development/rdk_x5/camera/usb_camera",
        kind: "page",
        text: "X5 摄像头 camera USB camera 配置、标定、排障、视频采集",
      },
      {
        manualId: "rdk-s",
        title: "S100 摄像头使用指南",
        url: "https://developer.d-robotics.cc/rdk_s_doc/Basic_Application/Camera/s100_camera",
        kind: "page",
        text: "S100 摄像头 camera USB camera 配置",
      },
      {
        manualId: "rdk-x",
        title: "RDK X3 摄像头接入",
        url: "https://developer.d-robotics.cc/rdk_x_doc/Basic_Application/rdk_x3/camera",
        kind: "page",
        text: "X3 摄像头接入",
      },
      {
        manualId: "stereo-camera",
        title: "双目摄像头连接说明",
        url: "https://developer.d-robotics.cc/accessories_stereo_camera_doc/connect",
        kind: "page",
        text: "摄像头连接与取流的通用说明",
      },
    ];

    const hits = rankHits(cameraDocs, "X3 摄像头", 10);
    expect(hits.some((hit) => hit.url.includes("rdk_x3"))).toBe(true);
    expect(hits.some((hit) => hit.manual === "stereo-camera")).toBe(true);
    expect(hits.some((hit) => hit.manual === "rdk-s")).toBe(false);
  });

  it("fills snippet from breadcrumbs or text when the index left it blank", () => {
    const hits = rankHits(
      [
        {
          manualId: "rdk-x",
          title: "调试串口",
          url: "https://developer.d-robotics.cc/rdk_x_doc/Quick_start/hardware_introduction/rdk_x5",
          kind: "heading",
          breadcrumbs: ["1 快速开始", "硬件简介"],
        },
      ],
      "调试串口",
      3,
    );
    expect(hits[0]?.snippet.length).toBeGreaterThan(0);
  });

  it("does not zero the other board when the question compares two boards", () => {
    const docs: IndexedDoc[] = [
      {
        manualId: "rdk-x",
        title: "1.1.2 硬件简介",
        url: "https://developer.d-robotics.cc/rdk_x_doc/Quick_start/hardware_introduction/rdk_x5",
        kind: "page",
        text: "4 路 USB 3.0 Type A 接口",
      },
      {
        manualId: "rdk-x",
        title: "1.1.1 硬件简介",
        url: "https://developer.d-robotics.cc/rdk_x_doc/Quick_start/hardware_introduction/rdk_x3",
        kind: "page",
        text: "1 路 USB 3.0 Type A 接口",
      },
    ];
    const hits = rankHits(docs, "X3 和 X5 的 USB 有何不同", 5);
    const x5 = hits.find((h) => h.url.includes("rdk_x5"));
    const x3 = hits.find((h) => h.url.includes("rdk_x3"));
    expect(x5).toBeTruthy();
    expect(x3).toBeTruthy();
    expect(x5?.score).toBeGreaterThan(0);
  });

  it("does not promote a newer board when the query names neither", () => {
    const docs: IndexedDoc[] = [
      {
        manualId: "rdk-x",
        title: "BPU（算法推理模块）API X3 接口说明",
        url: "https://developer.d-robotics.cc/rdk_x_doc/Basic_Application/multi_media_sp_dev_api/RDK_X3/cdev_multimedia_api_x3/bpu_api",
        kind: "page",
        text: "BPU inference API",
      },
      {
        manualId: "rdk-x",
        title: "BPU API",
        url: "https://developer.d-robotics.cc/rdk_x_doc/Basic_Application/multi_media_sp_dev_api/RDK_X5/cdev_multimedia_api_x5/bpu_api",
        kind: "page",
        text: "BPU inference API",
      },
      {
        manualId: "rdk-x",
        title: "BPU 内存",
        url: "https://developer.d-robotics.cc/rdk_x_doc/Basic_Application/multi_media_sp_dev_api/RDK_X5/cdev_multimedia_api_x5/bpu_mem",
        kind: "page",
        text: "reserved memory",
      },
    ];
    const hits = rankHits(docs, "BPU inference", 5);
    const top = hits.slice(0, 2).map((hit) => hit.url);
    expect(top.some((url) => url.includes("RDK_X3"))).toBe(true);
    expect(top.some((url) => url.includes("RDK_X5/cdev_multimedia_api_x5/bpu_api"))).toBe(true);
    expect(hits[0]?.url).not.toContain("bpu_mem");
  });

  it("uses the board argument when the query does not name one", () => {
    const docs: IndexedDoc[] = [
      {
        manualId: "rdk-x",
        title: "BPU（算法推理模块）API",
        url: "https://developer.d-robotics.cc/rdk_x_doc/Basic_Application/multi_media_sp_dev_api/RDK_X5/cdev_multimedia_api_x5/bpu_api",
        kind: "page",
      },
      {
        manualId: "rdk-x",
        title: "BPU（算法推理模块）API",
        url: "https://developer.d-robotics.cc/rdk_x_doc/Basic_Application/multi_media_sp_dev_api/RDK_X3/cdev_multimedia_api_x3/bpu_api",
        kind: "page",
      },
    ];
    const hits = rankHits(docs, "BPU inference", 5, { board: "x3" });
    expect(hits[0]?.url).toContain("RDK_X3");
  });

  it("keeps an FAQ heading that names the identifier", () => {
    const hits = rankHits(
      [
        {
          manualId: "rdk-x",
          title: "Q37: 如何在 Conda 虚拟环境中获取和使用 hobot_dnn？",
          url: "https://developer.d-robotics.cc/rdk_x_doc/FAQ/hardware_and_system",
          kind: "heading",
        },
        {
          manualId: "rdk-x",
          title: "基础示例使用 hobot_dnn 做分类",
          url: "https://developer.d-robotics.cc/rdk_x_doc/Basic_Application/pydev_demo_sample/RDK_X3/basic_sample",
          kind: "page",
          text: "from hobot_dnn import pyeasy_dnn",
        },
      ],
      "hobot_dnn",
      5,
    );
    expect(hits.map((hit) => hit.url).some((url) => url.includes("hardware_and_system"))).toBe(true);
    expect(hits.map((hit) => hit.url).some((url) => url.includes("basic_sample"))).toBe(true);
  });

  it("maps hbm_shell onto the documented hrt_model_exec page", () => {
    const hits = rankHits(
      [
        {
          manualId: "oe-x5",
          title: "9.5.2. hrt_model_exec 工具介绍",
          url: "https://developer.d-robotics.cc/oe_x5_doc/cn/runtime/source/tool_introduction/hrt_model_exec.html",
          kind: "page",
        },
      ],
      "hbm_shell",
      3,
    );
    expect(hits[0]?.url).toContain("hrt_model_exec");
    expect(hits[0]?.matchedVia).toBe("alias");
    expect(hits[0]?.snippet).toContain("hbm_shell");
  });

  it("keeps identifiers whole even when individual fragments appear in other tools", () => {
    const docs: IndexedDoc[] = [
      { manualId: "oe-x5", title: "Shell 开启", url: "https://developer.d-robotics.cc/oe_x5_doc/shell", kind: "page" },
      { manualId: "oe-x5", title: "hrt_model_exec 工具介绍", url: "https://developer.d-robotics.cc/oe_x5_doc/hrt_model_exec", kind: "page" },
    ];
    const query = "X5 hbm_shell 报错";
    const hits = rankHits(docs, query, 1);
    expect(hits[0]).toMatchObject({ title: "hrt_model_exec 工具介绍", matchedVia: "alias" });
    expect(matchQuality(hits, [docs], query).matchQuality).toBe("weak");
    const unknown = "X5 missing_shell";
    expect(matchQuality(rankHits(docs, unknown, 1), [docs], unknown).noGoodMatch).toBe(true);
  });

  it("does not accept an incidental application name without the topic", () => {
    const docs: IndexedDoc[] = [
      { manualId: "rdk-s", title: "S100 Pinlist Excel 表里的管脚", url: "https://developer.d-robotics.cc/rdk_s_doc/FAQ", kind: "heading" },
    ];
    for (const [query, missing] of [["excel 数据透视表怎么做", true], ["excel 管脚表", false]] as const) {
      const result = matchQuality(rankHits(docs, query, 1), [docs], query);
      expect(result.noGoodMatch).toBe(missing);
    }
  });

  it("prefers hardware intros over the network page for an X3 vs X5 question", () => {
    const hits = rankHits(
      [
        {
          manualId: "rdk-x",
          title: "2.1 网络与蓝牙配置",
          url: "https://developer.d-robotics.cc/rdk_x_doc/System_configuration/network_blueteeth",
          kind: "page",
          text: "X3 和 X5 的网络配置不同",
        },
        {
          manualId: "rdk-x",
          title: "1.1.2 硬件简介",
          url: "https://developer.d-robotics.cc/rdk_x_doc/Quick_start/hardware_introduction/rdk_x5",
          kind: "page",
          text: "RDK X5",
        },
        {
          manualId: "rdk-x",
          title: "1.1.1 硬件简介",
          url: "https://developer.d-robotics.cc/rdk_x_doc/Quick_start/hardware_introduction/rdk_x3",
          kind: "page",
          text: "RDK X3",
        },
      ],
      "X3 vs X5",
      5,
    );
    expect(hits.some((hit) => hit.url.includes("rdk_x3"))).toBe(true);
    expect(hits.some((hit) => hit.url.includes("rdk_x5"))).toBe(true);
  });

  it("prefers hardware intros over a demo heading that names both boards", () => {
    const hits = rankHits(
      [
        {
          manualId: "rdk-x",
          title: "参考示例（ C++）",
          url: "https://developer.d-robotics.cc/rdk_x_doc/Basic_Application/multi_media_sp_dev_api/RDK_X3/cdev_multimedia_api_x3/cdev_demo#摄像头图像本地保存-rdk-x5",
          kind: "heading",
          text: "RDK X3 RDK X5",
        },
        {
          manualId: "rdk-x",
          title: "1.1.2 硬件简介",
          url: "https://developer.d-robotics.cc/rdk_x_doc/Quick_start/hardware_introduction/rdk_x5",
          kind: "page",
          text: "RDK X5",
        },
        {
          manualId: "rdk-s",
          title: "RDK S100 相机扩展板",
          url: "https://developer.d-robotics.cc/rdk_s_doc/Quick_start/hardware_introduction/rdk_s100/rdk_s100_camera_expansion_board/rdk_s100_camera_expansion_board",
          kind: "page",
          text: "S100 与 S600 相机扩展",
        },
        {
          manualId: "rdk-s",
          title: "RDK S100 开发者套件",
          url: "https://developer.d-robotics.cc/rdk_s_doc/01_Quick_start/01_hardware_introduction/01_rdk_s100/01_rdk_s100_kit",
          kind: "page",
          text: "S100",
        },
      ],
      "X3 vs X5",
      5,
    );
    expect(hits.some((hit) => hit.url.includes("hardware_introduction/rdk_x5"))).toBe(true);
    expect(hits.some((hit) => hit.manual === "rdk-s")).toBe(false);

    const sHits = rankHits(
      [
        {
          manualId: "rdk-s",
          title: "RDK S100 相机扩展板",
          url: "https://developer.d-robotics.cc/rdk_s_doc/Quick_start/hardware_introduction/rdk_s100/rdk_s100_camera_expansion_board/rdk_s100_camera_expansion_board",
          kind: "page",
          text: "S100 S600",
        },
        {
          manualId: "rdk-s",
          title: "RDK S100 开发者套件",
          url: "https://developer.d-robotics.cc/rdk_s_doc/01_Quick_start/01_hardware_introduction/01_rdk_s100/01_rdk_s100_kit",
          kind: "page",
          text: "S100 开发者套件",
        },
      ],
      "S100 vs S600",
      5,
    );
    expect(sHits.some((hit) => hit.url.includes("01_rdk_s100_kit"))).toBe(true);
    expect(sHits.some((hit) => hit.url.includes("camera_expansion"))).toBe(true);
  });

  it("does not treat an ISP light-source symbol as an apt source", () => {
    const hits = rankHits(
      [
        {
          manualId: "rdk-x",
          title: "HB_ISP_AWB_LIGHT_SOURCE_S",
          url: "https://developer.d-robotics.cc/rdk_x_doc/Advanced_development/multimedia_development/isp_system#hb_isp_awb_light_source_s",
          kind: "heading",
        },
        {
          manualId: "rdk-x",
          title: "8.1 硬件、系统与环境配置",
          url: "https://developer.d-robotics.cc/rdk_x_doc/FAQ/hardware_and_system#q10-apt-update",
          kind: "heading",
          text: "sources.list 软件源",
        },
      ],
      "apt source sources.list",
      5,
    );
    expect(hits[0]?.url).toContain("hardware_and_system");
  });

  it("prefers the V4L2 page over a MIPI demo when the query names v4l2", () => {
    const hits = rankHits(
      [
        {
          manualId: "rdk-x",
          title: "MIPI 摄像头实时检测",
          url: "https://developer.d-robotics.cc/rdk_x_doc/Basic_Application/pydev_demo_sample/RDK_X5/mipi_camera_sample",
          kind: "page",
          text: "X5 摄像头",
        },
        {
          manualId: "rdk-x",
          title: "V4L2 使用",
          url: "https://developer.d-robotics.cc/rdk_x_doc/Advanced_development/hardware_development/rdk_x5/V4l2",
          kind: "page",
          text: "v4l2 camera",
        },
      ],
      "X5 v4l2 摄像头",
      5,
    );
    expect(hits[0]?.url).toContain("/V4l2");
  });

  it("down-ranks a forum promo under a troubleshooting post", () => {
    const hits = rankHits(
      [
        {
          manualId: "forum",
          title: "GMSL 摄像头新品发布",
          url: "https://forum.d-robotics.cc/t/topic/1",
          kind: "page",
          text: "camera GMSL 正式发布",
        },
        {
          manualId: "forum",
          title: "camera no image 黑屏求助",
          url: "https://forum.d-robotics.cc/t/topic/2",
          kind: "page",
          text: "MIPI camera no image",
        },
      ],
      "camera no image",
      5,
    );
    expect(hits[0]?.url).toContain("/t/topic/2");
  });

  it("ranks unscoped hits by score and still groups them by board", () => {
    const docs: IndexedDoc[] = [
      {
        manualId: "rdk-x",
        title: "BPU inference API",
        url: "https://developer.d-robotics.cc/rdk_x_doc/Basic_Application/multi_media_sp_dev_api/RDK_X5/cdev_multimedia_api_x5/bpu_api",
        kind: "page",
        text: "BPU inference API reference",
      },
      {
        manualId: "rdk-x",
        title: "BPU inference sample",
        url: "https://developer.d-robotics.cc/rdk_x_doc/Basic_Application/multi_media_sp_dev_api/RDK_X5/cdev_multimedia_api_x5/bpu_sample",
        kind: "page",
        text: "BPU inference sample code",
      },
      {
        manualId: "rdk-x",
        title: "供电说明",
        url: "https://developer.d-robotics.cc/rdk_x_doc/Basic_Application/multi_media_sp_dev_api/RDK_X3/cdev_multimedia_api_x3/power",
        kind: "page",
        text: "BPU 供电",
      },
    ];
    const hits = rankHits(docs, "BPU inference", 5);
    expect(hits[0]?.url).toContain("RDK_X5");
    expect(hits[1]?.url).toContain("RDK_X5");
    const boards = groupHits(hits).map((group) => group.board);
    expect(boards).toContain("x5");
    const previous = process.env.RDK_ABLATE;
    try {
      process.env.RDK_ABLATE = "no_diversify";
      const stillByScore = rankHits(docs, "BPU inference", 5);
      expect(stillByScore[0]?.url).toContain("RDK_X5");
      expect(stillByScore[1]?.url).toContain("RDK_X5");
      process.env.RDK_ABLATE = "diversify";
      const roundRobin = rankHits(docs, "BPU inference", 5);
      expect(roundRobin[0]?.url).toContain("RDK_X5");
      expect(roundRobin[1]?.url).toContain("RDK_X3");
    } finally {
      if (previous === undefined) delete process.env.RDK_ABLATE;
      else process.env.RDK_ABLATE = previous;
    }
  });

  it("adds 0.3 times the second chunk to the page score", () => {
    const docs: IndexedDoc[] = [
      {
        manualId: "rdk-x",
        title: "PWM 占空比",
        url: "https://developer.d-robotics.cc/rdk_x_doc/pwm",
        kind: "page",
        text: "PWM 占空比 输出",
      },
      {
        manualId: "rdk-x",
        title: "占空比输出",
        url: "https://developer.d-robotics.cc/rdk_x_doc/pwm#out",
        kind: "heading",
        text: "PWM 占空比 配置",
      },
    ];
    const aggregated = rankHits(docs, "PWM 占空比", 3);
    const previous = process.env.RDK_ABLATE;
    process.env.RDK_ABLATE = "page_agg";
    let maxOnly: ReturnType<typeof rankHits>;
    try {
      maxOnly = rankHits(docs, "PWM 占空比", 3);
    } finally {
      if (previous === undefined) delete process.env.RDK_ABLATE;
      else process.env.RDK_ABLATE = previous;
    }
    expect(aggregated).toHaveLength(1);
    expect(maxOnly).toHaveLength(1);
    const lifted = aggregated[0]?.score ?? 0;
    const plain = maxOnly[0]?.score ?? 0;
    expect(lifted).toBeGreaterThan(plain);
    expect(lifted).toBeLessThanOrEqual(plain * 1.3 + 1e-9);
  });
});

describe("alt query fusion", () => {
  const hit = (url: string, title: string): SearchHit => ({
    title,
    url,
    manual: "rdk-x",
    snippet: title,
    score: 1,
    source: "docs",
  });

  it("keeps at most three alternates and drops blanks and copies of the query", () => {
    expect(normalizeAltQueries("烧录", ["  ", "烧录", "镜像下载", "SD 卡", "工具", "多余"])).toEqual({
      queries: ["镜像下载", "SD 卡", "工具"],
      warnings: [],
    });
    expect(normalizeAltQueries("烧录", undefined)).toEqual({ queries: [], warnings: [] });
    expect(normalizeAltQueries("烧录", ["a".repeat(300)])).toEqual({
      queries: ["a".repeat(300)],
      warnings: [],
    });
    const dropped = normalizeAltQueries("烧录", ["a".repeat(301), "镜像"]);
    expect(dropped.queries).toEqual(["镜像"]);
    expect(dropped.warnings[0]).toMatch(/301/);
  });

  it("ranks a page both lists agree on above a page only one list ranks first", () => {
    const fused = fusePageHits(
      [
        [hit("https://example.test/x", "x"), hit("https://example.test/y#a", "y")],
        [hit("https://example.test/y", "y"), hit("https://example.test/z", "z")],
      ],
      3,
    );
    expect(fused.map((item) => item.url.split("/").at(-1)?.split("#")[0])).toEqual(["y", "x", "z"]);
    expect(fused[0]?.url).toBe("https://example.test/y");
  });
});
