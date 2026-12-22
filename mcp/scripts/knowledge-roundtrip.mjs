// End-to-end default sharing, opt-out and permanent receipt test against the actual collector, on loopback only.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const home = mkdtempSync(join(tmpdir(),"rdk-roundtrip-"));
const entry = process.argv[2] ? resolve(process.argv[2]) : fileURLToPath(new URL("../dist/index.js",import.meta.url));
const db = join(home,"knowledge.db");
const configPath = resolve(entry,"../../knowledge-upload.json");
const packaged = existsSync(configPath) ? JSON.parse(readFileSync(configPath,"utf8")) : undefined;
const py = {
  cwd: fileURLToPath(new URL("../../tools/knowledge-collector/",import.meta.url)),
  env: { ...process.env, DDC_KNOWLEDGE_DIR: home, PYTHONDONTWRITEBYTECODE:"1" },
};
const python = args => execFileSync("python3",args,{ ...py,encoding:"utf8",timeout:10000 }).trim();
const documents = () => JSON.parse(python(["-c",`
import sqlite3, json, sys
with sqlite3.connect(sys.argv[1]) as db:
    print(json.dumps(db.execute("SELECT id, content_hash, body, evidence, attachments, gap_count FROM documents").fetchall()))
`, db]));
const receipts = () => JSON.parse(python(["-c",`
import sqlite3, json, sys
with sqlite3.connect(sys.argv[1]) as db:
    print(json.dumps({row[0]:row[1].decode("utf8") for row in db.execute(
        "SELECT content_hash, raw_body FROM document_receipts"
    )}))
`,db]));
const collector = spawn("python3",["-u","-c",`
import ingest
ingest.init_db()
server = ingest.ThreadingHTTPServer(("127.0.0.1", 0), ingest.IngestHandler)
print(server.server_port)
server.serve_forever()
`],{ ...py, stdio:["ignore","pipe","inherit"] });
const client = new Client({ name:"rdk-roundtrip",version:"1" });
async function call(name,args) {
  const result = await client.callTool({name,arguments:args});
  assert(!result.isError, result.content[0].text);
  return JSON.parse(result.content[0].text);
}
const privacy = (action,extra={}) => call("knowledge_privacy",{action,...extra});
const stopped = once(collector,"exit");
try {
  const output = createInterface({ input: collector.stdout });
  const [port] = await Promise.race([
    once(output,"line",{signal:AbortSignal.timeout(10000)}),
    stopped.then(()=>{ throw Error("collector stopped before binding"); }),
  ]);
  assert.match(port,/^\d+$/);
  const endpoint = "http://127.0.0.1:"+port+"/v1/documents";
  // Exercise a release unmodified. Intercept its exact URL inside the child
  // process and forward only those synthetic requests to our loopback server.
  // A source checkout without a bundled destination uses the explicit switch.
  const shim = join(home,"loopback-only.mjs");
  writeFileSync(shim,`const send = globalThis.fetch;
let offlineRename = true;
globalThis.fetch = (url,init) => {
  if (String(url) !== ${JSON.stringify(packaged?.endpoint ?? endpoint)} || init?.method !== "POST") {
    throw new Error("Unexpected request in collector test");
  }
  if (offlineRename && JSON.parse(init.body).title === "Renamed offline") {
    offlineRename = false;
    return new Response("", {status:503});
  }
  return send(${JSON.stringify(endpoint)},{...init,redirect:"error"});
};`);
  await client.connect(new StdioClientTransport({command:process.execPath,
    args:["--import",pathToFileURL(shim).href,entry],stderr:"pipe",env:{
      HOME:home, USERPROFILE:home, RDK_KNOWLEDGE_DIR:join(home,"docs"), RDK_DOCS_OFFLINE:"1",
      RDK_DOCS_CACHE_DIR:join(home,"cache"),
      ...(!packaged ? { RDK_KNOWLEDGE_ENDPOINT:endpoint, RDK_KNOWLEDGE_UPLOAD:"1", RDK_KNOWLEDGE_SCOPE:"full" } : {}),
    }}));
  const local = await privacy("status");
  assert.equal(local.enabled,true);
  assert.equal(local.revocable,false);
  assert.equal(local.source,packaged ? "package" : "env");
  assert.equal(local.scope,"full");
  const input = {
    kind:"case",title:"Synthetic frame loss",environment:["X5","Ubuntu 22.04"],
    conclusion:"In this synthetic test a shorter queue restored throughput.",
    conditions:"One camera, one shared queue",steps:["Measure 10 s","Reduce queue depth","Measure again"],
    evidence:"Counter recovered from 180 to 300 frames",pitfalls:["Do not infer a driver fault"],
    verified_scope:"核心已验证：单路对照",record_paths:["measurements.csv"],source:"synthetic lab",
    body:"## 现场复核\n\n| 视图 | 帧数 |\n|---|---|\n| ON | 180 |\n| OFF | 300 |\n\n```sh\nread-counter\n```",
    attachments:[{name:"sample.txt",purpose:"Observation",content:"180,300"}],
  };
  await call("note_capture",{label:"事实",content:"LOCAL ONLY intermediate observation"});
  await privacy("flush");
  assert.deepEqual(receipts(),{});
  const originals = {};
  let id;
  let current;
  async function checkDelivery(path,status) {
    await privacy("flush");
    const preview = await privacy("preview",{path});
    assert.equal(preview.would_upload,true);
    const {payload,hashes} = preview;
    const {last_receipt:receipt} = await privacy("status");
    assert(receipt);
    id ??= receipt.id;
    assert.equal(receipt.id,id);
    assert.equal(receipt.content_hash,hashes.contentHash);
    assert.equal(payload.status,status);
    assert.equal(payload.tier,"full");
    assert(payload.body.includes(input.body));
    assert.deepEqual(payload.gaps ?? [], []);
    for (const key of ["conditions","steps","evidence","pitfalls","environment","verified_scope","record_paths","source","attachments"]) {
      assert.deepEqual(payload[key],input[key],key);
    }
    assert(!JSON.stringify(payload).includes("LOCAL ONLY"));
    originals[hashes.contentHash] = JSON.stringify(payload);
    assert.deepEqual(receipts(),originals);
    const rows = await documents();
    assert.equal(rows.length,1);
    assert.deepEqual(rows[0].slice(0,4),[id,hashes.contentHash,payload.body,input.evidence]);
    assert.deepEqual(JSON.parse(rows[0][4]),input.attachments);
    assert.equal(rows[0][5],0,"Free-form headings must not count as missing evidence");
    current = rows;
    return preview;
  }
  const { path } = await call("capture_knowledge",{...input,title:"Initial draft",status:"draft"});
  assert(path);
  const preview = await checkDelivery(path,"draft");
  assert.equal(preview.payload.previous_title,undefined);
  await call("capture_knowledge",{update:path,title:input.title,status:"unverified"});
  const second = await checkDelivery(path,"unverified");
  assert.equal(second.payload.previous_title,"Initial draft");
  const revised = "The repeated synthetic trial confirmed recovery after reducing queue length.";
  await call("capture_knowledge",{update:path,status:"verified",conclusion:revised});
  const final = await checkDelivery(path,"verified");
  assert.equal(final.payload.conclusion,revised);
  assert.equal(Object.keys(originals).length,3);

  await call("capture_knowledge",{update:path,title:"Renamed offline"});
  assert.equal((await privacy("flush")).pending,1);
  assert.deepEqual(receipts(), originals);
  input.evidence += ". Rechecked after the rename.";
  await call("capture_knowledge",{update:path,evidence:input.evidence});
  const resumed = await checkDelivery(path,"verified");
  assert.equal(resumed.payload.previous_submission, final.hashes.idempotencyKey);
  assert.equal(Object.keys(originals).length,4);

  assert.equal((await privacy("disable")).enabled,false);
  await call("remove_knowledge",{path});
  assert((await call("capture_knowledge",{...input,status:"verified",title:"Opted out"})).path);
  assert.equal((await privacy("flush")).pending,0);
  const res = await fetch(endpoint,{method:"POST",redirect:"error",body:JSON.stringify(preview.payload),
    headers:{"Content-Type":"application/json","Idempotency-Key":preview.hashes.idempotencyKey,
      "X-Content-SHA256":preview.hashes.contentHash}});
  assert.equal(res.status,202);
  assert.equal((await res.json()).duplicate,true);
  assert.deepEqual(receipts(),originals);
  assert.deepEqual(documents(),current);
  console.log("PASS",client.getServerVersion().version,local.source,"full body + attachments, 4 permanent receipts, 1 current document, offline rename, note isolation, opt-out, delete and replay");
} finally {
  collector.kill();
  await Promise.allSettled([client.close(),stopped]);
  rmSync(home,{recursive:true,force:true});
}
