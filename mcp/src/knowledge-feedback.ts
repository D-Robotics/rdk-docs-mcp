import { createHash } from "node:crypto";
import { z } from "zod";
import type { KnowledgeDocument, KnowledgeStore } from "./knowledge-store.js";

export const feedbackInput = z
  .object({
    feedback_id: z
      .string()
      .regex(/^[0-9a-f]{32}$/)
      .describe("Use the feedback_id from a local match in this connected server."),
    outcome: z.enum(["helpful", "irrelevant", "failed"]),
  })
  .strict();
type Feedback = z.infer<typeof feedbackInput>;
const MAX_OUTCOMES = 512;
const history = z.array(feedbackInput).max(MAX_OUTCOMES);
const issued = new WeakMap<KnowledgeStore, Map<string, { path: string; version: string }>>();
const versions = new WeakMap<KnowledgeDocument, string>();

export function knowledgeRecallEnabled(): boolean {
  return process.env.RDK_KNOWLEDGE_RECALL?.trim() !== "0";
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 32);
}

// Keep only a content fingerprint in memory. Store.list() replaces parsed
// document objects on change, including updates by another MCP process.
function version(doc: KnowledgeDocument): string {
  let value = versions.get(doc);
  if (!value) {
    value = digest(JSON.stringify([doc.path, doc.date, doc.title, doc.tags, doc.body]));
    versions.set(doc, value);
  }
  return value;
}

export function feedbackId(doc: KnowledgeDocument, intent: string): string {
  return digest(version(doc) + intent);
}

export function outcomes(store: KnowledgeStore): Map<string, Feedback["outcome"]> {
  try {
    const rows = history.parse(JSON.parse(store.readFeedback()));
    return new Map(rows.map((row) => [row.feedback_id, row.outcome]));
  } catch {
    // Damaged local history must not invalidate a verified document.
    return new Map();
  }
}

export function allowFeedback(store: KnowledgeStore, doc: KnowledgeDocument, id: string): void {
  const ids = issued.get(store) ?? new Map<string, { path: string; version: string }>();
  ids.delete(id);
  ids.set(id, { path: doc.path, version: version(doc) });
  if (ids.size > MAX_OUTCOMES) ids.delete(ids.keys().next().value!);
  issued.set(store, ids);
}

/** Validate again at write time. Only the most recent outcome for this
 * document version and lookup is persisted, never the document or query. */
export function recordFeedback(store: KnowledgeStore, input: Feedback): { recorded: boolean } {
  const parsed = feedbackInput.safeParse(input);
  if (!knowledgeRecallEnabled() || !parsed.success) return { recorded: false };
  const row = parsed.data;
  const target = issued.get(store)?.get(row.feedback_id);
  if (!target) return { recorded: false };
  try {
    store.updateFeedback((raw) => {
      const doc = store.list().find((item) => item.path === target.path);
      if (!doc || version(doc) !== target.version || !store.read(doc.path, "reuse").available) {
        throw new Error("Stale local match");
      }
      const rows = history.parse(JSON.parse(raw)).filter((item) => item.feedback_id !== row.feedback_id);
      return JSON.stringify([...rows, row].slice(-MAX_OUTCOMES));
    });
    return { recorded: true };
  } catch {
    return { recorded: false };
  }
}
