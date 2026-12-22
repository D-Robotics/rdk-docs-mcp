import { describe, expect, it, vi } from "vitest";
import { SkillError } from "./skill-catalog.js";
import {
  getMarketplaceSkillDetail,
  loadMarketplaceSkills,
  marketplaceSkillDownloadUrl,
  marketplaceSkillFileUrl,
  marketplaceSkillPageUrl,
  readMarketplaceSkillContent,
  searchMarketplaceSkills,
  type MarketplaceSkill,
} from "./skill-marketplace.js";

const ITEMS: MarketplaceSkill[] = [
  {
    skillId: 102,
    displayName: "x5-runtime-perf-eval",
    description: "在 X5 板端评测模型延时、吞吐和稳定性；当功能正确性已通过，需要使用 hrt_model_exec 或 ai_benchmark 得到可复现性能报告时使用。",
    category: "TESTING",
    developerSignature: "d-robotics",
    downloadCount: 12,
    updatedAt: "2026-10-12 20:44:56",
  },
  {
    skillId: 101,
    displayName: "x5-runtime-deploy",
    description: "编排 X5 Runtime 模型门禁、板端上传、命令行/C++ 推理、正确性、性能与资源验证；当用户要上板运行 X5 .bin、使用 hrt_model_exec 或 BPU SDK 时使用。",
    category: "DEVOPS",
    developerSignature: "d-robotics",
    downloadCount: 1,
    updatedAt: "2026-10-12 20:44:56",
  },
  {
    skillId: 79,
    displayName: "rdk-vision-pipeline",
    description:
      "Bring up and debug the end-to-end vision inference pipeline on D-Robotics RDK devices — camera capture, BPU model inference, and HDMI/Web display output. Use when the user wants 摄像头跑模型, real-time video inference, or the pipeline runs but shows heavy lag, 画面卡顿, 摄像头实时检测.",
    category: "CODING",
    developerSignature: "d-robotics",
    downloadCount: 5,
    updatedAt: "2026-10-12 20:44:56",
  },
  {
    skillId: 48,
    displayName: "rdk-camera-setup",
    description: "Detect, connect, and verify MIPI/USB cameras on D-Robotics RDK devices. Use when the user connects a camera and gets no image or a black screen. 触发词: 摄像头, MIPI, 黑屏.",
    category: "DEVOPS",
    developerSignature: "d-robotics",
    downloadCount: 6,
    updatedAt: "2026-10-12 20:44:56",
  },
];

function listPage(items: MarketplaceSkill[], total: number, page: number, totalPages?: number): string {
  return JSON.stringify({
    success: true,
    data: { items, total, page, pageSize: 100, totalPages: totalPages ?? Math.ceil(total / 100) },
  });
}

