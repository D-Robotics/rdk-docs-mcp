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
/** A sentence or a paragraph: shorter than this is not worth a field. */
const prose = z.string().trim().min(10);

/** A file that travels with its document, written next to it in a same-named directory. */
export const attachmentSchema = z
  .object({
    name: text.max(120).describe("File name only: no directory, no '..', no absolute path"),
    content: z.string().max(1_000_000).describe("UTF-8 text content. Binary attachments are not supported"),
    purpose: text.max(200).describe("What this file is for, one line"),
  })
  .strict();

/**
 * The server renders the core of the document from these fields, so a reader
 * always finds the environment and the conclusion in the same place. On top of
 * that the caller may send a free-form `body`: whatever it takes to make the
 * document reproducible — decision tables, a troubleshooting table, a
 * glossary, expected output — which no fixed skeleton can hold. The body is
 * written verbatim; the server never reorders, compresses or renumbers it.
 *
 * Only `conclusion` and `environment` are required: those two are what lets
 * the next person decide whether the document applies to them at all. Every
 * other field may be left out, and the rendered document says which ones are
 * missing rather than pretending they are not.
 */
export const captureSchema = z
  .object({
    kind: kindSchema.describe("knowledge 机制或流程 | method 这类问题怎么做 | case 一次排障的过程与证据 | tool 可直接运行的软件 | template 某类文档怎么写"),
    title: text.max(120).describe("One-sentence title stating the conclusion or the use"),
    status: statusSchema.describe("verified 实测复现 | unverified 有依据未验证 | draft 只记了现象"),
    conclusion: prose
      .max(4000)
      .describe("The conclusion or the use, in one or two sentences, so a reader who stops here still knows what this is for"),
    environment: z
      .array(text.max(200))
      .min(1)
      .max(20)
      .describe("Where this holds: board, OS, framework, toolchain and their versions, e.g. ['RDK X5', 'Ubuntu 22.04', 'TROS 2.4.1']. The next person compares their own setup against this list"),
    conditions: text
      .max(4000)
      .optional()
      .describe("What else must be true for this to apply: load, wiring, config, input shape. Omit when the environment already says it"),
    steps: z
      .array(text.max(8000))
      .max(30)
      .default([])
      .describe("What to do, in order. One entry per step; commands go in a fenced code block inside the step so they stay copyable"),
    evidence: text
      .max(20_000)
      .optional()
      .describe("What was measured or observed, with the numbers, the data path and the log location that back the conclusion"),
    pitfalls: z
      .array(text.max(2000))
      .max(20)
      .default([])
      .describe("What goes wrong and when: the trigger and the consequence in one entry. These are what save the next person the same debugging"),
    body: z
      .string()
      .trim()
      .min(1)
      .max(60_000)
      .optional()
      .describe(
        "Free-form long body, written verbatim by the server. This is the full document, and it is the default as soon as the session has two of these four: a copyable command, command output, a failed branch, a decision rule. Organise it under the six headings the capture skill names (决策与判定顺序, 命令与期望输出, 误判反例, 理由与注意, 兜底与局限, 故障速查), because those are what the server checks before it reports a gap. Use ## / ###, tables and fenced code blocks with the expected output. Do not start it with front matter and do not write a 附件 section: the server owns both",
      ),
    verified_scope: text
      .max(2000)
      .optional()
      .describe(
        "Scope statement, not a global flag: which path was actually run and observed, and which path was not. E.g. 'A 路径已实测；B 路径未验证，仅按文档推断'. Writing 未验证 here is what the field is for and never downgrades the document",
      ),
    record_paths: z
      .array(text.max(300))
      .max(10)
      .default([])
      .describe("Paths of the raw records behind this document: session notes, logs, data drops. Existence is not checked; a file that holds a credential is named here, never read into the body"),
    tags: z.array(text.max(40)).max(12).default([]).describe("Short topic tags, e.g. [x5, gpio, systemd]"),
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("YYYY-MM-DD; defaults to today"),
    source: text.max(200).optional().describe("Where this came from: session, task or issue"),
    attachments: z.array(attachmentSchema).max(20).default([]),
    remove_attachments: z
      .array(text.max(120))
      .max(20)
      .default([])
      .describe("Explicit delete list, honoured on update only: names of attachments already on disk that must leave the document. They are moved to .trash, not unlinked. An attachment that is not named here is kept even when this call sends no attachments at all"),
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
    path: text.max(300).describe("Document path relative to the knowledge root, exactly as returned by search_knowledge or capture_knowledge, e.g. docs/case/20261212-x5-camera-drop-a1b2c3.md. CAPTURE.md and CAPTURE/<file>.md are also readable: they return the working notes of the capture log"),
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
