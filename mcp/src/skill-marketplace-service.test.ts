import { describe, expect, it } from "vitest";
import { SkillError, type SkillCatalogSnapshot } from "./skill-catalog.js";
import { getSkillDetail, searchSkills, type SkillServiceDeps } from "./skill-service.js";

const SNAPSHOT: SkillCatalogSnapshot = {
  schema: 1,
  revision: "a".repeat(40),
  fetched_at: "2026-09-20T08:00:00.000Z",
  skills: [
    {
      name: "rdk-gpio-40pin",
      description: "Use the 40PIN interface on D-Robotics RDK devices with the preinstalled Hobot.GPIO Python library.",
      pack: "RDK Device Skills",
      repo: "D-Robotics/rdk-device-skills",
      catalog_path: "skills/rdk-gpio-40pin",
      install_type: "flat",
    },
  ],
  packs: [],
};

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

function deps(overrides: Partial<SkillServiceDeps> = {}): SkillServiceDeps {
  return {
    loadCatalog: async () => ({ snapshot: SNAPSHOT, warnings: [], from_cache: false }),
    ...overrides,
  };
}

describe("search_skills source=marketplace / all", () => {
  it("passes the exact target through to marketplace filtering", async () => {
    const { http, calls } = httpFor();
    const result = await searchSkills({ source: "marketplace", board: "s100p", query: "hrt_model_exec" }, deps({ marketplaceHttp: http }));
    expect(result.marketplace_matches).toEqual([]);
    const conflict = await searchSkills({ source: "marketplace", board: "s100p", query: "X5 hrt_model_exec" }, deps({ marketplaceHttp: http }));
    expect(conflict.guidance_kind).toBe("platform_conflict");
    expect(calls).toHaveLength(1);
  });
  it("defaults to source=all and keeps catalog matches and marketplace matches separate", async () => {
    const { http } = httpFor();
    const output = await searchSkills({ query: "GPIO" }, deps({ marketplaceHttp: http, now: () => 1 }));
    expect(output.source).toBe("all");
    expect(output.matches[0]?.name).toBe("rdk-gpio-40pin");
    expect(output.marketplace_matches?.some((match) => match.name === "rdk-gpio-40pin")).toBe(true);
    expect(output.marketplace_matches?.[0]?.source).toBe("marketplace");
    expect(output.marketplace_total).toBe(3);
    expect(output.catalog_revision).toBe(SNAPSHOT.revision);
    expect(output.guidance_kind).toBe("default");
  });

  it("does not leave top-level guidance at no_match when only the marketplace matched", async () => {
    const { http } = httpFor();
    const output = await searchSkills({ query: "摄像头 画面卡顿" }, deps({ marketplaceHttp: http, now: () => 1 }));
    expect(output.matches).toEqual([]);
    expect(output.marketplace_matches?.length).toBeGreaterThan(0);
    expect(output.guidance_kind).toBe("marketplace_only");
    expect(output.guidance).toMatch(/marketplace_matches/);
  });

  it("answers from the marketplace even when the GitHub catalog is down (source=marketplace)", async () => {
    const { http } = httpFor();
    const output = await searchSkills(
      { query: "摄像头 画面卡顿", source: "marketplace" },
      deps({
        loadCatalog: async () => {
          throw new SkillError("catalog_unavailable", "HTTP 403");

        },
        marketplaceHttp: http,
        now: () => 1,
      }),
    );
    expect(output.source).toBe("marketplace");
    expect(output.matches).toEqual([]);
    expect(output.marketplace_matches?.[0]?.name).toBe("rdk-vision-pipeline");
    expect(output.catalog_revision).toBeUndefined();
    expect(output.guidance_kind).toBe("default");
  });

  it("default all still returns marketplace results when the catalog is unavailable, with a warning", async () => {
    const { http } = httpFor();
    const output = await searchSkills(
      { query: "摄像头 画面卡顿" },
      deps({
        loadCatalog: async () => {
          throw new SkillError("catalog_unavailable", "HTTP 403");
        },
        marketplaceHttp: http,
        now: () => 1,
      }),
    );
    expect(output.marketplace_matches?.[0]?.name).toBe("rdk-vision-pipeline");
    expect(output.warnings.some((warning) => warning.startsWith("catalog_unavailable:"))).toBe(true);
  });

  it("default all keeps catalog results when the marketplace is unavailable, with a warning", async () => {
    const { http } = httpFor({
      list: async () => {
        throw new Error("HTTP 503");
      },
    });
    const output = await searchSkills({ query: "GPIO" }, deps({ marketplaceHttp: http, now: () => 1 }));
    expect(output.matches[0]?.name).toBe("rdk-gpio-40pin");
    expect(output.marketplace_matches).toBeUndefined();
    expect(output.warnings.some((warning) => warning.startsWith("marketplace_unavailable:"))).toBe(true);
  });

  it("does not touch the marketplace for source=catalog", async () => {
    const { http, calls } = httpFor();
    const output = await searchSkills({ query: "GPIO", source: "catalog" }, deps({ marketplaceHttp: http }));
    expect(output.source).toBe("catalog");
    expect(output.marketplace_matches).toBeUndefined();
    expect(calls).toEqual([]);
  });

  it("rejects catalog-only filters with source=marketplace instead of silently ignoring them", async () => {
    const { http } = httpFor();
    await expect(
      searchSkills({ query: "GPIO", source: "marketplace", task: "gpio" }, deps({ marketplaceHttp: http })),
    ).rejects.toMatchObject({ code: "invalid_input" });
  });
});

describe("get_skill source=marketplace", () => {
  it("uses the selected numeric ID even when two skills have the same display name", async () => {
    const { http, calls } = httpFor();
    const result = await getSkillDetail({ skill_id: 102, source: "marketplace" }, deps({ marketplaceHttp: http }));
    expect(result.skill_id).toBe(102);
    expect(calls).toEqual(["https://developer.d-robotics.cc/api/skills/102"]);
    const duplicate = httpFor({ list: async () => JSON.stringify({ success: true, data: {
      items: [MARKET_ITEMS[0], { ...MARKET_ITEMS[0], skillId: 103 }], total: 2,
    } }) });
    await expect(getSkillDetail({ name: DETAIL.displayName, source: "marketplace" }, deps({ marketplaceHttp: duplicate.http })))
      .rejects.toThrow(/ambiguous.*skill_id/i);
  });
  it("returns marketplace detail, version and a marketplace_zip installation", async () => {
    const { http } = httpFor();
    const result = await getSkillDetail({ name: "x5-runtime-perf-eval", source: "marketplace" }, deps({ marketplaceHttp: http }));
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
      deps({ marketplaceHttp: http }),
    );
    expect(result.content?.status).toBe("available");
    if (result.content?.status === "available") {
      expect(result.content.markdown).toContain("x5-runtime-perf-eval");
      expect(result.content.version).toBe("1.0.1");
      expect(result.content.content_hash).toHaveLength(64);
    }
    expect(result.warnings).toEqual([]);
  });

  it("reports an unknown marketplace name without falling back to the GitHub catalog", async () => {
    const { http } = httpFor();
    await expect(
      getSkillDetail({ name: "no-such-marketplace-skill", source: "marketplace" }, deps({ marketplaceHttp: http })),
    ).rejects.toMatchObject({ code: "unknown_skill" });
  });
});
