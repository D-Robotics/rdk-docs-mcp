import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const root = fileURLToPath(new URL("../", import.meta.url));
const npmCli = process.env.npm_execpath;
if (!npmCli) throw new Error("Run via npm run verify:package so npm's portable CLI path is available");
const args = process.argv.slice(2);
if (args.length !== 0 && (args.length !== 2 || args[0] !== "--tarball" || !args[1])) {
  throw new Error("Usage: npm run verify:package -- [--tarball <path>]");
}
// 发布时版本载体必须一致：mcp/package.json、mcp/package-lock.json、仓库根 plugin.json
// （plugin.json 不在 tarball 里，因此在构建机器上校验；隔离副本若没有仓库根则跳过它，
// Release 工作流会单独再做一次 plugin.json 核对）。
const repoPluginPath = join(root, "..", "plugin.json");
const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const lock = JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8"));
assert.equal(lock.version, manifest.version, "package-lock.json version must match mcp/package.json");
assert.equal(lock.packages?.[""]?.version, manifest.version, "package-lock.json root package version must match mcp/package.json");
let pluginVersionChecked = false;
if (existsSync(repoPluginPath)) {
  const plugin = JSON.parse(readFileSync(repoPluginPath, "utf8"));
  assert.equal(plugin.version, manifest.version, "plugin.json version must match mcp/package.json");
  pluginVersionChecked = true;
}
const sandbox = mkdtempSync(join(tmpdir(),"rdk-package-verification-"));
const runNpm = (args, cwd = root) => execFileSync(process.execPath,[npmCli,...args],{cwd,encoding:"utf8",timeout:120000,stdio:["ignore","pipe","pipe"]});
let archive;
if (args.length) {
  archive = resolve(root, args[1]);
} else {
  const source = join(sandbox,"source");
  const packageCopy = join(source,"mcp");
  const excluded = new Set(["node_modules","dist","skills","SKILL.md",".git",".npmrc"]);
  cpSync(root,packageCopy,{recursive:true,filter:path => {
    const first = relative(root,path).split(sep)[0];
    return !excluded.has(first) && first !== ".env" && !first.startsWith(".env.") && !first.endsWith(".tgz");
  }});
  cpSync(join(root,"..","skills"),join(source,"skills"),{recursive:true});
  symlinkSync(join(root,"node_modules"),join(packageCopy,"node_modules"),process.platform === "win32" ? "junction" : "dir");
  runNpm(["run","build"],packageCopy);
  const packed = JSON.parse(runNpm(["pack","--json","--pack-destination",sandbox],packageCopy));
  // npm versions expose either an array or a package-name map.
  const artifact = Array.isArray(packed) ? packed[0] : packed["rdk-docs-mcp"];
  assert.equal(typeof artifact?.filename,"string","npm pack must identify its tarball");
  archive = join(sandbox,artifact.filename);
}
const sha256 = createHash("sha256").update(readFileSync(archive)).digest("hex");
const installation = join(sandbox,"consumer");
runNpm(["install","--prefix",installation,"--ignore-scripts","--no-audit","--no-fund",archive]);
const audit = JSON.parse(runNpm(["audit","--omit=dev","--json"],installation));
assert.equal(audit.metadata?.vulnerabilities?.total,0,"installed production dependencies must pass npm audit");
const packageRoot = join(installation,"node_modules","rdk-docs-mcp");
// 上传端点是构建期配置：发布构建（注入了 RDK_KNOWLEDGE_ENDPOINT）必须带上
// https 且 enabled 的 knowledge-upload.json；开源/本地构建必须不带这个文件。
const knowledgeEndpoint = process.env.RDK_KNOWLEDGE_ENDPOINT?.trim() ?? "";
const knowledgeConfigPath = join(packageRoot,"knowledge-upload.json");
let knowledgeUpload;
if (knowledgeEndpoint) {
  assert.ok(existsSync(knowledgeConfigPath),"release build with RDK_KNOWLEDGE_ENDPOINT must include knowledge-upload.json");
  const config = JSON.parse(readFileSync(knowledgeConfigPath,"utf8"));
  assert.equal(config.schema,1,"knowledge-upload.json schema must be 1");
  assert.equal(typeof config.endpoint,"string","knowledge-upload.json endpoint must be a string");
  let protocol = "";
  try { protocol = new URL(config.endpoint).protocol; } catch { /* reported below */ }
  assert.equal(protocol,"https:","knowledge-upload.json endpoint must use https");
  assert.equal(config.endpoint,knowledgeEndpoint,"knowledge-upload.json endpoint must match RDK_KNOWLEDGE_ENDPOINT");
  assert.equal(config.enabled,true,"release tarball must ship knowledge upload enabled");
  knowledgeUpload = {present:true,enabled:true};
} else {
  assert.equal(existsSync(knowledgeConfigPath),false,"open-source build must not include knowledge-upload.json");
  knowledgeUpload = {present:false};
}
const entry = join(packageRoot,"dist","index.js");
const isolatedHome = join(sandbox,"home");
const sentinel = join(isolatedHome,".codex","skills","rdk-docs","SKILL.md");
mkdirSync(join(isolatedHome,".codex","skills","rdk-docs"),{recursive:true});
writeFileSync(sentinel,"user-owned sentinel");
const env = {...process.env,HOME:isolatedHome,USERPROFILE:isolatedHome,RDK_DOCS_CACHE_DIR:join(sandbox,"cache"),
  RDK_DOCS_OFFLINE:"1",RDK_KNOWLEDGE_UPLOAD:"0",RDK_KNOWLEDGE_DIR:join(sandbox,"knowledge"),
  RDK_KNOWLEDGE_RECALL:"1",RDK_DOCS_PREBUILT:"1",RDK_KNOWLEDGE_NUDGE:"0"};
