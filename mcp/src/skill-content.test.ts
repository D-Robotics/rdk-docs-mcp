import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchSkillText, MAX_SKILL_BYTES } from "./skill-content.js";
import { marketplaceSkillFileUrl, readMarketplaceSkillContent } from "./skill-marketplace.js";

const skill = { skillId: 79, version: "1.0.1" };
const source = marketplaceSkillFileUrl(skill.skillId, skill.version);
afterEach(() => vi.unstubAllGlobals());

describe("version-bound Skill content", () => {
  it("supports consistent continuation and rejects a changed source", async () => {
    const http = vi.fn(async () => "a".repeat(1000) + "remaining");
    const first = await readMarketplaceSkillContent(skill, { max_chars: 1000 }, http);
    expect(http).toHaveBeenCalledWith("https://developer.d-robotics.cc/api/skills/79/file?version=1.0.1&path=SKILL.md");
    expect(first.status).toBe("available");
    if (first.status !== "available") throw new Error("Expected content");
    expect(first.next_offset).toBe(1000);
    const continuation = { offset: 1000, expected_content_hash: first.content_hash };
    const second = await readMarketplaceSkillContent(skill, continuation, http);
    expect(second).toMatchObject({ status: "available", markdown: "remaining", next_offset: null });
    await expect(readMarketplaceSkillContent(skill, continuation, async () => "b".repeat(1010)))
      .rejects.toMatchObject({ code: "invalid_input", message: expect.stringContaining("changed") });
  });

  it("keeps content failure explicit and never substitutes a summary", async () => {
    const output = await readMarketplaceSkillContent(skill, {}, async () => { throw new Error("HTTP 404"); });
    expect(output).toMatchObject({
      status: "unavailable", error: { code: "content_unavailable", message: expect.stringContaining("HTTP 404") },
    });
    expect(output).not.toHaveProperty("markdown");
  });

  it.each([
    { offset: 10 }, { offset: -1 }, { expected_content_hash: "invalid" }, { max_chars: 999 }, { max_chars: 40001 },
  ])("rejects bad continuation input before fetching (%#)", async input => {
    const http = vi.fn(async () => "text");
    await expect(readMarketplaceSkillContent(skill, input, http)).rejects.toMatchObject({ code: "invalid_input" });
    expect(http).not.toHaveBeenCalled();
  });

  it("counts UTF-8 bytes even when the server omits Content-Length", async () => {
    const body = "板".repeat(Math.ceil(MAX_SKILL_BYTES / 3));
    vi.stubGlobal("fetch", vi.fn(async () => new Response(body)));
    await expect(fetchSkillText(source)).rejects.toThrow(/limit/i);
    expect(await readMarketplaceSkillContent(skill, {}, async () => body)).toMatchObject({ status: "unavailable" });
  });

  it("rejects an oversized advertised length before reading the body", async () => {
    const response = new Response("short", { headers: { "content-length": String(MAX_SKILL_BYTES + 1) } });
    const cancel = vi.spyOn(response.body!, "cancel");
    vi.stubGlobal("fetch", vi.fn(async () => response));
    await expect(fetchSkillText(source)).rejects.toThrow(/limit/i);
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("accepts exactly one MiB and sends only the expected public read headers", async () => {
    const fetch = vi.fn(async () => new Response("a".repeat(MAX_SKILL_BYTES)));
    vi.stubGlobal("fetch", fetch);
    expect(await fetchSkillText(source)).toHaveLength(MAX_SKILL_BYTES);
    expect(fetch).toHaveBeenCalledWith(source, expect.objectContaining({
      headers: { Accept: "text/plain" }, redirect: "error", cache: "no-store",
    }));
  });

  it("rejects failed HTTP responses and blank content", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("not found", { status: 404 })));
    await expect(fetchSkillText(source)).rejects.toThrow(/404/);
    expect(await readMarketplaceSkillContent(skill, {}, async () => "  ")).toMatchObject({ status: "unavailable" });
  });
});
