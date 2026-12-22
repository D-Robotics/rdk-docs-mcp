import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "./server.js";

async function connect(community?: boolean) {
  const server = createServer({community});
  const [a,b] = InMemoryTransport.createLinkedPair();
  const client = new Client({name:"capability-test",version:"1"});
  await Promise.all([client.connect(a),server.connect(b)]);
  return client;
}

describe("compatible capability contract", () => {
  it("advertises new fields and a human title with stable identity", async () => {
    const client = await connect();
    try {
      expect(client.getServerVersion()).toMatchObject({name:"rdk-docs",title:"RDK Docs",version:JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version});
      const {tools} = await client.listTools();
      const properties = (name:string) => tools.find(t=>t.name===name)?.inputSchema.properties;
      expect(properties("search_skills")).toHaveProperty("query");
      expect(properties("search_skills")).not.toHaveProperty("role");
      expect(properties("get_skill")).toHaveProperty("include_content");
      expect(properties("get_page")).toHaveProperty("expected_content_hash");
      const status = await client.callTool({name:"get_status",arguments:{}});
      expect(status.isError).not.toBe(true);
      expect(JSON.parse((status.content as any)[0].text).catalog.status).toBe("not_checked");
    } finally { await client.close(); }
  });

  it.each([false,true])("exposes publishing only in community mode (%s)",async community=>{
    const client=await connect(community);
    try{
      const names=(await client.listTools()).tools.map(t=>t.name);
      expect(names).toHaveLength(community ? 23 : 17);
      expect(names.includes("publish_forum_post")).toBe(community);
      const result=await client.callTool({name:"get_status",arguments:{}});
      expect(JSON.parse((result.content as any)[0].text).capabilities.community_publishing).toBe(community);
      if(!community)expect((await client.callTool({name:"community_account",arguments:{action:"status"}})).isError).toBe(true);
    }finally{await client.close()}
  });

  it("rejects misspelled constraints instead of silently discarding them", async () => {
    const client = await connect();
    try {
      const search = await client.callTool({name:"search_skills",arguments:{query:"camera",exclude_platform:["x5"]}});
      expect(search.isError).toBe(true);
      expect(JSON.stringify(search)).toMatch(/exclude_platform|unrecognized/i);
      const detail = await client.callTool({name:"get_skill",arguments:{name:"camera",include_contents:true}});
      expect(detail.isError).toBe(true);
    } finally { await client.close(); }
  });
});