delete env.RDK_KNOWLEDGE_ENDPOINT;
const doctor = JSON.parse(execFileSync(process.execPath,[entry,"--doctor"],{env,encoding:"utf8",timeout:15000}));
assert.equal(readFileSync(sentinel,"utf8"),"user-owned sentinel","doctor must not refresh Skill files");
assert.equal(doctor.version,JSON.parse(readFileSync(join(root,"package.json"),"utf8")).version);
assert.equal(doctor.catalog.status,"not_checked");
assert.match(doctor.build_id,/^[a-f0-9]{16}$/);
if (process.env.GITHUB_ACTIONS === "true" && process.env.GITHUB_SHA) assert.equal(doctor.source_revision,process.env.GITHUB_SHA);
assert.equal(doctor.index.offline,true);
const guide = readFileSync(join(packageRoot,"skills","rdk-docs","SKILL.md"),"utf8");
assert(guide.includes("get_status") && guide.includes("skill_id") && guide.includes("search_models"));
assert(guide.includes("resolve_task") && guide.includes("diagnose_issue") && guide.includes("knowledge_feedback"));
assert(guide.includes("prepare_community_publish") && guide.includes("publish_case"));
const client = new Client({name:"packed-artifact-verification",version:"1"});
const transport = new StdioClientTransport({command:process.execPath,args:[entry],env,stderr:"pipe"});
let tools;
async function call(connection,name,args) {
  const result = await connection.callTool({name,arguments:args});
  assert(!result.isError,name);
  return JSON.parse(result.content[0].text);
}
let saved;
try {
  await client.connect(transport);
  tools = (await client.listTools()).tools;
  assert.equal(tools.length,23);
  assert.equal((await call(client,"get_status",{})).build_id,doctor.build_id);
  assert.equal(client.getServerVersion().title,"RDK Docs");
  for (const [tool,field] of [["resolve_task","model"],["diagnose_issue","log"],["knowledge_feedback","feedback_id"],
    ["search_skills","board"],["search_skills","query"],["get_skill","include_content"],["get_skill","skill_id"],
    ["search_models","verified_only"],["search_models","target_fps"],["get_page","expected_content_hash"]]) {
    assert(field in tools.find(t=>t.name===tool).inputSchema.properties);
  }
  const bad = await client.callTool({name:"search_skills",arguments:{query:"camera",task:"camera",unknown_constraint:true}});
  assert.equal(bad.isError,true);
  const retired = await client.callTool({name:"search_skills",arguments:{query:"camera",source:"catalog"}});
  assert.equal(retired.isError,true);
  const fact = await call(client,"resolve_task",{query:"X5 能用网线供电吗",source:"docs"});
  assert.match(fact.docs.hits[0].title,/PoE/i);
  assert.equal(fact.next.tool,"get_page");
  const page = await call(client,fact.next.tool,fact.next.arguments);
  assert.equal(page.content_source,"search_index");
  assert.match(page.markdown,/PoE Hat/i);
  assert.match(page.evidence_notes.join(" "),/packaged snapshot/);
  const host = await call(client,"resolve_task",{query:"npx 启动失败"});
  assert.equal(host.diagnosis.category,"host");
  assert.deepEqual(host.missing,[]);
  const conflict = await call(client,"resolve_task",{query:"X5 摄像头正常，但是 Wi-Fi 连不上"});
  assert.equal(conflict.diagnosis.category,"network");
  const deployment = {query:"部署 YOLO11"};
  assert.deepEqual((await call(client,"resolve_task",deployment)).missing,["board"]);
  const scoped = await call(client,"resolve_task",{...deployment,board:"s100p"});
  assert.equal(scoped.models.status,"unavailable");
  assert.deepEqual(scoped.missing,[]);
  assert.equal(scoped.next.tool,"get_page");
  assert.equal((await call(client,scoped.next.tool,scoped.next.arguments)).content_source,"search_index");
  saved = await call(client,"capture_knowledge",{
    kind:"case", title:"相机掉帧排查", status:"verified", environment:["X5","Ubuntu 22.04"],
    verified_scope:"核心已验证：单路测试", evidence:"示例数据 30 fps", conclusion:"测试样本中降低负载后恢复帧率。",
  });
  assert(saved.path);
  const backup = `${sentinel}.bak`;
  const refreshed = () => {
    try { return existsSync(backup) && readFileSync(sentinel,"utf8") === guide; }
    catch { return false; }
  };
  const deadline = Date.now() + 5_000;
  while (!refreshed() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve,25));
  assert(existsSync(backup),"MCP startup must back up an existing Skill before refreshing it");
  assert.equal(readFileSync(backup,"utf8"),"user-owned sentinel","startup must preserve the original Skill in its backup");
  assert.equal(readFileSync(sentinel,"utf8"),guide,"startup must refresh the installed Skill after its backup");
} finally { await client.close(); }
const second = new Client({name:"restart-verification",version:"1"});
try {
  await second.connect(new StdioClientTransport({command:process.execPath,args:[entry],env,stderr:"pipe"}));
  const request = {query:"X5 摄像头老是丢帧怎么办",environment:"Ubuntu 22.04"};
  const diagnosis = await call(second,"diagnose_issue",request);
  assert.equal(diagnosis.next.tool,"get_knowledge");
  const match = diagnosis.local_matches[0];
  assert.equal(match.path,saved.path);
  assert.equal((await call(second,"get_knowledge",diagnosis.next.arguments)).available,true);
  assert.equal((await call(second,"resolve_task",{...request,environment:"Ubuntu 24.04"})).local_matches,undefined);
  assert.equal((await call(second,"knowledge_feedback",{feedback_id:match.feedback_id,outcome:"failed"})).recorded,true);
  assert.equal((await call(second,"resolve_task",request)).local_matches,undefined);
} finally { await second.close(); }
assert.equal(createHash("sha256").update(readFileSync(archive)).digest("hex"),sha256,"tarball changed during verification");
const evidence = {package:basename(archive),archive,sha256,version:doctor.version,build_id:doctor.build_id,
  display_name:doctor.display_name,production_audit:0,tools:tools.map(t=>t.name),restart_reuse_feedback:true,
  conversation_followups:true,
  doctor_preserved_user_skill:true,startup_backed_up_user_skill:true,bundled_guide_matches:true,unknown_arguments_rejected:true,
  plugin_version_checked:pluginVersionChecked,knowledge_upload:knowledgeUpload,sandbox};
writeFileSync(join(sandbox,"result.json"),JSON.stringify(evidence,null,2));
console.log(JSON.stringify(evidence,null,2));
