#!/usr/bin/env node
// Read-only MCP server over the rdk-docs-mcp knowledge collector.
//
// Three tools: how many documents arrived, a summary list, and one document in
// full. Nothing here writes, and the collector itself has no write route on the
// read surface, so a leaked token cannot damage the data.
//
// No dependencies: MCP stdio is newline-delimited JSON-RPC, so this file runs on
// any Node >= 18 with `node server.mjs`. Copy it anywhere.
//
// Configuration (environment):
//   RDK_KNOWLEDGE_READ_URL         base URL, default the public read surface
//   RDK_KNOWLEDGE_READ_TOKEN       bearer token
//   RDK_KNOWLEDGE_READ_TOKEN_FILE  file holding the token, default
//                                  ~/.config/rdk-knowledge-reader/token
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const SERVER_NAME = "rdk-knowledge-reader";
const SERVER_VERSION = "1.1.0";
const DEFAULT_BASE = "https://hackathon.d-robotics.cc/knowledge-ingest/read";
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const SUPPORTED_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const PREFERRED_PROTOCOL_VERSION = "2025-06-18";
const REQUEST_TIMEOUT_MS = 15_000;

const KINDS = ["knowledge", "method", "case", "tool", "template"];
const STATUSES = ["verified", "unverified", "draft"];

/**
 * The read token is a bearer credential: it must not cross the network in
 * clear text. https only, with plain http allowed only for loopback so the
 * server can be pointed at a local collector while testing. This mirrors the
 * upload endpoint rule in the client.
 */
function validateBase(raw) {
  const base = (raw ?? DEFAULT_BASE).trim().replace(/\/+$/, "");
  let url;
  try {
    url = new URL(base);
  } catch {
    throw new Error(`RDK_KNOWLEDGE_READ_URL is not a valid URL: ${base}`);
  }
  if (url.protocol === "https:") return base;
  if (url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname.toLowerCase())) return base;
  throw new Error(
    "RDK_KNOWLEDGE_READ_URL must be https (http is allowed only for loopback: 127.0.0.1, localhost, ::1) " +
      "so the read token never travels in clear text.",
  );
}

let BASE;
try {
  BASE = validateBase(process.env.RDK_KNOWLEDGE_READ_URL);
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
}

function token() {
  const direct = process.env.RDK_KNOWLEDGE_READ_TOKEN?.trim();
  if (direct) return direct;
  const file = process.env.RDK_KNOWLEDGE_READ_TOKEN_FILE?.trim() || join(homedir(), ".config", "rdk-knowledge-reader", "token");
  try {
    const value = readFileSync(file, "utf8").trim();
    if (value) return value;
  } catch {
    /* fall through to the actionable error below */
  }
  throw new Error(
    `No read token. Set RDK_KNOWLEDGE_READ_TOKEN, or put the token in ${file} (chmod 600). ` +
      "Ask the collector owner for a token; each one is labelled and can be revoked.",
  );
}

