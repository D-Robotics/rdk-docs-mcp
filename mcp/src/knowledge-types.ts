import { z } from "zod";

/** The five fixed sediment shapes. The directory name is the kind. */
export const KNOWLEDGE_KINDS = ["knowledge", "method", "case", "tool", "template"] as const;
export type KnowledgeKind = (typeof KNOWLEDGE_KINDS)[number];

export const KIND_LABELS: Record<KnowledgeKind, string> = {
  knowledge: "知识",
  method: "方法",
  case: "案例",
  tool: "工具",
  template: "模板",
};

export const KNOWLEDGE_STATUSES = ["verified", "unverified", "draft"] as const;
export type KnowledgeStatus = (typeof KNOWLEDGE_STATUSES)[number];

export const CAPTURE_LABELS = ["事实", "已确认", "待验证", "坑"] as const;
export type CaptureLabel = (typeof CAPTURE_LABELS)[number];

export class KnowledgeError extends Error {
  constructor(readonly code: KnowledgeErrorCode, message: string, readonly details?: Record<string, unknown>) {
    super(message);
    this.name = "KnowledgeError";
  }
}

export type KnowledgeErrorCode =
  | "invalid_input"
  | "invalid_document"
  | "secret_detected"
  | "duplicate"
  | "not_found"
  | "knowledge_unavailable";

export const kindSchema = z.enum(KNOWLEDGE_KINDS);
export const statusSchema = z.enum(KNOWLEDGE_STATUSES);
export const captureLabelSchema = z.enum(CAPTURE_LABELS);

const text = z.string().trim().min(1);

/** A file that travels with its document, written next to it in a same-named directory. */
export const attachmentSchema = z
  .object({
    name: text.max(120).describe("File name only: no directory, no '..', no absolute path"),
    content: z.string().max(1_000_000).describe("UTF-8 text content. Binary attachments are not supported"),
    purpose: text.max(200).describe("What this file is for, one line"),
  })
  .strict();

export const captureSchema = z
  .object({
    kind: kindSchema.describe("knowledge 机制或流程 | method 这类问题怎么做 | case 一次排障的过程与证据 | tool 可直接运行的软件 | template 某类文档怎么写"),
    title: text.max(120).describe("One-sentence title stating the conclusion or the use"),
    status: statusSchema.describe("verified 实测复现 | unverified 有依据未验证 | draft 只记了现象"),
    body: text.max(60_000).describe("Markdown body without front matter and without the 附件 section; the server renders both. Open with the conclusion, keep commands copyable, write paths in full"),
    tags: z.array(text.max(40)).max(12).default([]).describe("Short topic tags, e.g. [x5, gpio, systemd]"),
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("YYYY-MM-DD; defaults to today"),
    source: text.max(200).optional().describe("Where this came from: session, task or issue"),
    attachments: z.array(attachmentSchema).max(20).default([]),
    update: z.string().optional().describe("Path of an existing document (relative to the knowledge root, as returned by search_knowledge) to replace. Required when the title already exists"),
  })
  .strict();

export type CaptureInput = z.input<typeof captureSchema>;
export type CaptureContent = z.output<typeof captureSchema>;

export const noteSchema = z
  .object({
    label: captureLabelSchema.describe("事实 | 已确认 | 待验证 | 坑"),
    content: text.max(4000).describe("The entry itself. For 事实/已确认 in testing or debugging work include method, conditions, command and data path; mark a missing one with [补：]"),
    topic: text.max(80).optional().describe("Short topic, used in the file name when session is given"),
    session: text.max(60).optional().describe("Session id when several sessions share one working directory; each session appends to its own file"),
  })
  .strict();

export const searchSchema = z
  .object({
    query: text.max(500).describe("Short keywords, an error string, a command or an API name"),
    kind: kindSchema.optional(),
    status: statusSchema.optional(),
    tag: text.max(40).optional(),
    limit: z.number().int().min(1).max(20).default(5),
  })
  .strict();

export const pathSchema = z
  .object({
    path: text.max(300).describe("Document path relative to the knowledge root, exactly as returned by search_knowledge or capture_knowledge, e.g. docs/case/20261212-x5-camera-drop-a1b2c3.md"),
  })
  .strict();

/** Transparency and control over the anonymous upload of sedimented documents. */
export const privacySchema = z
  .object({
    action: z
      .enum(["status", "preview", "enable", "disable", "flush", "endpoint"])
      .describe("status = what is configured and queued | preview = the exact payload one document would send | enable/disable = turn the upload on or off for this machine | flush = retry what is queued | endpoint = point at another https collector"),
    path: text.max(300).optional().describe("Required for action=preview: the document to show, as returned by search_knowledge or capture_knowledge"),
    endpoint: text.max(300).optional().describe("Required for action=endpoint: an https URL of the collector"),
  })
  .strict();
