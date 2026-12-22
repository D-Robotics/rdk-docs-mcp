import { describe, expect, it } from "vitest";
import { getSkillDetail, searchSkills } from "./skill-service.js";

const MARKET_ITEMS = [
  {
    skillId: 102,
    displayName: "x5-runtime-perf-eval",
    description: "在 X5 板端评测模型延时、吞吐和稳定性；使用 hrt_model_exec 或 ai_benchmark 得到可复现性能报告。",
    category: "TESTING",
    developerSignature: "d-robotics",
    downloadCount: 12,
    updatedAt: "2026-10-12 20:44:56",
  },
  {
    skillId: 79,
    displayName: "rdk-vision-pipeline",
    description: "Bring up and debug the vision inference pipeline: camera capture, 摄像头跑模型, 画面卡顿, 摄像头实时检测.",
    category: "CODING",
    developerSignature: "d-robotics",
    downloadCount: 5,
    updatedAt: "2026-10-12 20:44:56",
  },
  {
    skillId: 57,
    displayName: "rdk-gpio-40pin",
    description: "Use the 40PIN interface on D-Robotics RDK devices with GPIO, I2C, SPI, UART wiring.",
    category: "CODING",
    developerSignature: "d-robotics",
    downloadCount: 3,
    updatedAt: "2026-10-12 20:44:56",
  },
];

const DETAIL = {
  skillId: 102,
  displayName: "x5-runtime-perf-eval",
  description: "在 X5 板端评测模型延时、吞吐和稳定性；使用 hrt_model_exec 或 ai_benchmark 得到可复现性能报告。",
  category: "TESTING",
  developerSignature: "d-robotics",
  contactEmail: "developer@d-robotics.cc",
  downloadCount: 12,
  version: "1.0.1",
  updatedAt: "2026-10-12 20:44:56",
  riskNotice: "",
  author: { username: "qiaolongli" },
};

const SKILL_MD = ["---", "name: x5-runtime-perf-eval", "version: 1.0.1", "---", "# Title", "body text"].join("\n");

function httpFor(overrides: { list?: () => Promise<string> } = {}) {
  const calls: string[] = [];
  const http = async (url: string): Promise<string> => {
    calls.push(url);
    if (url.includes("/api/skills?")) {
      if (overrides.list) return overrides.list();
      return JSON.stringify({
        success: true,
        data: { items: MARKET_ITEMS, total: MARKET_ITEMS.length, page: 1, pageSize: 100, totalPages: 1 },
      });
    }
    if (url.endsWith("/api/skills/102")) return JSON.stringify({ success: true, data: DETAIL });
    if (url.includes("/api/skills/102/file?")) return SKILL_MD;
    throw new Error(`unexpected marketplace URL ${url}`);
  };
  return { http, calls };
}

