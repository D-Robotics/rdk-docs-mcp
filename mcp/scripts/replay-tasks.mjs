// Replay real input arguments from isolated synthetic trials. This tests the
// server's behavior on a fixed trace, not whether an Agent chooses these tools.
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const load = name => JSON.parse(readFileSync(new URL("../eval/"+name,import.meta.url),"utf8"));
const lab = load("agent-tasks.json");
const replay = load("trial-replay.json");
const home = mkdtempSync(join(tmpdir(),"rdk-replay-"));
const entry = process.argv[2] ? resolve(process.argv[2]) : fileURLToPath(new URL("../dist/index.js",import.meta.url));
const env = {
  HOME:home, USERPROFILE:home, RDK_KNOWLEDGE_DIR:join(home,"archive"), RDK_DOCS_CACHE_DIR:join(home,"cache"),
  RDK_DOCS_OFFLINE:"1", RDK_KNOWLEDGE_UPLOAD:"0", RDK_KNOWLEDGE_RECALL:"1", RDK_DOCS_COMMUNITY:"0",
};
async function session(run) {
  const client = new Client({name:"trial-replay",version:"1"});
  try {
    await client.connect(new StdioClientTransport({command:process.execPath,args:[entry],env,stderr:"pipe"}));
    return await run(async (name,args)=>{
      const res = await client.callTool({name,arguments:args});
      assert(!res.isError,res.content[0].text);
      return JSON.parse(res.content[0].text);
    });
  } finally { await client.close(); }
}
const request = name => {
  const task = lab.tasks[name];
  const log = task.logLine.repeat(task.lines).trim();
  assert(log.length>300);
  return { ...replay[name], log };
};
try {
  for (const run of replay.runs) {
    assert(run.actions.length <= lab.budget);
    assert(run.actions.filter(action=>action.check).length <= lab.maxChecks);
    for (const action of run.actions) {
      assert(Number.isFinite(action.ms) && action.ms >= 0);
      if (action.check) assert.equal(action.observation,lab.observations[lab.tasks[run.task].fixture][action.check]);
    }
  }
  const repeat = request("repeat");
  const saved = await session(async call=>{
    assert.equal((await call("resolve_task",repeat)).local_matches,undefined);
    const result = await call("capture_knowledge",replay.capture);
    assert(result.path && result.status === "verified");
    return result.path;
  });
  await session(async call=>{
    const first = await call("resolve_task",repeat);
    assert.equal(first.local_matches?.[0].path,saved);
    assert.equal(first.next.tool,"get_knowledge");
    const content = await call(first.next.tool,first.next.arguments);
    assert.equal(content.available,true);
    assert.equal(content.evidence,replay.capture.evidence);
    assert.equal((await call("resolve_task",request("different"))).local_matches,undefined);
    assert.equal((await call("resolve_task",{...repeat,log:repeat.log+"\nUbuntu 24.04"})).local_matches,undefined);
    const feedback_id = first.local_matches[0].feedback_id;
    assert((await call("knowledge_feedback",{feedback_id,outcome:"failed"})).recorded);
    assert.equal((await call("knowledge_privacy",{action:"status"})).pending,0);
  });
  await session(async call=>assert.equal((await call("resolve_task",repeat)).local_matches,undefined));
  console.log("PASS",replay.runs.length,"traces, 3 sessions: empty, capture, verified reuse, conflicting board/OS, failed feedback");
} finally { rmSync(home,{recursive:true,force:true}); }
