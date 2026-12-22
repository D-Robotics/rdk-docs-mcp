// Interactive, isolated MCP client for *synthetic* task trials. No external model or credentials.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { cpSync, mkdirSync, readFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { gunzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const { values } = parseArgs({ options: {
  name: { type: "string" }, task: { type: "string" }, history: { type: "string" },
  entry: { type: "string" }, raw: { type: "boolean" },
}});
const trial = name => {
  if (!/^[a-zA-Z0-9_-]{4,80}$/.test(name ?? "")) throw Error("Use a unique trial name with 4–80 simple characters.");
  return join(tmpdir(), "rdk-synthetic-" + name);
};
const home = trial(values.name);
const lab = JSON.parse(readFileSync(new URL("../eval/agent-tasks.json", import.meta.url), "utf8"));
const task = lab.tasks[values.task];
if (!task?.prompt || (values.raw && values.history)) throw Error("Select a task and a compatible profile.");
mkdirSync(home, { mode: 0o700 }); // One run per home. Never write to a real client's files.
if (values.history) cpSync(join(trial(values.history),"knowledge"), join(home,"knowledge"), { recursive: true });
const record = row => appendFileSync(join(home,"trace.jsonl"), JSON.stringify(row) + "\n");
const env = {
  HOME: home, USERPROFILE: home, RDK_KNOWLEDGE_DIR: join(home,"knowledge"), RDK_DOCS_CACHE_DIR: join(home,"cache"),
  RDK_DOCS_OFFLINE: "1", RDK_KNOWLEDGE_UPLOAD: "0", RDK_KNOWLEDGE_RECALL: "1", RDK_DOCS_COMMUNITY: "0",
};
const entry = values.entry ? resolve(values.entry) : fileURLToPath(new URL("../dist/index.js", import.meta.url));
const client = new Client({ name: "task-lab", version: "1" });
let docs;
let tools = [];
if (values.raw) {
  docs = JSON.parse(gunzipSync(readFileSync(new URL("../prebuilt/rdk-x.json.gz", import.meta.url)))).docs;
} else {
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [entry], env, stderr: "pipe" }));
  tools = (await client.listTools()).tools;
}
const log = task.logLine?.repeat(task.lines).trim();
const counters = task.fixture === "comparison" ? ["comparison"] : lab.counters;
const write = value => console.log(JSON.stringify(value));
let calls = 0, checks = 0;
try {
  record({ task: values.task, version: client.getServerVersion()?.version, tools: tools.length, history: !!values.history });
  write({ user: task.prompt, log, instructions: client.getInstructions(),
    tools: values.raw ? ["find (literal substring of offline X manual, args.text)"] : tools.map(t=>t.name),
    usage: 'One JSON per line. {"schema":"name"} is free. {"tool":"name","args":{}} invokes. Use "$LOG" as log value to pass the displayed excerpt. {"done":true} closes.',
    bench: task.fixture ? { readOnly: "Use {\"check\":\"counter name\"} to read one 10s counter", counters, limit: lab.maxChecks } : undefined,
    budget: lab.budget });
  for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    if (!line.trim()) continue;
    const start = performance.now();
    let request, result, error;
    try {
      request = JSON.parse(line);
      if (request.done) break;
      if (request.schema) {
        write(tools.find(t=>t.name===request.schema) ?? { error: "unknown tool" });
        continue;
      }
      if (++calls > lab.budget) { write({error:"Budget reached"}); break; }
      if (request.check) {
        if (!task.fixture || !counters.includes(request.check) || ++checks > lab.maxChecks) throw Error("Counter unavailable");
        result = lab.observations[task.fixture][request.check];
      } else if (values.raw) {
        if (request.tool !== "find" || !request.args?.text) throw Error("Use find with args.text");
        result = docs.filter(d=>[d.title,d.text,d.snippet].some(t=>t?.includes(request.args.text))).slice(0,5)
          .map(d=>({title:d.title,url:d.url,excerpt:(d.text || d.snippet || "").slice(0,1200)}));
      } else {
        const args = request.args ?? {};
        if (args.log === "$LOG") args.log = log;
        if (!tools.some(t=>t.name===request.tool) || /publish|submit|login|upload|community/.test(request.tool)) throw Error("Unavailable in this lab");
        const reply = await client.callTool({name:request.tool,arguments:args});
        if (reply.isError) error = "tool error";
        const text = reply.content[0].text;
        try { result = JSON.parse(text); } catch { result = text; }
      }
    } catch (err) { error = err.message; }
    const row = { request, result, error, latencyMs: Math.round(performance.now() - start) };
    record(row);
    write({ result, error, remaining: lab.budget - calls });
  }
} finally {
  if (!values.raw) await client.close();
}