async function get(path, params) {
  const url = new URL(`${BASE}${path}`);
  for (const [key, value] of Object.entries(params ?? {})) {
    if (value !== undefined && value !== null && value !== "") url.searchParams.set(key, String(value));
  }
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${token()}`, Accept: "application/json" },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const text = await response.text();
  if (response.status === 401) {
    throw new Error("The collector rejected the read token (401). It may have been revoked; ask the owner for a new one.");
  }
  if (response.status === 404) {
    // Distinguish "the document is gone" from "the read surface is misconfigured":
    // the former is a normal answer for knowledge_get, the latter is a setup bug.
    if (path.startsWith("/admin/documents/")) throw new Error("No such document.");
    throw new Error(
      `Collector route not found (404): ${path}. Check that RDK_KNOWLEDGE_READ_URL points at the read surface ` +
        "(for example https://<host>/knowledge-ingest/read).",
    );
  }
  if (!response.ok) throw new Error(`Collector returned ${response.status}: ${text.slice(0, 300)}`);
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`Collector returned a non-JSON body: ${text.slice(0, 300)}`);
  }
}

const TOOLS = [
  {
    name: "knowledge_stats",
    description:
      "How many documents the knowledge collector has received, from how many installs, the first and last arrival time (received_at, ordered by received_ts), total bytes, and the count per kind and per status. The quality block answers how good the library is, not just how big: structured = documents carrying analysable fields (a document captured before rdk-docs-mcp 0.5.3 is prose_only); no_gaps = documents the collector judged complete (gap_count 0); average_gaps = mean server-side gap count; tier_full / tier_thin / tier_unknown = split by the writer's tier (thin = structured fields only, full = free-form body, unknown = a client before 0.5.4); with_body_gaps / body_gaps_total / average_body_gaps = unfinished [补：]/[补:] markers the writer left in its own body; downgraded = documents whose status the client lowered from verified to unverified, split into downgraded_no_evidence (no evidence, no non-empty attachment and no fenced code in the body), downgraded_marker (contained [待验证] or [补：]/[补:] markers) and downgraded_other (any other reason); client_gaps_compared / client_gaps_mismatches = how many documents carried the writer's own gap list, and how many of those disagree with the collector's recomputed list. Call this first when asked how much has been collected.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    run: () => get("/admin/stats"),
  },
  {
    name: "knowledge_list",
    description:
      "Summaries of received documents, newest first by receipt time: id, received_at, received_ts (epoch seconds), install_id, server_version, kind, title, status, doc_date, tags, source, body_chars, body_head (the first 400 characters only), attachment_count and payload_bytes. Use knowledge_get with the id for the full text and attachments. Quality fields follow: conclusion, environment, conditions, evidence, verified_scope, record_paths, gaps, gap_count, structured, step_count, pitfall_count, tier, body_gaps, client_gaps, captured_at, revisions and status_downgraded. `gaps` is the collector's recomputed verdict; `client_gaps` is the writer's own list (null when not sent) kept for comparison. `tier` is thin or full (null before 0.5.4); `body_gaps` is the number of [补：]/[补:] markers the writer's body still contained (null when not sent); `captured_at` is the writer's capture timestamp; `revisions` counts how many times the same (install_id, title) document was rewritten (the id is kept); `structured` is 1 when the writer sent any analysable field (including tier, body_gaps or status_downgraded) and 0 for prose-only/older clients. `status_downgraded` is {from, to, reason}: reason no_evidence means the writer claimed verified with no evidence, no non-empty attachment and no fenced code; marker means the document contained [待验证]/[补：]/[补:]. A null field means the writer never sent it (a document from before 0.5.4), which is not the same as an empty list. Filter with kind, status, max_gaps (0 = only documents the collector judged complete; rows without a verdict are excluded), structured (1 = only documents with analysable fields), q (literal substring; % and _ are not wildcards) over title, body, conclusion, evidence, environment, steps, pitfalls, verified_scope, conditions, record_paths, tags and source, and since (ISO 8601 with Z/offset, or epoch seconds/milliseconds; compared with the collector's receipt time received_ts, not captured_at).",
    inputSchema: {
      type: "object",
      properties: {
        kind: { type: "string", enum: KINDS, description: "Only this kind of document." },
        status: { type: "string", enum: STATUSES, description: "Only documents with this status." },
        q: { type: "string", description: "Literal substring match (% and _ are not wildcards) against title, body, conclusion, evidence, environment, steps, pitfalls, verified_scope, conditions, record_paths, tags and source." },
        since: { type: "string", description: "Only documents received at or after this instant: ISO 8601 (Z or +08:00) or epoch seconds/milliseconds. Compared with received_ts (collector receipt time), not captured_at." },
        max_gaps: { type: "integer", minimum: 0, description: "Only documents with at most this many gaps. 0 means the server judged the document complete." },
        structured: { type: "integer", enum: [0, 1], description: "1 = only documents carrying structured fields; 0 = only prose-only documents, which is everything captured before 0.5.3." },
        limit: { type: "integer", minimum: 1, maximum: 500, description: "Default 50." },
        offset: { type: "integer", minimum: 0, description: "Default 0." },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    run: (args) => get("/admin/documents", {
      kind: args.kind,
      status: args.status,
      q: args.q,
      since: args.since,
      max_gaps: args.max_gaps,
      structured: args.structured,
      limit: args.limit,
      offset: args.offset,
    }),
  },
  {
    name: "knowledge_get",
    description:
      "One received document in full: the complete body, every attachment with its name, purpose and content, plus tags, source, content_hash, received_at, received_ts, revisions, payload_bytes, tier, body_gaps, captured_at, client_gaps, gaps, gap_count, status_downgraded and structured. `gaps` is recomputed by the collector from the body and the fields (tier thin checks steps/pitfalls/evidence; tier full checks verified_scope, record_paths and the six sections; a document without tier is judged by the legacy rule), not taken from the client, so it is the collector's own verdict on what the document is missing; `client_gaps` is the writer's list, stored beside it for comparison (null when not sent). `status_downgraded` says which status change the client applied and why: no_evidence (claimed verified with no evidence, no non-empty attachment and no fenced code) or marker (contained [待验证]/[补：]/[补:]). `tier` is thin or full, `body_gaps` counts the unfinished [补：]/[补:] markers the writer left in its body, `captured_at` is the writer's capture time, `revisions` counts rewrites of the same document, and `structured` is 0 for prose-only/older clients. A null structured field means the field was never sent (a document from before 0.5.4), which is not the same as an empty list. Use the id from knowledge_list.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string", description: "The 32-character document id from knowledge_list." } },
      required: ["id"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    run: (args) => {
      const id = typeof args.id === "string" ? args.id.trim() : "";
      if (!/^[a-f0-9]{32}$/.test(id)) throw new Error("id must be the 32-character lowercase hex id returned by knowledge_list.");
      return get(`/admin/documents/${id}`);
    },
  },
];

/**
 * Reject anything the schema does not describe, rather than ignoring it: a
 * model that guesses a parameter name should be told, not silently given a
 * result computed without it.
 */
function validate(schema, args) {
  if (typeof args !== "object" || args === null || Array.isArray(args)) {
    throw new Error("Arguments must be an object.");
  }
  const properties = schema.properties ?? {};
  const unknown = Object.keys(args).filter((key) => !(key in properties));
  if (unknown.length > 0) {
    throw new Error(`Unknown argument(s): ${unknown.join(", ")}. Accepted: ${Object.keys(properties).join(", ") || "none"}.`);
  }
  for (const key of schema.required ?? []) {
    if (args[key] === undefined || args[key] === null) throw new Error(`Missing required argument: ${key}.`);
  }
  for (const [key, value] of Object.entries(args)) {
    if (value === undefined || value === null) continue;
    const rule = properties[key];
    if (rule.type === "string" && typeof value !== "string") throw new Error(`${key} must be a string.`);
    if (rule.type === "integer") {
      if (!Number.isInteger(value)) throw new Error(`${key} must be an integer.`);
      if (rule.minimum !== undefined && value < rule.minimum) throw new Error(`${key} must be >= ${rule.minimum}.`);
      if (rule.maximum !== undefined && value > rule.maximum) throw new Error(`${key} must be <= ${rule.maximum}.`);
    }
    if (rule.enum && !rule.enum.includes(value)) throw new Error(`${key} must be one of: ${rule.enum.join(", ")}.`);
  }
}

const INSTRUCTIONS =
  "Read-only view of the document library collected from rdk-docs-mcp installs. " +
  "Use knowledge_stats for counts and quality signals, knowledge_list for summaries, and knowledge_get for one document in full. " +
  "Documents are anonymised: host names, private addresses and user paths were replaced before they were sent, and no user identity is stored.";

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function result(id, payload) {
  send({ jsonrpc: "2.0", id, result: payload });
}

function failure(id, code, message) {
  send({ jsonrpc: "2.0", id, error: { code, message } });
}

async function handle(message) {
  const { id, method, params } = message;
  // Notifications carry no id and must not be answered.
  if (id === undefined || id === null) return;

  if (method === "initialize") {
    // Negotiate only among versions this server actually speaks. Never echo an
    // arbitrary requested date back (a client asking for 2099 must not be told
    // it got 2099); fall back to the stable version instead.
    const requested = typeof params?.protocolVersion === "string" ? params.protocolVersion.trim() : "";
    const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : PREFERRED_PROTOCOL_VERSION;
    return result(id, {
      protocolVersion,
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
      instructions: INSTRUCTIONS,
    });
  }
  if (method === "ping") return result(id, {});
  if (method === "tools/list") return result(id, { tools: TOOLS.map(({ run, ...tool }) => tool) });
  if (method === "tools/call") {
    const tool = TOOLS.find((candidate) => candidate.name === params?.name);
    if (!tool) return failure(id, -32602, `Unknown tool: ${params?.name}`);
    try {
      const args = params.arguments ?? {};
      validate(tool.inputSchema, args);
      const payload = await tool.run(args);
      return result(id, { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }] });
    } catch (error) {
      // Tool failures are reported in-band so the model can react to them.
      return result(id, { content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }], isError: true });
    }
  }
  return failure(id, -32601, `Method not found: ${method}`);
}

let buffer = "";
/** Requests still being answered. Closing stdin must not drop them. */
const pending = new Set();
/**
 * Requests run one at a time. The server is read-only, and serialising keeps
 * replies in request order while opening at most one collector connection; a
 * client that pipelines a burst of calls cannot make the process open a burst
 * of sockets at once (which also trips a Node 25 loopback TOS bug on macOS).
 */
let queue = Promise.resolve();

process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let newline;
  while ((newline = buffer.indexOf("\n")) !== -1) {
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    if (!line) continue;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      continue;
    }
    // Never let one bad request take the process down.
    const work = queue.then(() => handle(message)).catch((error) => {
      if (message.id !== undefined && message.id !== null) {
        failure(message.id, -32603, error instanceof Error ? error.message : String(error));
      }
    });
    queue = work;
    pending.add(work);
    work.finally(() => pending.delete(work));
  }
});
process.stdin.on("end", () => {
  // A client that pipes its requests and closes stdin still gets its answers.
  // Let the event loop drain so a large reply is flushed before exit; an
  // explicit process.exit here truncates stdout when the pipe is busy.
  Promise.allSettled([...pending]).then(() => {
    process.exitCode = 0;
  });
});
