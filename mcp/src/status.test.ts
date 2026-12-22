import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { getStatus } from "./status.js";

describe("read-only capability diagnostics", () => {
  it("reports stable identifiers and new features without loading the catalog by default", async () => {
    const marketplaceHttp = vi.fn();
    const status = await getStatus({}, { marketplaceHttp });
    expect(marketplaceHttp).not.toHaveBeenCalled();
    expect(status.display_name).toBe("RDK Docs");
    expect(status.package_name).toBe("rdk-docs-mcp");
    expect(status.server_id).toBe("rdk-docs");
    expect(status.version).toBe(JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version);
    expect(status.capabilities.structured_skill_search).toBe(false);
    expect(status.capabilities.skill_content).toBe(true);
    expect(status.capabilities.document_continuation).toBe(true);
    expect(status.catalog.status).toBe("not_checked");
    expect(status.build_id).toMatch(/^[a-f0-9]{16}$/);
    expect((await getStatus()).build_id).toBe(status.build_id);
    expect(status.index.packaged_manuals).toBeGreaterThan(0);
    expect(status.capabilities).toMatchObject({ task_routing: true, issue_diagnosis: true,
      knowledge_feedback: true, exact_board: true, model_deployment: true });
  });

  it("keeps capabilities visible when an explicitly requested catalog check fails", async () => {
    const status = await getStatus({ check_catalog: true }, {
      marketplaceHttp: async () => { throw new Error("HTTP 503"); },
    });
    expect(status.capabilities.structured_skill_search).toBe(false);
    expect(status.catalog).toMatchObject({status:"unavailable", error:{code:"marketplace_unavailable"}});
  });

  it("reports the live marketplace source, total and observation time", async () => {
    const marketplaceHttp = vi.fn(async () => JSON.stringify({ success: true, data: { items: [], total: 0 } }));
    const status = await getStatus({check_catalog:true}, {marketplaceHttp, now: () => 0});
    expect(marketplaceHttp).toHaveBeenCalledOnce();
    expect(status.catalog).toMatchObject({status:"available",source:"marketplace",total:0,fetched_at:"1970-01-01T00:00:00.000Z"});
  });
});
