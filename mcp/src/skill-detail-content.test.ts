import { describe, expect, it, vi } from "vitest";
import { getSkillDetail } from "./skill-service.js";

const detail = { skillId: 79, displayName: "camera", description: "Camera summary", version: "1.0.1" };
const detailUrl = "https://developer.d-robotics.cc/api/skills/79";
const fileUrl = detailUrl + "/file?version=1.0.1&path=SKILL.md";

function reader(markdown: () => Promise<string>) {
  return vi.fn(async (url: string) => {
    if (url === detailUrl) return JSON.stringify({ success: true, data: detail });
    if (url === fileUrl) return markdown();
    throw new Error("Unexpected URL " + url);
  });
}

describe("get_skill content integration", () => {
  it("keeps summary default and retrieves source only when explicitly requested", async () => {
    const body = "# Camera\nRequires the correct driver.";
    const marketplaceHttp = reader(async () => body);
    const summary = await getSkillDetail({ skill_id: 79 }, { marketplaceHttp });
    expect(summary).not.toHaveProperty("content");
    expect(marketplaceHttp.mock.calls).toEqual([[detailUrl]]);
    const result = await getSkillDetail({ skill_id: 79, include_content: true }, { marketplaceHttp });
    expect(marketplaceHttp.mock.calls).toEqual([[detailUrl], [detailUrl], [fileUrl]]);
    expect(result.content).toMatchObject({
      status: "available", markdown: body, version: detail.version, marketplace_skill_id: detail.skillId,
    });
    expect(result.installation).toMatchObject({
      type: "marketplace_zip", version: detail.version, requires_user_request: true,
    });
    expect(result.installation).not.toHaveProperty("command");
    expect(result.installation.note).toMatch(/workspace-pack/);
  });

  it("reports unavailable content while preserving the exact marketplace identity", async () => {
    const marketplaceHttp = reader(async () => { throw new Error("rate limited"); });
    const output = await getSkillDetail({ skill_id: 79, include_content: true }, { marketplaceHttp });
    expect(output).toMatchObject({
      name: "camera", skill_id: 79, version: detail.version,
      content: { status: "unavailable", marketplace_skill_id: 79, version: detail.version },
    });
    expect(output.warnings.join(" ")).toMatch(/content_unavailable/);
  });

  it.each([{ offset: 1 }, { max_chars: 1000 }, { expected_content_hash: "a".repeat(64) }])(
    "rejects content parameters without include_content before any read (%#)", async input => {
      const marketplaceHttp = vi.fn();
      await expect(getSkillDetail({ name: "camera", ...input }, { marketplaceHttp })).rejects.toThrow(/include_content/);
      expect(marketplaceHttp).not.toHaveBeenCalled();
    },
  );
});