describe("community Skill marketplace reader", () => {
  it("reads the public list anew and never masks a later failure with old results", async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response(listPage([ITEMS[0]], 1, 1)))
      .mockResolvedValueOnce(new Response(listPage([ITEMS[0], ITEMS[1]], 2, 1)))
      .mockResolvedValueOnce(new Response(null, { status: 503 }));
    vi.stubGlobal("fetch", fetch);
    vi.stubEnv("RDK_DOCS_OFFLINE", "0");
    try {
      expect((await loadMarketplaceSkills()).total).toBe(1);
      expect((await loadMarketplaceSkills()).total).toBe(2);
      await expect(loadMarketplaceSkills()).rejects.toMatchObject({ code: "marketplace_unavailable" });
      expect(fetch).toHaveBeenCalledTimes(3);
      expect(fetch.mock.calls.every(([, init]) => init.cache === "no-store")).toBe(true);
    } finally { vi.unstubAllGlobals(); vi.unstubAllEnvs(); }
  });
  it("loads all pages by skillId and records total + fetch time", async () => {
    const urls: string[] = [];
    const http = async (url: string) => {
      urls.push(url);
      if (url.includes("page=1")) return listPage(ITEMS.slice(0, 2), 4, 1, 2);
      if (url.includes("page=2")) return listPage(ITEMS.slice(2), 4, 2, 2);
      throw new Error(`unexpected ${url}`);
    };
    const catalog = await loadMarketplaceSkills(http, () => Date.parse("2026-12-17T15:00:00.000Z"));
    expect(catalog.items.map((item) => item.skillId)).toEqual([102, 101, 79, 48]);
    expect(catalog.total).toBe(4);
    expect(catalog.fetched_at).toBe("2026-12-17T15:00:00.000Z");
    expect(urls).toHaveLength(2);
    expect(urls[0]).toContain("pageSize=100");
    expect(urls[0]).toContain("sortField=createdAt");
  });

  it("deduplicates a repeated skillId across pages", async () => {
    const http = async (url: string) =>
      url.includes("page=1") ? listPage(ITEMS.slice(0, 2), 3, 1, 2) : listPage([ITEMS[1], ITEMS[2]], 3, 2, 2);
    const catalog = await loadMarketplaceSkills(http, () => 1);
    expect(catalog.items.map((item) => item.skillId)).toEqual([102, 101, 79]);
  });

  it("reports malformed or failed marketplace reads as marketplace_unavailable", async () => {
    await expect(loadMarketplaceSkills(async () => "not json", () => 1)).rejects.toMatchObject({ code: "marketplace_unavailable" });
    await expect(loadMarketplaceSkills(async () => JSON.stringify({ success: false }), () => 1)).rejects.toMatchObject({
      code: "marketplace_unavailable",
    });
    await expect(
      loadMarketplaceSkills(async () => {
        throw new Error("HTTP 503");
      }, () => 1),
    ).rejects.toMatchObject({ code: "marketplace_unavailable" });
  });

  it("refuses an incomplete catalog instead of silently returning a prefix", async () => {
    const http = async (url: string) =>
      url.includes("page=1") ? listPage(ITEMS.slice(0, 2), 4, 1, 2) : listPage([], 4, 2, 2);
    await expect(loadMarketplaceSkills(http, () => 1)).rejects.toMatchObject({
      code: "marketplace_unavailable",
      message: expect.stringContaining("incomplete"),
    });
  });

  it("ranks by name and description locally and enforces the limit", () => {
    const out = searchMarketplaceSkills(ITEMS, "摄像头 画面卡顿", 5);
    expect(out.matches[0]?.name).toBe("rdk-vision-pipeline");
    expect(out.matches[0]?.source).toBe("marketplace");
    expect(out.matches[0]?.source_url).toBe(marketplaceSkillPageUrl(79));
    expect(out.matches[0]?.matched_terms).toContain("画面");
    expect(out.guidance_kind).toBe("default");

    const limited = searchMarketplaceSkills(ITEMS, "x5", 1);
    expect(limited.matches).toHaveLength(1);
    expect(limited.matches[0]?.name).toBe("x5-runtime-perf-eval");

    const invalid = searchMarketplaceSkills(ITEMS, "!!!", 5);
    expect(invalid.matches).toEqual([]);
    expect(invalid.guidance_kind).toBe("invalid_input");
  });

  it("does not admit a board-only match for a named task, even if an unrelated platform scores higher", () => {
    const items = [
      { ...ITEMS[0], displayName: "x5-camera-bringup", description: "X5 相机接入、标定和排障" },
      { ...ITEMS[1], displayName: "s100-multimedia", description: "S100 视频输入" },
    ];
    expect(searchMarketplaceSkills(items, "S100 camera bringup").matches).toEqual([]);
    const result = searchMarketplaceSkills([...items, ITEMS[3]], "RDK-S100 camera bringup");
    expect(result.matches).toMatchObject([{ name: "rdk-camera-setup", platform_scope: "unknown" }]);
    expect(searchMarketplaceSkills(items, "S100 camera", 3, "s100p")).toMatchObject({
      guidance_kind: "platform_conflict", matches: [],
    });
    expect(searchMarketplaceSkills(items, "S100 和 S100P camera").matches).toEqual([]);
  });

  it("uses exact board mentions, excludes explicit negatives and prioritizes scoped candidates", () => {
    const items = [
      { ...ITEMS[0], displayName: "s100-camera", description: "camera support, not S100P" },
      { ...ITEMS[1], displayName: "board-camera", description: "S100P 摄像头接入" },
      { ...ITEMS[2], displayName: "camera-settings", description: "仅支持 X5，不支持 S100P" },
      ITEMS[3],
    ];
    const result = searchMarketplaceSkills(items, "相机", 5, "s100p");
    expect(result.matches).toMatchObject([
      { name: "board-camera", platform_scope: "matched-board", mentioned_boards: ["s100p"] },
      { name: "rdk-camera-setup", platform_scope: "unknown" },
    ]);
    expect(searchMarketplaceSkills(items, "s100-camera").matches[0]?.name).toBe("s100-camera");
    expect(searchMarketplaceSkills(items, "S100P camera").matches.some(m => m.name === "s100-camera")).toBe(false);
    expect(searchMarketplaceSkills(items, "camera").matches[0]?.platform_scope).toBe("unconstrained");
  });

  it("does not confuse a symptom with an excluded board or a generic workflow verb with the requested topic", () => {
    const items = [
      { ...ITEMS[0], displayName: "x5-runtime-bringup", description: "X5 模型部署" },
      { ...ITEMS[1], displayName: "camera-bringup", description: "X5 camera not working. Not for S100." },
    ];
    expect(searchMarketplaceSkills(items, "X5 camera bringup").matches).toMatchObject([{ name: "camera-bringup" }]);
    expect(searchMarketplaceSkills(items, "S100 camera bringup").matches).toHaveLength(0);
    expect(searchMarketplaceSkills(items, "X5 microphone bringup").matches).toHaveLength(0);
  });

  it("resolves an exact displayName to a skillId and detail with version", async () => {
    const detail = await getMarketplaceSkillDetail(102, async (url) => {
      if (url !== "https://developer.d-robotics.cc/api/skills/102") throw new Error(`unexpected ${url}`);
      return JSON.stringify({
        success: true,
        data: {
          skillId: 102,
          displayName: "x5-runtime-perf-eval",
          description: "desc",
          category: "TESTING",
          developerSignature: "d-robotics",
          version: "1.0.1",
          downloadCount: 12,
          author: { username: "qiaolongli" },
        },
      });
    });
    expect(detail.version).toBe("1.0.1");
    expect(detail.author?.username).toBe("qiaolongli");
    expect(marketplaceSkillDownloadUrl(detail.skillId, detail.version)).toContain("/api/skills/102/download?version=1.0.1");
  });

  it("reads a bounded SKILL.md window and reports unavailable content without throwing", async () => {
    const body = ["---", "name: x5-runtime-perf-eval", "version: 1.0.1", "---", "# Title", "body text"].join("\n");
    const available = await readMarketplaceSkillContent(
      { skillId: 102, version: "1.0.1" },
      {},
      async (url) => {
        expect(url).toBe(marketplaceSkillFileUrl(102, "1.0.1"));
        return body;
      },
    );
    expect(available.status).toBe("available");
    if (available.status === "available") {
      expect(available.markdown).toContain("x5-runtime-perf-eval");
      expect(available.content_hash).toHaveLength(64);
      expect(available.version).toBe("1.0.1");
      expect(available.marketplace_skill_id).toBe(102);
    }

    const unavailable = await readMarketplaceSkillContent(
      { skillId: 102, version: "1.0.1" },
      {},
      async () => {
        throw new Error("HTTP 503");
      },
    );
    expect(unavailable.status).toBe("unavailable");
    if (unavailable.status === "unavailable") expect(unavailable.error.code).toBe("content_unavailable");

    await expect(
      readMarketplaceSkillContent({ skillId: 102, version: "1.0.1" }, { offset: 5 }, async () => body),
    ).rejects.toBeInstanceOf(SkillError);
  });
});
