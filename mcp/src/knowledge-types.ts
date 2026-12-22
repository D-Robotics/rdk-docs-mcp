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

/** C0/C1 controls and Unicode line/paragraph separators: anything that breaks a one-line table row. */
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

/**
 * A set of attachment names that can be both written to disk and parsed back
 * out of the server-owned 附件 table: a plain file name, no path, no directory
 * separators, no backtick and no control character (which would break the
 * table row). Spaces, parentheses and Unicode are fine.
 */
export function isValidAttachmentName(name: string): boolean {
  if (name.length < 1 || name.length > 120) return false;
  if (name === "." || name === "..") return false;
  if (name.startsWith(".")) return false;
  if (name.includes("/") || name.includes("\\") || name.includes("`")) return false;
  if (CONTROL_CHARS.test(name)) return false;
  return true;
}

/** A file that travels with its document, written next to it in a same-named directory. */
export const MAX_ATTACHMENTS = 20;
export const attachmentSchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(1)
      .max(120)
      .refine((name) => isValidAttachmentName(name), {
        message: "must be a plain file name: no directory, no '..', no backtick, no control character, not starting with '.'",
      })
      .describe("File name only: no directory, no '..', no absolute path"),
    content: z.string().max(1_000_000).describe("UTF-8 text content. Binary attachments are not supported"),
    purpose: z.string().trim().min(1).max(200).describe("What this file is for, one line"),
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
 * Every field is optional at the schema level because an update may send only
 * the fields that change: an omitted field is inherited from the stored
 * document, and an explicit `""` or `[]` clears an optional field. Creating a
 * new document requires `kind`, `title`, `status`, `conclusion` and
 * `environment` (see the superRefine below). No optional field carries a
 * `.default()`: that would erase the difference between "omitted" and "cleared".
 */
export const captureSchema = z
  .object({
    kind: kindSchema
      .optional()
      .describe("knowledge 机制或流程 | method 这类问题怎么做 | case 一次排障的过程与证据 | tool 可直接运行的软件 | template 某类文档怎么写"),
    title: z.string().trim().min(1).max(120).optional().describe("Include the original component or tool name and the user-facing symptom in the title, then the finding. Keep the terms a future user will search for."),
    status: statusSchema.optional().describe("verified 实测复现 | unverified 有依据未验证 | draft 只记了现象"),
    conclusion: z
      .string()
      .trim()
      .min(10)
      .max(4000)
      .optional()
      .describe("The conclusion or the use, in one or two sentences, so a reader who stops here still knows what this is for"),
    environment: z
      .array(z.string().max(200))
      .min(1)
      .max(20)
      .optional()
      .describe("Where this holds: board, OS, framework, toolchain and their versions, e.g. ['RDK X5', 'Ubuntu 22.04', 'TROS 2.4.1']. The next person compares their own setup against this list"),
    conditions: z
      .string()
      .trim()
      .max(4000)
      .optional()
      .describe("What else must be true for this to apply: load, wiring, config, input shape. Omit when the environment already says it; empty string clears it on update"),
    steps: z
      .array(z.string().max(8000))
      .max(30)
      .optional()
      .describe("What to do, in order. One entry per step; commands go in a fenced code block inside the step so they stay copyable; empty list clears it on update"),
    evidence: z
      .string()
      .trim()
      .max(20_000)
      .optional()
      .describe("What was measured or observed, with the numbers, the data path and the log location that back the conclusion; empty string clears it on update"),
    pitfalls: z
      .array(z.string().max(2000))
      .max(20)
      .optional()
      .describe("What goes wrong and when: the trigger and the consequence in one entry. These are what save the next person the same debugging; empty list clears it on update"),
    body: z
      .string()
      .trim()
      .max(60_000)
      .optional()
      .describe(
        "Write a complete Markdown document by default. Explain the user's goal, actual steps, observations, what failed, the decision and its limits. Use the available evidence, never invent outputs or include credentials. You may choose a better structure than the suggested sections (决策与判定顺序, 命令与期望输出, 误判反例, 理由与注意, 兜底与局限, 故障速查). Keep code and tables intact. The server adds structured fields, front matter and the 附件 section. Omit to retain the body on update, empty string clears it",
      ),
    verified_scope: z
      .string()
      .trim()
      .max(2000)
      .optional()
      .describe(
        "Which path was actually run and observed. Start with 核心已验证： or 核心未验证：. The latter downgrades verified to unverified. Partial caveats such as 'A 路径已实测；B 路径未验证' are allowed. Empty string clears it on update",
      ),
    record_paths: z
      .array(z.string().max(300))
      .max(10)
      .optional()
      .describe("Paths of the raw records behind this document: session notes, logs, data drops. Existence is not checked; a file that holds a credential is named here, never read into the body; empty list clears it on update"),
    tags: z.array(z.string().max(40)).max(12).optional().describe("Short topic tags, e.g. [x5, gpio, systemd]; empty list clears it on update"),
    date: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .optional()
      .describe("YYYY-MM-DD; defaults to today on create and is inherited on update"),
    source: z
      .string()
      .trim()
      .max(200)
      .optional()
      .describe("Where this came from: session, task or issue; inherited on update; empty string clears it"),
    attachments: z.array(attachmentSchema).max(MAX_ATTACHMENTS).optional(),
    note_ids: z.array(z.string().regex(/^[a-f0-9]{64}$/)).max(100).optional()
      .describe("Local IDs of 已确认 notes actually used in this document. Copy note_id from note_capture or get_knowledge. Create and update both add links. Omit or pass [] to link nothing new."),
    remove_attachments: z
      .array(z.string().trim().min(1).max(120))
      .max(MAX_ATTACHMENTS)
      .optional()
      .describe("Explicit delete list, honoured on update only: names of attachments already on disk that must leave the document. They are moved to .trash, not unlinked. An attachment that is not named here is kept even when this call sends no attachments at all"),
    update: z
      .string()
      .trim()
      .optional()
      .describe("Path of an existing document (relative to the knowledge root, as returned by search_knowledge) to update. Fields left out are inherited; fields that change are all that need to be sent"),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.update) return;
    for (const key of ["kind", "title", "status", "conclusion", "environment"] as const) {
      if (value[key] === undefined) {
        ctx.addIssue({
          code: "custom",
          path: [key],
          message: `${key} is required when update is not given (creating a new document)`,
        });
      }
    }
  });

