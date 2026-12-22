import { describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "./server.js";

async function withClient(
  options: NonNullable<Parameters<typeof createServer>[0]>,
): Promise<Client> {
  const server = createServer({
    ...options,
    skillDeps: {
      marketplaceHttp: async () => { throw new Error("Unexpected marketplace request"); },
      ...options.skillDeps,
    },
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "skill-server-test", version: "1.0.0" }, { capabilities: {} });
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  return client;
}

type CallToolResult = { content?: Array<{ type: string; text?: string }>; isError?: boolean; structuredContent?: unknown };

function parseText(result: CallToolResult): any {
  expect(result.isError).toBeFalsy();
  const text = result.content?.find((part) => part.type === "text")?.text;
  expect(text).toBeTruthy();
  return JSON.parse(text as string);
}

describe("MCP server: skill tools over the protocol", () => {
  it("advertises retrieval, diagnostics and local knowledge tools by default", async () => {
    const client = await withClient({});
    const tools = await client.listTools();
    const names = tools.tools.map((tool) => tool.name).sort();
    expect(names).toEqual([
      "capture_knowledge",
      "diagnose_issue",
      "get_knowledge",
      "get_page",
      "get_skill",
      "get_status",
      "knowledge_feedback",
      "knowledge_privacy",
      "list_manuals",
      "list_toc",
      "note_capture",
      "remove_knowledge",
      "resolve_task",
      "search_docs",
      "search_knowledge",
      "search_models",
      "search_skills",
    ]);
    const search = tools.tools.find((tool) => tool.name === "search_docs");
    expect(search?.inputSchema.properties).toHaveProperty("alt_queries");
    expect(search?.inputSchema.properties).toHaveProperty("verbose");
    expect(search?.description).toMatch(/colloquial/i);
    expect(search?.description).toMatch(/log/i);
    expect(search?.description).toMatch(/at most 1/);
    expect(search?.description).toMatch(/anchor/i);
    const pageTool = tools.tools.find((tool) => tool.name === "get_page");
    expect(pageTool?.inputSchema.properties).toHaveProperty("full");
    expect(pageTool?.inputSchema.properties).toHaveProperty("query");
    expect(pageTool?.description).toMatch(/6000/);
    expect(pageTool?.description).toMatch(/2000/);
    expect(pageTool?.description).toMatch(/at most 1/);
    expect(pageTool?.description).toMatch(/full/i);
    await client.close();
  });

});

describe("community marketplace source over the protocol", () => {
  const items = [
    {
      skillId: 79,
      displayName: "rdk-vision-pipeline",
      description: "Debug the vision inference pipeline: camera capture, 摄像头跑模型, 画面卡顿, 摄像头实时检测.",
      category: "CODING",
      developerSignature: "d-robotics",
      downloadCount: 5,
      updatedAt: "2026-10-12 20:44:56",
    },
  ];
  const detail = {
    skillId: 79,
    displayName: "rdk-vision-pipeline",
    description: items[0].description,
    category: "CODING",
    developerSignature: "d-robotics",
    downloadCount: 5,
    version: "1.0.1",
    updatedAt: "2026-10-12 20:44:56",
    author: { username: "qiaolongli" },
  };
  const marketplaceHttp = async (url: string) => {
    if (url.includes("/api/skills?")) {
      return JSON.stringify({ success: true, data: { items, total: 1, page: 1, pageSize: 100, totalPages: 1 } });
    }
    if (url.endsWith("/api/skills/79")) return JSON.stringify({ success: true, data: detail });
    if (url.includes("/api/skills/79/file?")) return "---\nname: rdk-vision-pipeline\nversion: 1.0.1\n---\nbody";
    throw new Error(`unexpected URL ${url}`);
  };

  it("uses the live community directory by default for search, detail and diagnostics", async () => {
    const http = vi.fn(marketplaceHttp);
    const client = await withClient({ skillDeps: { marketplaceHttp: http } });
    const search = parseText(
      (await client.callTool({ name: "search_skills", arguments: { query: "摄像头 画面卡顿" } })) as CallToolResult,
    );
    expect(search.source).toBe("marketplace");
    expect(search.matches[0]).toMatchObject({
      source: "marketplace",
      skill_id: 79,
      name: "rdk-vision-pipeline",
      source_url: "https://developer.d-robotics.cc/skills/79",
    });

    const got = parseText(
      (await client.callTool({ name: "get_skill", arguments: { skill_id: 79 } })) as CallToolResult,
    );
    expect(got.source).toBe("marketplace");
    expect(got.installation.type).toBe("marketplace_zip");
    expect(got.installation.download_url).toContain("/api/skills/79/download?version=1.0.1");
    const status = parseText(await client.callTool({ name: "get_status", arguments: { check_catalog: true } }) as CallToolResult);
    expect(status.catalog).toMatchObject({ status: "available", source: "marketplace", total: 1 });
    expect(http.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
      "/api/skills", "/api/skills/79", "/api/skills",
    ]);
    await client.close();
  });

  it("accepts explicit source=marketplace and rejects retired sources before HTTP", async () => {
    const http = vi.fn(marketplaceHttp);
    const client = await withClient({ skillDeps: { marketplaceHttp: http } });
    const search = parseText(
      (await client.callTool({ name: "search_skills", arguments: { query: "摄像头 画面卡顿", source: "marketplace" } })) as CallToolResult,
    );
    expect(search.matches[0]?.name).toBe("rdk-vision-pipeline");
    for (const source of ["catalog", "all"]) {
      const rejected = await client.callTool({ name: "search_skills", arguments: { query: "camera", source } });
      expect(rejected.isError).toBe(true);
      const detail = await client.callTool({ name: "get_skill", arguments: { skill_id: 79, source } });
      expect(detail.isError).toBe(true);
    }
    expect(http).toHaveBeenCalledOnce();
    await client.close();
  });

  it("preserves marketplace failure codes and keeps manual discovery usable", async () => {
    const client = await withClient({ skillDeps: { marketplaceHttp: async () => { throw new Error("HTTP 503"); } } });
    const result = await client.callTool({ name: "search_skills", arguments: { query: "camera" } }) as CallToolResult;
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content?.[0]?.text ?? "")).toMatchObject({
      error: { code: "marketplace_unavailable", message: expect.stringContaining("503") },
    });
    const status = parseText(await client.callTool({ name: "get_status", arguments: { check_catalog: true } }) as CallToolResult);
    expect(status.catalog).toMatchObject({ status: "unavailable", error: { code: "marketplace_unavailable" } });
    const manuals = await client.callTool({ name: "list_manuals", arguments: {} });
    expect(manuals.isError).toBeFalsy();
    await client.close();
  });
});
