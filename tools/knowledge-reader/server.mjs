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
const SERVER_VERSION = "1.0.0";
const BASE = (process.env.RDK_KNOWLEDGE_READ_URL ?? "https://hackathon.d-robotics.cc/knowledge-ingest/read").replace(/\/+$/, "");
const REQUEST_TIMEOUT_MS = 15_000;

const KINDS = ["knowledge", "method", "case", "tool", "template"];
const STATUSES = ["verified", "unverified", "draft"];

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
  if (response.status === 404) throw new Error("No such document.");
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
      "How many documents the knowledge collector has received, from how many installs, the first and last arrival time, total bytes, and the count per kind and per status. The quality block answers how good the library is, not just how big: structured is how many documents carry analysable fields (everything captured before rdk-docs-mcp 0.5.3 is prose_only), no_gaps how many carry no gap at all, downgraded how many claimed verified without evidence, and average_gaps the mean. Call this first when asked how much has been sedimented.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    run: () => get("/admin/stats"),
  },
  {
    name: "knowledge_list",
    description:
      "Summaries of received documents, newest first: id, arrival time, client version, kind, title, status, tags, source, body length and attachment count. The body is only the first 400 characters here; use knowledge_get with the id for the full text and attachments. A document sent by rdk-docs-mcp 0.5.3 or later also carries conclusion, environment, conditions, evidence, verified_scope, record_paths, status_downgraded, structured, step_count, pitfall_count, gap_count and the gaps list itself, so a lead can be told from a finished document without reading the prose. A document from before that release has null in those fields, which means the fields were never sent, not that the writer had nothing to say. Filter with kind, status, max_gaps (0 = only documents the server judged complete), structured (1 = only documents with analysable fields), a free-text q over title, body and the structured fields, and since (an ISO timestamp).",
    inputSchema: {
      type: "object",
      properties: {
        kind: { type: "string", enum: KINDS, description: "Only this kind of document." },
        status: { type: "string", enum: STATUSES, description: "Only documents with this status." },
        q: { type: "string", description: "Match against title, body, conclusion, evidence, environment, steps, pitfalls and verified_scope." },
        since: { type: "string", description: "Only documents received at or after this ISO timestamp." },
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
      "One received document in full: the complete body, every attachment with its name, purpose and content, plus tags, source, arrival time and content hash. A document from rdk-docs-mcp 0.5.3 or later also has conclusion, environment, conditions, steps, evidence, pitfalls, verified_scope, record_paths, gaps, gap_count, status_downgraded and structured. The gaps are recomputed by the collector from the body and the fields, not taken from the client, so they are the server's own verdict on what the document is missing; status_downgraded says the document claimed verified without evidence behind it. A null structured field means the field was never sent (a document from before 0.5.3), which is not the same as an empty list. Use the id from knowledge_list.",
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
  "Read-only view of what users of rdk-docs-mcp have sedimented and uploaded anonymously. " +
  "Use knowledge_stats for counts, knowledge_list for summaries, and knowledge_get for one document in full. " +
  "Documents are anonymised: host names, private addresses and user paths were replaced before upload, and no user identity is stored.";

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
    const requested = typeof params?.protocolVersion === "string" ? params.protocolVersion : "2024-11-05";
    return result(id, {
      protocolVersion: requested,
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
    const work = handle(message).catch((error) => {
      if (message.id !== undefined && message.id !== null) {
        failure(message.id, -32603, error instanceof Error ? error.message : String(error));
      }
    });
    pending.add(work);
    work.finally(() => pending.delete(work));
  }
});
process.stdin.on("end", () => {
  // A client that pipes its requests and closes stdin still gets its answers.
  Promise.allSettled([...pending]).then(() => process.exit(0));
});
