import { describe, expect, it } from "vitest";
import { buildMatcher, skillQueryTokens } from "./skill-search.js";
import { searchMarketplaceSkills, type MarketplaceSkill } from "./skill-marketplace.js";

describe("Skill query matching", () => {
  it("joins spaced or hyphenated part numbers and deduplicates case variants", () => {
    expect(skillQueryTokens("GPIO gpio 40 pin 40-PIN 40PIN")).toEqual(["gpio", "pin", "40pin"]);
  });

  it("bridges Chinese task terms and English word forms", () => {
    expect(skillQueryTokens("请问怎么量化部署？")).toEqual(expect.arrayContaining(["量化", "部署", "quant", "deploy"]));
    expect(skillQueryTokens("quantization deployed training calibrating diagnostics"))
      .toEqual(["quant", "deploy", "training", "calibration", "diagnostic"]);
  });

  it.each(["!!!", "123", "如何", "请问怎么用"])("ignores queries without useful terms (%s)", query => {
    expect(skillQueryTokens(query)).toEqual([]);
    expect(searchMarketplaceSkills([], query)).toMatchObject({ matches: [], guidance_kind: "invalid_input" });
  });

  it("matches short tokens on boundaries, stems as prefixes and punctuation literally", () => {
    expect(buildMatcher("qat").test("x5-qat-deploy")).toBe(true);
    expect(buildMatcher("qat").test("qatari")).toBe(false);
    expect(buildMatcher("quant").test("quantized")).toBe(true);
    expect(buildMatcher("quant").test("prequantized")).toBe(false);
    expect(buildMatcher("hobot.gpio").test("hobotXgpio")).toBe(false);
    expect(buildMatcher("量化").test("量化部署")).toBe(true);
  });
});

describe("marketplace ranking and evidence", () => {
  const gpio: MarketplaceSkill = {
    skillId: 1, displayName: "rdk-gpio-40pin", description: "Use Hobot.GPIO with 40PIN on RDK boards.",
    category: "CODING", developerSignature: "developer", downloadCount: 2,
  };
  const items = [
    { ...gpio, skillId: 2, displayName: "x5-accuracy-diagnostics", description: "X5 精度诊断" },
    { ...gpio, skillId: 3, displayName: "gpio-guide", description: "See rdk-gpio-40pin.", downloadCount: 100 },
    gpio,
  ];

  it("applies the limit after ranking exact names above popular mentions", () => {
    const { matches } = searchMarketplaceSkills(items, "rdk-gpio-40pin", 1);
    expect(matches).toMatchObject([{ skill_id: 1, match_reason: expect.stringContaining("exact") }]);
  });

  it("requires task evidence and retains board-agnostic matches with unknown compatibility", () => {
    const { matches } = searchMarketplaceSkills(items, "X5 40PIN GPIO");
    expect(matches.map(hit => hit.skill_id)).toEqual([1, 3]);
    for (const hit of matches) {
      expect(hit.platform_scope).toBe("unknown");
      expect(hit.matched_terms).toEqual(expect.arrayContaining(["gpio", "40pin"]));
      expect(hit.match_reason).toBeTruthy();
    }
  });

  it("matches Chinese task descriptions and preserves exact target constraints", () => {
    expect(searchMarketplaceSkills(items, "如何做精度诊断", 5, "x5").matches)
      .toMatchObject([{ skill_id: 2, platform_scope: "matched-board" }]);
    expect(searchMarketplaceSkills(items, "精度诊断", 5, "s100").matches).toEqual([]);
  });
});
