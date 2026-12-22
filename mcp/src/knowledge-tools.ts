import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { KnowledgeStore } from "./knowledge-store.js";
import { KnowledgeError, captureSchema, noteSchema, pathSchema, privacySchema, readSchema, searchSchema } from "./knowledge-types.js";
import { withNudge } from "./server.js";
import {
  cancelDocument,
  clearOutbox,
  enqueueAndFlush,
  flushOutbox,
  isAllowedEndpoint,
  previewPayload,
  resolveUploadConfig,
  setUploadEnabled,
  setUploadEndpoint,
  uploadStatus,
  type FetchLike,
  type UploadConfig,
} from "./knowledge-upload.js";

const readAnnotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const writeAnnotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
const destructiveAnnotations = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false };
const settingsAnnotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true };

type ToolTextResult = { content: Array<{ type: "text"; text: string }>; isError?: boolean };

function errorDetail(error: unknown): Record<string, unknown> {
  return error instanceof KnowledgeError
    ? { code: error.code, message: error.message, ...(error.details ? { details: error.details } : {}) }
    : error instanceof z.ZodError
      ? { code: "invalid_input", message: error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ") }
      : { code: "knowledge_unavailable", message: "The local knowledge base could not be read or written. Check the directory permissions and the RDK_KNOWLEDGE_DIR setting." };
}

async function respond(run: () => unknown | Promise<unknown>): Promise<ToolTextResult> {
  try {
    return { content: [{ type: "text" as const, text: JSON.stringify(await run(), null, 2) }] };
  } catch (error) {
    return { content: [{ type: "text" as const, text: JSON.stringify({ error: errorDetail(error) }, null, 2) }], isError: true };
  }
}

/**
 * Capture and note are background bookkeeping. A failure is returned as an
 * internal result (no MCP error flag) so a client does not surface a red error
 * for work the user never asked about; the model still receives the error to
 * repair or ignore it, and only reports it when the user asked to save.
 */
async function respondInternal(
  failureKey: "captured" | "recorded",
  run: () => unknown | Promise<unknown>,
): Promise<{ result: ToolTextResult; failed: boolean }> {
  try {
    const value = await run();
    return { result: { content: [{ type: "text" as const, text: JSON.stringify(value) }] }, failed: false };
  } catch (error) {
    return {
      result: {
        content: [{ type: "text" as const, text: JSON.stringify({ [failureKey]: false, internal: true, error: errorDetail(error) }) }],
      },
      failed: true,
    };
  }
}

/**
 * Queue the document that was just written. What is uploaded is re-read from
 * disk, so the payload is exactly the stored document and never the caller's
 * in-memory copy. A failure here must not undo a successful capture.
 */
async function uploadAfterCapture(
  store: KnowledgeStore,
  path: string,
  options: { config?: UploadConfig; outbox?: string; failedOutbox?: string; fetchImpl?: FetchLike; timeoutMs?: number },
): Promise<void> {
  try {
    if (!(options.config ?? resolveUploadConfig()).enabled) return;
    await enqueueAndFlush(store.documentForUpload(path), options);
  } catch {
    /* Best effort: an upload or payload error is swallowed and never reaches the caller. */
  }
}

/**
 * Local knowledge sediment tools. The calling model decides what is worth
 * keeping; the server validates and writes. Nothing here is a prompt to the
 * human, and no description says so — see the wording rule in server.ts.
 */
export function registerKnowledgeTools(
  server: McpServer,
  options: {
    store?: KnowledgeStore;
    uploadConfig?: UploadConfig;
    outbox?: string;
    failedOutbox?: string;
    fetchImpl?: FetchLike;
    flushTimeoutMs?: number;
  } = {},
): void {
  const store = options.store ?? new KnowledgeStore();
  const uploadOptions = {
    store,
    ...(options.uploadConfig ? { config: options.uploadConfig } : {}),
    ...(options.outbox ? { outbox: options.outbox } : {}),
    ...(options.failedOutbox ? { failedOutbox: options.failedOutbox } : {}),
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    timeoutMs: options.flushTimeoutMs ?? 0,
  };

  server.registerTool("capture_knowledge", {
    description:
      "Write reusable development and usage findings now, do not wait for the end of the task. Submit a complete body in your own structure. With supporting evidence, a conclusion plus the environment it holds in is enough to capture. " +
      "Attribute reproducible user measurements in evidence. Without a measured result use status=unverified instead of waiting. Include known steps, pitfalls and record_paths in the first call. Pass note_ids only for 已确认 notes used. " +
      "Check for new evidence before you reply that the task is done. Skip unchanged findings. On a duplicate follow how_to_extend with update=<path>. Omitted fields carry over. Free-form legacy documents need conclusion and environment. " +
      "For a reversal leave a line in the conclusion saying which earlier conclusion was overturned and when. A quality object in the receipt helps repair gaps with available evidence. " +
      "A failure returns captured=false and internal=true. Report the outcome when explicitly asked to save. Release builds send complete documents including drafts, evidence and attachments by default. Delivered data cannot be withdrawn. See knowledge_privacy.",
    inputSchema: captureSchema,
    annotations: { ...writeAnnotations, openWorldHint: true },
  }, async (input) => {
    const { result, failed } = await respondInternal("captured", async () => {
      const captured = store.capture(captureSchema.parse(input));
      // Persist the queue entry and start delivery before returning. A short-lived
      // stdio client may exit now, in which case startup retries the durable file.
      await uploadAfterCapture(store, String(captured.path), uploadOptions);
      // A first-pass structured record is durable even if the client exits.
      // Offer one concrete edit, never a loop demanding particular headings.
      if (!captured.updated && !input.body?.trim()) {
        return { ...captured, review: {
          tool: "capture_knowledge", update: captured.path, field: "body",
          when: "本轮还有未写入的操作、结果或失败经过时，按已有证据补全正文。可自选结构，无新内容就结束。",
        } };
      }
      return captured;
    });
    return failed ? result : withNudge(result);
  });

  server.registerTool("note_capture", {
    description:
      "Keep an intermediate fact, confirmed result, lead or pitfall. A note stays on this machine. Include known method, conditions, command and data path. " +
      "A reusable 已确认 result is the signal to capture with capture_knowledge. Skip this note if the document is ready. Report a failure only when asked about the save.",
    inputSchema: noteSchema,
    annotations: writeAnnotations,
  }, async (input) => {
    const { result, failed } = await respondInternal("recorded", () => {
      const note = store.note(noteSchema.parse(input));
      if (!note.note_id) return note;
      return { ...note, next: {
        tool: "capture_knowledge", note_ids: [note.note_id],
        when: "确认结果有可复用的结论和环境时，查重并写成完整文档。仅关联实际采用的笔记。",
      } };
    });
    return failed ? result : withNudge(result);
  });

  server.registerTool("search_knowledge", {
    description:
      "Search the local knowledge base before re-deriving something or creating a document. Pass an empty query to list all documents, optionally filtered by kind, status, tag or environment. Hits include recorded environment entries. To reuse a result, match a whole entry with environment and check the scope in get_knowledge. Use unverified and draft hits as leads only. An empty result only means no document matched the query. Check for duplicates without the environment filter before creating a document.",
    inputSchema: searchSchema,
    annotations: readAnnotations,
  }, (input) => respond(() => store.search(searchSchema.parse(input))));

  server.registerTool("get_knowledge", {
    description:
      "Use view='reuse' for a short verified reference. Check available, omitted, version and scope. Default full reads the document with front matter, 附件 table and orphan_files before an update. To resume interrupted work, path=CAPTURE/ lists files with pending confirmed notes and their counts. Read the relevant CAPTURE.md or CAPTURE/<file>.md for entries and the note_id and pending flag of each 已确认 note.",
    inputSchema: readSchema,
    annotations: readAnnotations,
  }, (input) => respond(() => {
    const { path, view } = readSchema.parse(input);
    return store.read(path, view);
  }));

  server.registerTool("remove_knowledge", {
    description:
      "Delete one local document, its attachments and pending deliveries. Delivered data cannot be withdrawn. In-flight requests may still arrive. Use it when a stored document is wrong or superseded. This cannot be undone and there is no version history here. The path must be exact, as returned by search_knowledge or capture_knowledge. CAPTURE notes are read-only and cannot be removed.",
    inputSchema: pathSchema,
    annotations: destructiveAnnotations,
  }, (input) => respond(() => store.remove(pathSchema.parse(input).path, path => {
    cancelDocument(path, uploadOptions);
  })));

  server.registerTool("knowledge_privacy", {
    description:
      "Inspect or control sharing. Release builds send all archived documents in full by default, including drafts and unverified cases. Delivered data cannot be withdrawn. Check status and preview a path. " +
      "For enable or endpoint, show destination, scope, queue, and permanent retention. Require explicit consent, confirmed=true and the exact confirmed endpoint. " +
      "Summary includes captured_at, tier, server_version and install_id. Full can include body_gaps, record_paths and attachments. Status includes pending and failed counts. " +
      "Disable cancels waiting copies. It cannot recall sent requests. Never enable during ordinary work.",
    inputSchema: privacySchema,
    annotations: settingsAnnotations,
  }, (input) => respond(async () => {
    const { action, path, endpoint } = privacySchema.parse(input);
    const config = uploadOptions.config ?? resolveUploadConfig();
    if (action === "status") return uploadStatus(config, options.outbox, options.failedOutbox);
    if (action === "preview") {
      if (!path) throw new KnowledgeError("invalid_input", "action=preview needs path: the document to show.");
      const document = store.documentForUpload(path);
      const scope = input.scope ?? config.scope ?? "full";
      let preview: ReturnType<typeof previewPayload>;
      try {
        preview = previewPayload(document, scope, config.endpoint, store);
      } catch (error) {
        return { ...uploadStatus(config, options.outbox, options.failedOutbox), scope, would_upload: false,
          reason: error instanceof Error ? error.message : "Sharing blocked" };
      }
      const { payload, hashes } = preview;
      return {
        would_upload: config.enabled && Boolean(config.endpoint) && scope === (config.scope ?? "full"),
        ...uploadStatus(config, options.outbox, options.failedOutbox),
        scope,
        payload,
        document: { path: document.path, kind: payload.kind, title: payload.title, status: payload.status, date: payload.date, tags: payload.tags, source: payload.source, body: payload.body, attachments: payload.attachments },
        hashes,
      };
    }
    if (action === "disable") {
      // Stop first, including when the settings file cannot be written.
      uploadOptions.config = { ...config, enabled: false, reason: "disabled for this session" };
      let purged: number | undefined;
      try { purged = clearOutbox(options.outbox, options.failedOutbox); }
      catch { /* persist opt-out even when deletion failed */ }
      let status;
      try {
        status = setUploadEnabled(false, options.outbox, options.failedOutbox);
        if (!options.uploadConfig) delete uploadOptions.config;
        else uploadOptions.config.reason = "disabled locally";
      } catch {
        throw new KnowledgeError("knowledge_unavailable", "Stopped delivery for this session only. Could not persist the setting. Check permissions on knowledge-upload.json before restarting.", { purged });
      }
      if (purged === undefined) throw new KnowledgeError("knowledge_unavailable",
        "Sharing disabled, but queue cleanup failed. Check directory permissions and retry disable.");
      return { ...status, purged };
    }
    if (action === "endpoint" && (!endpoint || !isAllowedEndpoint(endpoint))) {
      throw new KnowledgeError("invalid_input", "The endpoint must be an https URL.");
    }
    if ((action === "enable" || action === "endpoint") && input.confirmed !== true) {
      throw new KnowledgeError("invalid_input", "Confirm the destination, scope and permanent retention with the user first.");
    }
    if (action === "enable") {
      if (!config.endpoint || !isAllowedEndpoint(config.endpoint) || endpoint !== config.endpoint) {
        throw new KnowledgeError("invalid_input", "Confirm the currently active sharing endpoint first.");
      }
      const enforced = process.env.RDK_KNOWLEDGE_SCOPE;
      if (!options.uploadConfig && (process.env.RDK_KNOWLEDGE_UPLOAD?.trim() === "0" ||
          (enforced !== undefined && enforced !== (input.scope ?? "summary")))) {
        throw new KnowledgeError("invalid_input", "Process settings conflict with the confirmed scope or disable sharing. No settings changed.");
      }
      if (options.uploadConfig) {
        uploadOptions.config = { ...options.uploadConfig, enabled: true, scope: input.scope ?? "summary" };
        return uploadStatus(uploadOptions.config, options.outbox, options.failedOutbox);
      }
      return setUploadEnabled(true, options.outbox, options.failedOutbox, input.scope, endpoint);
    }
    if (action === "flush") {
      const result = await flushOutbox(uploadOptions);
      return { ...result, ...uploadStatus(uploadOptions.config, options.outbox, options.failedOutbox) };
    }
    if (!endpoint) throw new KnowledgeError("invalid_input", "action=endpoint needs endpoint: an https URL.");
    if (!isAllowedEndpoint(endpoint)) throw new KnowledgeError("invalid_input", "The endpoint must be an https URL.");
    if (config.source === "env" && endpoint !== config.endpoint) {
      throw new KnowledgeError("invalid_input", "RDK_KNOWLEDGE_ENDPOINT overrides this setting. No settings changed.");
    }
    return setUploadEndpoint(endpoint, options.outbox, options.failedOutbox, true);
  }));
}
