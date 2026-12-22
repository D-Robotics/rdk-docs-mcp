import { describe, expect, it } from "vitest";
import { COMPACT_RESULT_CHARS, compactSearchResult } from "./present.js";
import type { SearchHit } from "./types.js";

function hit(index: number): SearchHit {
  return {
    title: `章节 ${index}`,
    url: `https://developer.d-robotics.cc/rdk_x_doc/FAQ/hardware_and_system#q${index}-很长的锚点标题`,
    manual: "rdk-x",
    snippet: "甲".repeat(800),
    score: 10 - index,
    source: "docs",
    coverage: 1,
    confidence: 0.9,
    board: "x5",
  };
}

describe("compactSearchResult", () => {
  it("preserves useful excerpts and board warnings when many manuals fall back together", () => {
    const warnings = Array.from({ length: 15 }, (_, i) =>
      `Live index for manual-${i} failed; used the packaged snapshot (built 2 days ago): timed out after 1800ms`);
    const compact = compactSearchResult({
      hits: [0, 1, 2, 3, 4].map(hit), ambiguousBoard: false, noGoodMatch: false,
      warnings: ["Check S100P separately.", ...warnings],
    }, { capChars: COMPACT_RESULT_CHARS });
    expect(compact.warnings).toHaveLength(2);
    expect(compact.warnings[0]).toMatch(/S100P/);
    expect(compact.warnings[1]).toMatch(/15.*packaged snapshot/);
    expect(compact.hits[0]?.snippet.length).toBeGreaterThan(40);
    expect(JSON.stringify(compact, null, 2).length).toBeLessThanOrEqual(COMPACT_RESULT_CHARS);
  });
  it("preserves quality, alias evidence and abstention under a compact budget", () => {
    const compact = compactSearchResult({
      hits: [{ ...hit(1), matchedVia: "alias" }],
      ambiguousBoard: false,
      noGoodMatch: false,
      warnings: [],
      matchQuality: "weak",
      confidence: 0.25,
    });
    expect(compact).toMatchObject({ matchQuality: "weak", confidence: 0.25 });
    expect(compact.hits[0]?.matchedVia).toBe("alias");
    expect(compact.guidance).toMatch(/weak/i);
  });
  it("keeps title, page url, anchor, and a short snippet inside the default budget", () => {
    const compact = compactSearchResult(
      {
        hits: [0, 1, 2, 3, 4].map(hit),
        ambiguousBoard: false,
        noGoodMatch: false,
        warnings: [],
      },
      { capChars: COMPACT_RESULT_CHARS },
    );
    expect(compact.hits).toHaveLength(5);
    expect(compact.hits[0]?.url).not.toContain("#");
    expect(compact.hits[0]?.anchor).toContain("q0");
    expect(compact.hits[0]?.snippet.length).toBeLessThanOrEqual(200);
    expect(compact.hits[0]).not.toHaveProperty("score");
    expect(JSON.stringify(compact, null, 2).length).toBeLessThanOrEqual(COMPACT_RESULT_CHARS);
    expect(compact.guidance).toMatch(/1–2/);
  });
});