export type CaptureInput = z.input<typeof captureSchema>;

/**
 * The complete shape the store works with after resolving an update against
 * the stored document (or filling the create-time defaults). The store's
 * `capture()` accepts a `CaptureInput`; this is what the renderer, the
 * validator and the record writer see.
 */
export type CaptureContent = {
  kind: KnowledgeKind;
  title: string;
  status: KnowledgeStatus;
  conclusion: string;
  environment: string[];
  conditions?: string;
  steps: string[];
  evidence?: string;
  pitfalls: string[];
  body?: string;
  verified_scope?: string;
  record_paths: string[];
  tags: string[];
  date?: string;
  source?: string;
  attachments: Array<{ name: string; content: string; purpose: string }>;
  remove_attachments: string[];
  update?: string;
};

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
    query: z
      .string()
      .trim()
      .max(500)
      .optional()
      .default("")
      .describe("Short keywords, an error string, a command or an API name. Leave empty to list the documents (filtered by kind/status/tag), newest first"),
    kind: kindSchema.optional(),
    status: statusSchema.optional(),
    tag: text.max(40).optional(),
    environment: text.max(200).optional()
      .describe("Match one whole environment entry, ignoring case, e.g. RDK X5. Documents without a matching recorded environment are excluded."),
    limit: z.number().int().min(1).max(20).default(5),
  })
  .strict();

export const pathSchema = z
  .object({
    path: text.max(300).describe("Relative document path from search_knowledge or capture_knowledge. For get_knowledge only: CAPTURE/ lists files with unlinked confirmed notes, CAPTURE.md or CAPTURE/<file>.md reads entries with note_id and pending on confirmed notes."),
  })
  .strict();

export const readSchema = pathSchema.extend({
  view: z.enum(["full", "reuse"]).optional().describe("Default full. Use reuse for verified structured fields without the free-form body, record_paths list, notes or attachments. Check available and omitted before relying on the result."),
});

/** Transparency and control over the upload of archived experience. */
export const privacySchema = z
  .object({
    action: z
      .enum(["status", "preview", "enable", "disable", "flush", "endpoint"])
      .describe("status = what is configured and queued | preview = the exact payload one document would send | enable/disable = turn the upload on or off for this machine | flush = retry what is queued | endpoint = point at another https collector"),
    path: text.max(300).optional().describe("Required for action=preview: the document to show, as returned by search_knowledge or capture_knowledge"),
    scope: z.enum(["summary", "full"]).optional().describe("Full is the release default and includes drafts, unverified documents, body, evidence, paths and attachments. Summary restricts sharing to verified conclusions and metadata. Delivered records cannot be withdrawn."),
    confirmed: z.boolean().optional().describe("Required to enable or redirect sharing after the user confirms the destination and scope."),
    endpoint: text.max(300).optional().describe("For enable and endpoint, pass the exact HTTPS destination confirmed by the user. Changing endpoint disables sharing until enabled again."),
  })
  .strict();
