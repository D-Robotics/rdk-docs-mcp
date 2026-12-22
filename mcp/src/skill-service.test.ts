import { describe, expect, it, vi } from "vitest";
import { getSkillDetail, searchSkills } from "./skill-service.js";

describe("Skill service input boundaries", () => {
  it.each([
    { query: "   " },
    { query: "x".repeat(501) },
    { query: "GPIO", limit: 0 },
    { query: "GPIO", limit: 21 },
    { query: "GPIO", limit: 2.5 },
  ])("rejects invalid queries and limits before reading the marketplace (%#)", async input => {
    const marketplaceHttp = vi.fn();
    await expect(searchSkills(input, { marketplaceHttp })).rejects.toMatchObject({ code: "invalid_input" });
    expect(marketplaceHttp).not.toHaveBeenCalled();
  });

  it.each([
    { task: "gpio" }, { role: "step" }, { platform: "x5" }, { workflow: "ptq" },
    { exclude_platforms: ["s100"] }, { pack: "device" }, { install_type: "flat" },
  ])("rejects retired filters before reading the marketplace (%#)", async filter => {
    const marketplaceHttp = vi.fn();
    await expect(searchSkills({ query: "GPIO", ...filter }, { marketplaceHttp }))
      .rejects.toMatchObject({ code: "invalid_input" });
    expect(marketplaceHttp).not.toHaveBeenCalled();
  });

  it.each([
    {}, { name: " " }, { skill_id: 0 }, { skill_id: -1 }, { skill_id: 1.5 },
    { skill_id: Number.MAX_SAFE_INTEGER + 1 }, { skill_id: 1, name: "GPIO" },
  ])("requires one exact name or positive integer ID before fetching (%#)", async input => {
    const marketplaceHttp = vi.fn();
    await expect(getSkillDetail(input, { marketplaceHttp })).rejects.toMatchObject({ code: "invalid_input" });
    expect(marketplaceHttp).not.toHaveBeenCalled();
  });
});