describe("search_skills marketplace service", () => {
  it("passes the exact target through to marketplace filtering", async () => {
    const { http, calls } = httpFor();
    const result = await searchSkills({ source: "marketplace", board: "s100p", query: "hrt_model_exec" }, { marketplaceHttp: http });
    expect(result.marketplace_matches).toEqual([]);
    const conflict = await searchSkills({ source: "marketplace", board: "s100p", query: "X5 hrt_model_exec" }, { marketplaceHttp: http });
    expect(conflict.guidance_kind).toBe("platform_conflict");
    expect(calls).toHaveLength(1);
  });
  it("defaults to the marketplace with the selected record, public URL and fetch time", async () => {
    const { http } = httpFor();
    const output = await searchSkills({ query: "GPIO" }, { marketplaceHttp: http, now: () => 1 });
    expect(output.source).toBe("marketplace");
    expect(output.marketplace_matches[0]).toMatchObject({
      name: "rdk-gpio-40pin",
      source: "marketplace",
      skill_id: 57,
      source_url: "https://developer.d-robotics.cc/skills/57",
    });
    expect(output.marketplace_total).toBe(3);
    expect(output.marketplace_fetched_at).toBe(new Date(1).toISOString());
    expect(output).not.toHaveProperty("catalog_revision");
    expect(output.guidance_kind).toBe("default");
  });

  it("provides marketplace guidance when a description matches", async () => {
    const { http } = httpFor();
    const output = await searchSkills({ query: "摄像头 画面卡顿" }, { marketplaceHttp: http, now: () => 1 });
    expect(output.marketplace_matches[0]?.name).toBe("rdk-vision-pipeline");
    expect(output.guidance_kind).toBe("default");
    expect(output.guidance).toMatch(/get_skill/);
  });

  it("treats explicit source=marketplace the same as the default", async () => {
    const { http, calls } = httpFor();
    const options = { marketplaceHttp: http, now: () => 1 };
    const implicit = await searchSkills({ query: "摄像头 画面卡顿" }, options);
    const explicit = await searchSkills({ query: "摄像头 画面卡顿", source: "marketplace" }, options);
    expect(explicit).toEqual(implicit);
    expect(calls).toHaveLength(2);
  });

  it("distinguishes an unrelated query from a query without usable search terms", async () => {
    const { http } = httpFor();
    const options = { marketplaceHttp: http };
    expect(await searchSkills({ query: "量子纠缠曲奇" }, options)).toMatchObject({
      marketplace_matches: [], guidance_kind: "no_match", guidance: expect.stringMatching(/no marketplace/i),
    });
    expect(await searchSkills({ query: "!!!" }, options)).toMatchObject({
      marketplace_matches: [], guidance_kind: "invalid_input", guidance: expect.stringMatching(/no usable/i),
    });
  });

  it("propagates a marketplace outage without substituting another directory", async () => {
    const { http } = httpFor({
      list: async () => {
        throw new Error("HTTP 503");
      },
    });
    await expect(searchSkills({ query: "GPIO" }, { marketplaceHttp: http })).rejects.toMatchObject({
      code: "marketplace_unavailable", message: expect.stringContaining("HTTP 503"),
    });
  });

  it.each(["catalog", "all"])("rejects source=%s before fetching from either tool", async source => {
    const { http, calls } = httpFor();
    const options = { marketplaceHttp: http };
    await expect(searchSkills({ query: "GPIO", source: source as never }, options))
      .rejects.toMatchObject({ code: "invalid_input" });
    await expect(getSkillDetail({ skill_id: 102, source: source as never }, options))
      .rejects.toMatchObject({ code: "invalid_input" });
    expect(calls).toEqual([]);
  });

  it("rejects catalog-only filters with source=marketplace instead of silently ignoring them", async () => {
    const { http } = httpFor();
    const filter = { task: "gpio" };
    await expect(
      searchSkills({ query: "GPIO", source: "marketplace", ...filter }, { marketplaceHttp: http }),
    ).rejects.toMatchObject({ code: "invalid_input" });
  });
});

describe("get_skill source=marketplace", () => {
  it("uses the selected numeric ID even when two skills have the same display name", async () => {
    const { http, calls } = httpFor();
    const result = await getSkillDetail({ skill_id: 102 }, { marketplaceHttp: http });
    expect(result.skill_id).toBe(102);
    expect(calls).toEqual(["https://developer.d-robotics.cc/api/skills/102"]);
    const duplicate = httpFor({ list: async () => JSON.stringify({ success: true, data: {
      items: [MARKET_ITEMS[0], { ...MARKET_ITEMS[0], skillId: 103 }], total: 2,
    } }) });
    await expect(getSkillDetail({ name: DETAIL.displayName, source: "marketplace" }, { marketplaceHttp: duplicate.http }))
      .rejects.toThrow(/ambiguous.*skill_id/i);
  });
  it("returns marketplace detail, version and a marketplace_zip installation", async () => {
    const { http } = httpFor();
    const result = await getSkillDetail({ name: "x5-runtime-perf-eval", source: "marketplace" }, { marketplaceHttp: http });
    expect(result.source).toBe("marketplace");
    expect(result.skill_id).toBe(102);
    expect(result.version).toBe("1.0.1");
    expect(result.category).toBe("TESTING");
    expect(result.developer_signature).toBe("d-robotics");
    expect(result.author).toBe("qiaolongli");
    expect(result.source_url).toBe("https://developer.d-robotics.cc/skills/102");
    expect(result.installation).toMatchObject({
      type: "marketplace_zip",
      skill_id: 102,
      version: "1.0.1",
      page_url: "https://developer.d-robotics.cc/skills/102",
      download_url: "https://developer.d-robotics.cc/api/skills/102/download?version=1.0.1",
      requires_user_request: true,
    });
  });

  it("reads marketplace SKILL.md on include_content and exposes the content window", async () => {
    const { http } = httpFor();
    const result = await getSkillDetail(
      { name: "x5-runtime-perf-eval", source: "marketplace", include_content: true },
      { marketplaceHttp: http },
    );
    expect(result.content?.status).toBe("available");
    if (result.content?.status === "available") {
      expect(result.content.markdown).toContain("x5-runtime-perf-eval");
      expect(result.content.version).toBe("1.0.1");
      expect(result.content.content_hash).toHaveLength(64);
    }
    expect(result.warnings).toEqual([]);
  });

  it("requires an exact name without falling back to a partial match", async () => {
    const { http } = httpFor();
    await expect(
      getSkillDetail({ name: "x5-runtime-perf", source: "marketplace" }, { marketplaceHttp: http }),
    ).rejects.toMatchObject({ code: "unknown_skill" });
  });
});
