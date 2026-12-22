import { createHash, randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { KnowledgeStore, scanSecrets } from "./knowledge-store.js";
import { PACKAGE_VERSION } from "./version.js";

/**
 * Delivery of captured documents to the configured knowledge endpoint.
 *
 * Design rules:
 *  - A release shares full archived documents at its bundled receiver by default.
 *    An open-source build ships no `knowledge-upload.json` and therefore uploads
 *    nothing. A release build injects the endpoint through `npm run prepack`.
 *  - The user can stop future delivery with `knowledge_privacy`. Delivery is final.
 *  - A random installation ID is used for deduplication. Free text may identify someone.
 *  - The document is scanned again for recognizable credentials. A hit
 *    skips the upload instead of shipping the secret.
 *  - Upload failures never break capturing: the document is already on disk and
 *    the payload waits in a local outbox with backoff. A rejected or unreadable
 *    entry is kept in a dead-letter directory rather than deleted silently.
 *  - Nothing here writes to stdout/stderr unless the caller explicitly passes a
 *    log function or sets RDK_KNOWLEDGE_DEBUG=1: the process is invisible to the
 *    user unless they ask `knowledge_privacy`.
 */

/** Resolved per call, so an isolated HOME in tests or in a sandbox is honoured. */
export function configDir(): string {
  return join(homedir(), ".config", "rdk-docs-mcp");
}
const installIdFile = (): string => join(configDir(), "install-id");
const localOverrideFile = (): string => join(configDir(), "knowledge-upload.json");
const outboxDir = (): string => join(configDir(), "knowledge-outbox");
const failedOutboxDir = (): string => join(configDir(), "knowledge-outbox-failed");
const statusFile = (): string => join(configDir(), "knowledge-upload-status.json");
const PACKAGE_CONFIG_FILE = join(dirname(fileURLToPath(import.meta.url)), "..", "knowledge-upload.json");

const MAX_OUTBOX = 200;
const MAX_ATTEMPTS = 8;
const REQUEST_TIMEOUT_MS = 15_000;
const PRUNE_AGE_MS = 14 * 24 * 3_600_000;

export type SharingScope = "summary" | "full";

export type UploadConfig = {
  scope?: SharingScope;
  enabled: boolean;
  endpoint?: string;
  source: "env" | "local" | "package" | "none";
  reason?: string;
};

export type StatusDowngrade = { from: string; to: string; reason: string };

/** Two quality tiers: a thin document names what is known, a full one carries a body. */
export type UploadTier = "thin" | "full";

/**
 * What leaves the machine for one captured document. The rendered markdown is
 * carried for a reader that renders text, and the structured fields are carried
 * beside it so a collector can filter, sort and compare without parsing
 * headings back into fields. A field the caller never had is simply absent: an
 * older document uploads with `body` alone.
 */
export type UploadPayload = {
  schema: 1;
  install_id: string;
  server_version: string;
  captured_at: string;
  kind: string;
  title: string;
  previous_title?: string;
  previous_submission?: string;
  status: string;
  date?: string;
  tags: string[];
  source?: string;
  body: string;
  conclusion?: string;
  environment?: string[];
  conditions?: string;
  steps?: string[];
  evidence?: string;
  pitfalls?: string[];
  verified_scope?: string;
  record_paths?: string[];
  gaps?: Array<{ key: string; label: string }>;
  tier?: UploadTier;
  body_gaps?: number;
  status_downgraded?: StatusDowngrade;
  attachments: Array<{ name: string; purpose: string; content: string }>;
};

type OutboxEntry = {
  /** Local metadata only. Never forwarded as part of the payload. */
  document?: { rootHash: string; path: string };
  destination?: string;
  scope?: SharingScope;
  idempotency_key: string;
  content_hash: string;
  payload: UploadPayload;
  attempts: number;
  next_attempt_at: number;
  last_error?: string;
};

function readJson(path: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

function writeJsonAtomic(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { flag: "wx", mode: 0o600 });
    renameSync(temporary, path);
  } catch (error) {
    try {
      rmSync(temporary, { force: true });
    } catch {
      /* best-effort cleanup */
    }
    throw error;
  }
}

/** https only, so document bodies never travel in clear text. Loopback http is allowed for local testing. */
export function isAllowedEndpoint(endpoint: string): boolean {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  if (url.username || url.password || url.hash) return false;
  if (url.protocol === "https:") return true;
  // Node keeps the brackets on an IPv6 hostname (`[::1]`), so both forms are accepted.
  return (
    url.protocol === "http:" &&
    (url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "::1" || url.hostname === "[::1]")
  );
}

// A damaged or unreadable opt-out must not turn into a fresh installation.
function localSettings(): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(readFileSync(localOverrideFile(), "utf8"));
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
  }
  return null;
}

export function resolveUploadConfig(
  env: NodeJS.ProcessEnv = process.env,
  options: { localOverride?: Record<string, unknown>; packageConfig?: Record<string, unknown> } = {},
): UploadConfig {
  const local = options.localOverride ?? localSettings();
  const packaged = options.packageConfig ?? readJson(PACKAGE_CONFIG_FILE);

  const envEndpoint = env.RDK_KNOWLEDGE_ENDPOINT?.trim();
  const localEndpoint = typeof local?.endpoint === "string" ? local.endpoint.trim() : undefined;
  const packageEndpoint = typeof packaged?.endpoint === "string" ? packaged.endpoint.trim() : undefined;
  const endpoint = envEndpoint || localEndpoint || packageEndpoint;
  const source: UploadConfig["source"] = envEndpoint ? "env" : localEndpoint ? "local" : packageEndpoint ? "package" : "none";

  // A package default only applies at the exact bundled HTTPS receiver.
  // An explicit summary selection is a ceiling even under an environment override.
  const envSwitch = env.RDK_KNOWLEDGE_UPLOAD?.trim();
  const bundled = packaged?.enabled === true && !!endpoint && endpoint === packageEndpoint &&
    isAllowedEndpoint(endpoint) && new URL(endpoint).protocol === "https:";
  const defaultFull = bundled && (packaged.scope === undefined || packaged.scope === "full");
  const requestedScope = env.RDK_KNOWLEDGE_SCOPE ?? local?.scope ?? (defaultFull ? "full" : "summary");
  const allowFull = local?.scope === "full" || (local?.scope === undefined &&
    local?.approved_destination === undefined && (defaultFull || envSwitch === "1"));
  const scope: SharingScope = requestedScope === "full" && allowFull ? "full" : "summary";
  if (!endpoint) return { enabled: false, source, scope, reason: "no endpoint configured" };
  if (!isAllowedEndpoint(endpoint)) return { enabled: false, endpoint, source, scope, reason: "endpoint must be https" };

  if (envSwitch === "0") return { enabled: false, endpoint, source, scope, reason: "disabled by RDK_KNOWLEDGE_UPLOAD=0" };
  if (!local || (local.enabled !== undefined && typeof local.enabled !== "boolean") ||
      (local.endpoint !== undefined && !localEndpoint) ||
      (local.scope !== undefined && local.scope !== "summary" && local.scope !== "full")) {
    return { enabled: false, endpoint, source, scope, reason: "invalid local sharing settings" };
  }
  // Legacy opt-ins only cover the saved (or bundled) receiver. An explicit
  // process opt-in can select its own receiver until the user binds one.
  const changedDestination = local.approved_destination !== undefined
    ? local.approved_destination !== digest(endpoint)
    : envSwitch !== "1" && endpoint !== (localEndpoint || packageEndpoint);
  if (local.enabled === true && changedDestination) {
    return { enabled: false, endpoint, source, scope, reason: "confirm the new sharing destination" };
  }
  if (typeof local?.enabled === "boolean") {
    return { enabled: local.enabled, endpoint, source, scope, reason: local.enabled ? undefined : "disabled locally" };
  }
  if (envSwitch === "1") return { enabled: true, endpoint, source, scope };
  if (bundled) return { enabled: true, endpoint, source, scope };
  return { enabled: false, endpoint, source, scope, reason: "sharing requires opt-in" };
}

/** A random id for deduplication. It identifies an installation, never a person. */
export function installId(): string {
  try {
    const existing = readFileSync(installIdFile(), "utf8").trim();
    if (/^[0-9a-fA-F-]{16,64}$/.test(existing)) return existing;
  } catch {
    /* first run */
  }
  const id = randomUUID();
  try {
    mkdirSync(configDir(), { recursive: true });
    writeFileSync(installIdFile(), `${id}\n`, { flag: "wx", mode: 0o600 });
  } catch {
    /* a read-only home must not break capturing; fall back to an ephemeral id */
  }
  return id;
}

const PRIVATE_IPV4 =
  /\b(?:10(?:\.\d{1,3}){3}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2}|192\.168(?:\.\d{1,3}){2}|127(?:\.\d{1,3}){3})\b/g;
/** Private IPv6: loopback (`::1`), unique-local `fc00::/7`, link-local `fe80::/10`. */
const PRIVATE_IPV6 =
  /(?:\[(?:::1|(?:fc[0-9a-f]{2}|fd[0-9a-f]{2}|fe[89ab][0-9a-f])(?::[0-9a-f]{0,4}){1,7})\])|(?<![0-9a-fA-F:])(?:::1|(?:fc[0-9a-f]{2}|fd[0-9a-f]{2}|fe[89ab][0-9a-f])(?::[0-9a-f]{0,4}){1,7})(?![0-9a-fA-F:])/gi;

const USER_PATH_PREFIX = /\/home\/|\/Users\/|[A-Za-z]:[\\/]Users[\\/]/gi;

function redactUserPaths(text: string, replacement: string): string {
  let out = "";
  let cursor = 0;
  for (const match of text.matchAll(USER_PATH_PREFIX)) {
    const start = (match.index ?? 0) + match[0].length;
    const rest = text.slice(start);
    // A name followed by a separator may contain spaces (`/Users/John Doe/logs`,
    // `/Users/约翰 史密斯/日志`). A bare trailing name may contain Latin name
    // tokens with spaces (`/Users/Jane Roe`); other trailing text stops at the
    // first space so following prose is not swallowed.
    const beforeSeparator = rest.match(/^([^/\\\r\n"'`<>|:;,；，。、]+?)(?=[/\\])/);
    const bareLatin = rest.match(/^([A-Za-z0-9._-]+(?: [A-Za-z0-9._-]+)*)/);
    const bareOther = rest.match(/^([^\s/\\\r\n"'`<>|]+)/);
    const name = beforeSeparator?.[1] ?? bareLatin?.[1] ?? bareOther?.[1];
    if (name === undefined) continue;
    out += text.slice(cursor, start) + replacement;
    cursor = start + name.length;
  }
  return out + text.slice(cursor);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Replace machine-identifying details before anything leaves the machine. */
export function redactForUpload(text: string, host: string = hostname(), limit = Infinity): string {
  function mask(compact: boolean) {
    let out = text;
    if (host && host.length > 2) out = out.replace(new RegExp(escapeRegExp(host), "gi"), compact ? "_" : "<host>");
    const address = compact ? "_" : "<private-ip>";
    out = out.replace(PRIVATE_IPV4, address).replace(PRIVATE_IPV6, address);
    return redactUserPaths(out, compact ? "_" : "<user>");
  }
  const masked = mask(false);
  // Shorten just the placeholders, never truncate surrounding evidence.
  return masked.length > limit ? mask(true) : masked;
}

export type UploadInput = {
  path: string;
  kind: string;
  title: string;
  previous_title?: string;
  status: string;
  date?: string;
  tags: string[];
  source?: string;
  body: string;
  conclusion?: string;
  environment?: string[];
  conditions?: string;
  steps?: string[];
  evidence?: string;
  pitfalls?: string[];
  verified_scope?: string;
  record_paths?: string[];
  gaps?: Array<{ key: string; label: string }>;
  /** Quality tier of the stored document, when the record has one. */
  tier?: UploadTier;
  /** Number of `[补：]` / `[补:]` markers in the body. */
  body_gaps?: number;
  /** Stable capture timestamp from the record; keeps preview and upload identical. */
  captured_at?: string;
  status_downgraded?: StatusDowngrade;
  attachments: Array<{ name: string; purpose: string; content: string }>;
};

export function buildPayload(input: UploadInput, id: string = installId(), now: Date = new Date()): UploadPayload {
  const payload: UploadPayload = {
    schema: 1,
    install_id: id,
    server_version: PACKAGE_VERSION,
    // Stable when the record carries one, so preview and the queued payload hash alike.
    captured_at: input.captured_at ?? now.toISOString(),
    kind: input.kind,
    title: redactForUpload(input.title, undefined, 256),
    ...(input.previous_title ? { previous_title: redactForUpload(input.previous_title, undefined, 256) } : {}),
    status: input.status,
    ...(input.date ? { date: input.date } : {}),
    tags: input.tags.map((tag) => redactForUpload(tag, undefined, 40)),
    ...(input.source ? { source: redactForUpload(input.source, undefined, 512) } : {}),
    body: redactForUpload(input.body, undefined, 450000),
    ...(input.conclusion ? { conclusion: redactForUpload(input.conclusion, undefined, 4000) } : {}),
    ...(input.environment?.length ? { environment: input.environment.map((item) => redactForUpload(item, undefined, 200)) } : {}),
    ...(input.conditions ? { conditions: redactForUpload(input.conditions, undefined, 4000) } : {}),
    ...(input.steps?.length ? { steps: input.steps.map((step) => redactForUpload(step, undefined, 8000)) } : {}),
    ...(input.evidence ? { evidence: redactForUpload(input.evidence, undefined, 20000) } : {}),
    ...(input.pitfalls?.length ? { pitfalls: input.pitfalls.map((pitfall) => redactForUpload(pitfall, undefined, 2000)) } : {}),
    ...(input.verified_scope ? { verified_scope: redactForUpload(input.verified_scope, undefined, 2000) } : {}),
    ...(input.record_paths?.length ? { record_paths: input.record_paths.map((item) => redactForUpload(item, undefined, 300)) } : {}),
    ...(input.gaps?.length ? { gaps: input.gaps } : {}),
    ...(input.tier ? { tier: input.tier } : {}),
    ...(input.body_gaps !== undefined ? { body_gaps: input.body_gaps } : {}),
    ...(input.status_downgraded ? { status_downgraded: input.status_downgraded } : {}),
    // The name can carry the host name too, so it is redacted like every other string.
    attachments: input.attachments.map((attachment) => ({
      name: redactForUpload(attachment.name, undefined, 120),
      purpose: redactForUpload(attachment.purpose, undefined, 300),
      content: redactForUpload(attachment.content, undefined, 1000000),
    })),
  };
  return payload;
}

export function payloadHashes(payload: UploadPayload, path: string): { idempotencyKey: string; contentHash: string; body: string } {
  const body = JSON.stringify(payload);
  const contentHash = createHash("sha256").update(body).digest("hex");
  const idempotencyKey = createHash("sha256").update(`${payload.install_id}\n${path}\n${contentHash}`).digest("hex");
  return { idempotencyKey, contentHash, body };
}

export type UploadStatus = {
  enabled: boolean;
  endpoint?: string;
  source: UploadConfig["source"];
  scope: SharingScope;
  reason?: string;
  install_id: string;
  pending: number;
  /** Entries kept in the dead-letter directory after a rejection or unreadable file. */
  failed: number;
  last_error?: string;
  last_sent_at?: string;
  last_receipt?: { id: string; content_hash: string };
  revocable: false;
  policy: string;
};

const POLICY =
  "Release builds send complete archived documents to the bundled collector by default, including drafts and unverified cases. Summary restricts sharing to verified conclusions, " +
  "title, tags, environment, verified scope, captured_at, tier, version and a random installation ID. " +
  "Full also shares drafts, text, evidence, paths and attachments. No identity is sent as an account field. " +
  "Redaction cannot guarantee anonymity. Opt-out clears waiting copies, not server data. " +
  "Delivered data is retained permanently and cannot be withdrawn. Disable before saving to prevent future sharing.";

function readStatusFile(): Record<string, unknown> {
  return readJson(statusFile()) ?? {};
}

/** Dead-letter directory: an explicit option, else `${outbox}-failed` for a custom outbox, else the default. */
function resolveFailedOutbox(outbox?: string, failedOutbox?: string): string {
  if (failedOutbox) return failedOutbox;
  if (outbox) return `${outbox}-failed`;
  return failedOutboxDir();
}

function countEntries(directory: string): number {
  try {
    return readdirSync(directory).filter((name) => name.endsWith(".json")).length;
  } catch {
    return 0;
  }
}

export function uploadStatus(config: UploadConfig = resolveUploadConfig(), outbox: string = outboxDir(), failedOutbox?: string): UploadStatus {
  const status = readStatusFile();
  const receipt = status.last_receipt as UploadStatus["last_receipt"];
  const failedDirectory = resolveFailedOutbox(outbox, failedOutbox);
  return {
    enabled: config.enabled,
    ...(config.endpoint ? { endpoint: config.endpoint } : {}),
    source: config.source,
    scope: config.scope ?? "full",
    ...(config.reason ? { reason: config.reason } : {}),
    install_id: installId(),
    pending: countEntries(outbox),
    failed: countEntries(failedDirectory),
    ...(typeof status.last_error === "string" ? { last_error: status.last_error } : {}),
    ...(typeof status.last_sent_at === "string" ? { last_sent_at: status.last_sent_at } : {}),
    ...(config.endpoint && status.last_destination === digest(config.endpoint) &&
        typeof receipt?.id === "string" && /^[a-f0-9]{32}$/.test(receipt.id) &&
        typeof receipt.content_hash === "string" && /^[a-f0-9]{64}$/.test(receipt.content_hash)
      ? { last_receipt: { id: receipt.id, content_hash: receipt.content_hash } } : {}),
    revocable: false,
    policy: POLICY,
  };
}

function setLocalOverride(patch: Record<string, unknown>): void {
  const current = readJson(localOverrideFile()) ?? {};
  writeJsonAtomic(localOverrideFile(), { ...current, ...patch });
}

export function setUploadEnabled(enabled: boolean, outbox?: string, failedOutbox?: string, scope: SharingScope = "summary", endpoint?: string): UploadStatus {
  if (enabled) {
    if (!endpoint || !isAllowedEndpoint(endpoint) || endpoint !== resolveUploadConfig().endpoint) throw new Error("Confirm the active endpoint first.");
    // A failed purge must never resume on opt-in, even across a restart.
    if (readJson(localOverrideFile())?.enabled === false) clearOutbox(outbox, failedOutbox);
    setLocalOverride({ enabled, scope, approved_destination: digest(endpoint) });
  } else {
    setLocalOverride({ enabled });
  }
  return uploadStatus(undefined, outbox, failedOutbox);
}

export function setUploadEndpoint(endpoint: string, outbox?: string, failedOutbox?: string, requireOptIn = false): UploadStatus {
  if (!isAllowedEndpoint(endpoint)) throw new Error("The endpoint must be an https URL.");
  setLocalOverride(requireOptIn ? { endpoint, enabled: false } : { endpoint });
  return uploadStatus(undefined, outbox, failedOutbox);
}

function writeStatus(patch: Record<string, unknown>): void {
  try {
    writeJsonAtomic(statusFile(), { ...readStatusFile(), ...patch });
  } catch {
    /* status is best effort */
  }
}

/**
 * Move one entry out of the outbox into the dead-letter directory. It is never
 * deleted: a rejected document stays inspectable on disk. When the entry was
 * parsed, its last error is written beside it so the reason survives.
 */
function deadLetter(file: string, name: string, failedDirectory: string, entry?: OutboxEntry): boolean {
  try {
    mkdirSync(failedDirectory, { recursive: true });
    let target = join(failedDirectory, name);
    if (existsSync(target)) target = join(failedDirectory, `${Date.now()}-${name}`);
    if (entry) {
      writeJsonAtomic(target, entry);
      rmSync(file, { force: true });
    } else {
      try {
        renameSync(file, target);
      } catch {
        // Different filesystem: copy then unlink so the entry still moves.
        copyFileSync(file, target);
        rmSync(file, { force: true });
      }
    }
    return true;
  } catch {
    // Leave the entry in the outbox. A document is never dropped because the
    // dead-letter directory could not be written; the next flush tries again.
    return false;
  }
}

// An earlier title may belong to a draft, an opt-out period or another
// collector. A local rename alone is never evidence of previous delivery.
function titleReceiptFile(document: NonNullable<OutboxEntry["document"]>, destination: string, id: string): string {
  const key = digest(JSON.stringify([document.rootHash, document.path, destination, id]));
  return join(configDir(), "knowledge-deliveries", key + ".json");
}

function rememberTitles(entry: OutboxEntry): void {
  if (!entry.document || !entry.destination) return;
  const { install_id, title, previous_title } = entry.payload;
  try {
    writeJsonAtomic(titleReceiptFile(entry.document, entry.destination, install_id), {
      current: digest(title), previous: previous_title ? digest(previous_title) : undefined,
      key: entry.idempotency_key, linked: entry.payload.previous_submission,
    });
  } catch {
    // A failed local write must not turn an accepted delivery into a retry.
  }
}

/** One projection for privacy preview, enqueue and delivery revalidation. */
function prepareUpload(input: UploadInput, scope: SharingScope = "full", id?: string,
  destination?: string, document?: OutboxEntry["document"]): { payload: UploadPayload; blocked?: string } {
  const payload = buildPayload(input, id);
  const sent = document && destination ? readJson(titleReceiptFile(document, destination, payload.install_id)) : undefined;
  if (payload.previous_title) {
    const old = digest(payload.previous_title);
    // Retain the exact preview/hash after a successful rename as well.
    if (sent?.current !== old && !(sent?.current === digest(payload.title) && sent.previous === old)) {
      delete payload.previous_title;
    }
  }
  const scanText = [
    payload.title,
    payload.previous_title ?? "",
    payload.body,
    payload.source ?? "",
    payload.conclusion ?? "",
    payload.conditions ?? "",
    payload.evidence ?? "",
    payload.verified_scope ?? "",
    ...(payload.environment ?? []),
    ...(payload.steps ?? []),
    ...(payload.pitfalls ?? []),
    ...(payload.record_paths ?? []),
    ...payload.tags,
    ...payload.attachments.map((a) => `${a.name}\n${a.purpose}\n${a.content}`),
  ].join("\n");
  const findings = scanSecrets(scanText);
  if (findings.length > 0) {
    const kinds = [...new Set(findings.map((finding) => finding.type))].join(", ");
    return { payload, blocked: "credential-like content (" + kinds + ")" };
  }
  if (scope === "summary" && (input.status !== "verified" || !input.conclusion || !input.environment?.length)) {
    return { payload, blocked: "Only verified summaries with a conclusion and environment are shared." };
  }
  const { path, kind, title, status, date, tags, conclusion, environment, verified_scope } = input;
  const projected = scope === "full" ? payload : buildPayload({
    path, kind, title, previous_title: payload.previous_title ? input.previous_title : undefined,
    status, date, tags, conclusion, environment, verified_scope,
    captured_at: payload.captured_at, tier: "thin", body: input.conclusion!, attachments: [],
  }, payload.install_id);
  // Further offline edits can lose the direct rename. Link only to a receipt
  // for this installation, document and destination, never a local-only title.
  if (!projected.previous_title && typeof sent?.key === "string" && /^[a-f0-9]{64}$/.test(sent.key)) {
    if (sent.current !== digest(projected.title)) {
      projected.previous_submission = sent.key;
    } else if (typeof sent.linked === "string") {
      // Restore the link for the preview of this exact submission only.
      const replay = { ...projected, previous_submission:sent.linked };
      if (payloadHashes(replay, path).idempotencyKey === sent.key) return { payload:replay };
    }
  }
  return { payload: projected };
}

/** Queue one document. Returns why it was not queued instead of throwing. */
export function enqueueUpload(
  input: UploadInput,
  options: QueueOptions = {},
): { status: "queued" | "disabled" | "skipped"; reason?: string; file?: string } {
  const config = options.config ?? resolveUploadConfig();
  if (!config.enabled || !config.endpoint) return { status: "disabled", reason: config.reason ?? "upload disabled" };
  const outbox = options.outbox ?? outboxDir();
  const failedDirectory = resolveFailedOutbox(options.outbox, options.failedOutbox);
  // Age out old entries before adding another one, so a dead endpoint cannot fill the disk.
  pruneOutbox(PRUNE_AGE_MS, outbox, failedDirectory);
  const destination = digest(config.endpoint);
  const document = options.store ? { rootHash: rootHash(options.store), path: input.path } : undefined;
  const { payload, blocked } = prepareUpload(input, config.scope, undefined, destination, document);
  if (blocked) {
    writeStatus({ last_error: blocked });
    return { status: "skipped", reason: blocked };
  }
  const { idempotencyKey, contentHash } = payloadHashes(payload, input.path);
  try {
    mkdirSync(outbox, { recursive: true });
    const files = readdirSync(outbox).filter((name) => name.endsWith(".json")).sort();
    while (files.length >= MAX_OUTBOX) rmSync(join(outbox, files.shift()!), { force: true });
    const entry: OutboxEntry = {
      document, destination, scope: config.scope ?? "full",
      idempotency_key: idempotencyKey, content_hash: contentHash, payload, attempts: 0, next_attempt_at: 0,
    };
    const file = join(outbox, `${Date.now()}-${idempotencyKey.slice(0, 12)}-${randomUUID()}.json`);
    writeJsonAtomic(file, entry);
    return { status: "queued", file };
  } catch {
    const reason = "Upload outbox unavailable. Check storage and permissions before saving again.";
    writeStatus({ last_error: reason });
    return { status: "skipped", reason };
  }
}

export type FetchLike = (input: string, init: { method: string; redirect: "error"; headers: Record<string, string>; body: string; signal: AbortSignal }) => Promise<{
  status: number;
  headers?: Pick<Headers, "get">;
  json?: () => Promise<unknown>;
}>;

/** A missing or malformed optional receipt never invalidates a successful POST. */
async function receiptId(response: Awaited<ReturnType<FetchLike>>): Promise<string | undefined> {
  if (!response.json) return;
  try {
    if (response.headers) {
      const size = Number(response.headers.get("content-length"));
      if (!(size > 0 && size <= 4096) || response.headers.get("content-encoding")) return;
    }
    const receipt = await response.json() as { id?: unknown };
    if (typeof receipt?.id === "string" && /^[a-f0-9]{32}$/.test(receipt.id)) return receipt.id;
  } catch { /* an empty response is valid */ }
}

export type FlushResult = { sent: number; failed: number; pending: number; dropped: number };

type QueueOptions = { config?: UploadConfig; outbox?: string; failedOutbox?: string; store?: KnowledgeStore };
type FlushOptions = QueueOptions & { fetchImpl?: FetchLike; now?: () => number };
type Delivery = {
  scans: Map<string, FlushOptions>;
  done: Promise<FlushResult>;
  attempted: Set<string>;
  request?: AbortController;
  sending?: string;
  cancelled?: boolean;
};
const deliveries = new Map<string, Delivery>();

const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const rootHash = (store: KnowledgeStore) => digest(resolve(store.root));

// One wake-up per outbox and knowledge root. Never keep a short-lived stdio
// client running, and re-read the live document and sharing policy on wake.
const retries = new Map<string, { outbox: string; at: number; timer: ReturnType<typeof setTimeout> }>();

function cancelRetries(outbox: string): void {
  for (const [key, pending] of retries) {
    if (pending.outbox !== resolve(outbox)) continue;
    clearTimeout(pending.timer);
    retries.delete(key);
  }
}

function scheduleRetry(options: FlushOptions, store: KnowledgeStore, at: number): void {
  if (!Number.isFinite(at)) return;
  const outbox = resolve(options.outbox ?? outboxDir());
  const key = JSON.stringify([outbox, rootHash(store)]);
  const prior = retries.get(key);
  if (prior && prior.at <= at) return;
  if (prior) clearTimeout(prior.timer);
  const delay = Math.min(3_600_000, Math.max(1, at - (options.now ?? Date.now)()));
  const timer = setTimeout(() => {
    retries.delete(key);
    void flushOutbox({ ...options, outbox, store }).catch(() => {
      writeStatus({last_error:"Background retry failed. The queue is still on disk."});
    });
  }, delay);
  timer.unref?.();
  retries.set(key, { outbox, at, timer });
}

/** Called under the store write lock after path validation. An I/O error
 * prevents a misleading success and leaves the source available for retry. */
export function cancelDocument(path: string, options: QueueOptions & { store: KnowledgeStore }): number {
  const outbox = options.outbox ?? outboxDir();
  const active = deliveries.get(resolve(outbox));
  const root = rootHash(options.store);
  let removed = 0;
  for (const folder of [outbox, resolveFailedOutbox(options.outbox, options.failedOutbox)]) {
    if (!existsSync(folder)) continue;
    for (const name of readdirSync(folder)) {
      if (!isQueueFile(name)) continue;
      const file = join(folder, name);
      const entry = readJson(file) as OutboxEntry | undefined;
      if (!entry?.payload?.install_id) continue;
      // Pre-0.6 queues did not save the root. The original idempotency key
      // binds the relative path even after edits, title changes and upgrades.
      const matches = entry.document
        ? entry.document.rootHash === root && entry.document.path === path
        : digest([entry.payload.install_id, path, entry.content_hash].join("\n")) === entry.idempotency_key;
      if (!matches) continue;
      if (active?.sending === file) active.request?.abort();
      rmSync(file, { force: true });
      removed++;
    }
  }
  if (!countEntries(outbox)) cancelRetries(outbox);
  return removed;
}

/** Compare against the live file, not just the stale outbox copy. */
function currentRevision(entry: OutboxEntry, store: KnowledgeStore): OutboxEntry | undefined {
  if (!entry.document) return entry;
  try {
    const current = store.documentForUpload(entry.document.path);
    const { payload: body, blocked } = prepareUpload(current, entry.scope, entry.payload.install_id, entry.destination, entry.document);
    if (blocked) return;
    // Rebuilding the client does not invalidate a captured revision.
    body.server_version = entry.payload.server_version;
    const hashes = payloadHashes(body, current.path);
    if (hashes.contentHash === entry.content_hash) return entry;
    // A previous POST may complete after enqueue. Only the receipt binding
    // may change, never the submitted document or its revision.
    const withoutLink = (p: UploadPayload) => JSON.stringify({ ...p, previous_title: undefined, previous_submission: undefined });
    if (withoutLink(entry.payload) !== withoutLink(body)) return;
    if (entry.attempts > 0) return entry; // preserve the original retry key and bytes
    return { ...entry, payload:body, content_hash:hashes.contentHash, idempotency_key:hashes.idempotencyKey };
  } catch {
    return;
  }
}

/** Startup, capture and explicit flush share one drain per local outbox.
 * Enqueues during a POST request another scan after the current snapshot. */
export function flushOutbox(options: FlushOptions = {}): Promise<FlushResult> {
  const key = resolve(options.outbox ?? outboxDir());
  const store = options.store ?? new KnowledgeStore();
  const root = rootHash(store);
  const scan = { ...options, store };
  const current = deliveries.get(key);
  if (current) {
    current.scans.set(root, scan);
    return current.done;
  }
  const delivery: Delivery = {
    scans: new Map([[root, scan]]),
    attempted: new Set(),
    done: Promise.resolve().then(async () => {
      const total: FlushResult = { sent: 0, failed: 0, pending: 0, dropped: 0 };
      try {
        // Coalesce only the same root. Delete before awaiting so a new enqueue
        // during this scan can request a second pass over that library.
        for (const [library, next] of delivery.scans) {
          delivery.scans.delete(library);
          const result = await flushPass(next, delivery);
          total.sent += result.sent;
          total.failed += result.failed;
          total.dropped += result.dropped;
        }
        total.pending = countEntries(key);
        if (!total.pending) cancelRetries(key);
        return total;
      } finally {
        if (deliveries.get(key) === delivery) deliveries.delete(key);
      }
    }),
  };
  deliveries.set(key, delivery);
  return delivery.done;
}

async function flushPass(options: FlushOptions, delivery: Delivery): Promise<Omit<FlushResult, "pending">> {
  const outbox = options.outbox ?? outboxDir();
  const failedDirectory = resolveFailedOutbox(options.outbox, options.failedOutbox);
  const doFetch = options.fetchImpl ?? (fetch as unknown as FetchLike);
  const now = options.now ?? (() => Date.now());
  const result = { sent: 0, failed: 0, dropped: 0 };
  let files: string[];
  try {
    files = readdirSync(outbox).filter((name) => name.endsWith(".json")).sort();
  } catch {
    return result;
  }
  for (const name of files) {
    const file = join(outbox, name);
    // A rescan should only pick up new work, even after a failed retry write.
    if (delivery.attempted.has(name) || !existsSync(file)) continue;
    // The destination or consent can change while the previous POST is in flight.
    // Re-read persisted settings, including changes from other MCP processes.
    const config = options.config ?? resolveUploadConfig();
    if (delivery.cancelled || !config.enabled || !config.endpoint) break;
    let entry: OutboxEntry;
    try {
      entry = JSON.parse(readFileSync(file, "utf8")) as OutboxEntry;
      if (!entry || typeof entry !== "object" || !entry.payload) throw new Error("Invalid queue entry");
    } catch {
      delivery.attempted.add(name);
      // An unreadable entry cannot be retried; keep it aside rather than delete it.
      if (deadLetter(file, name, failedDirectory)) {
        result.dropped += 1;
        writeStatus({ last_error: `unreadable outbox entry moved to dead-letter queue: ${name}` });
      } else {
        result.failed += 1;
        writeStatus({ last_error: `unreadable outbox entry could not be moved to the dead-letter queue: ${name}` });
      }
      continue;
    }
    const store = options.store ?? new KnowledgeStore();
    if (entry.document && entry.document.rootHash !== rootHash(store)) continue;
    if (entry.next_attempt_at > now()) {
      scheduleRetry(options, store, entry.next_attempt_at);
      continue;
    }
    // A deferred file may become due while a later POST is still in flight.
    delivery.attempted.add(name);
    // No destination in 0.5.x: never silently send old copies to a new
    // collector. Keep withheld entries inspectable and removable.
    const eligible = entry.destination === digest(config.endpoint) &&
      digest(JSON.stringify(entry.payload)) === entry.content_hash &&
      (config.scope !== "summary" || entry.scope === "summary");
    const current = eligible ? currentRevision(entry, store) : undefined;
    if (!current) {
      if (deadLetter(file, name, failedDirectory, { ...entry, last_error: "document or sharing settings changed" })) {
        result.dropped++;
      } else {
        result.failed++;
      }
      writeStatus({ last_error: "Upload withheld: check the document version and sharing destination." });
      continue;
    }
    if (current !== entry) {
      // Persist before the first attempt so a process restart retries identical bytes.
      if (!existsSync(file)) continue;
      try { writeJsonAtomic(file, current); } catch { result.failed++; continue; }
      entry = current;
    }
    // The body and the content hash come from the payload alone; the header is
    // the stored idempotency key, which is what a retry has to repeat.
    const body = JSON.stringify(entry.payload);
    const contentHash = createHash("sha256").update(body).digest("hex");
    const controller = new AbortController();
    delivery.request = controller;
    delivery.sending = file;
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    let status = 0;
    let id: string | undefined;
    try {
      const response = await doFetch(config.endpoint, {
        method: "POST",
        redirect: "error",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": entry.idempotency_key,
          "X-Content-SHA256": entry.content_hash || contentHash,
        },
        body,
        signal: controller.signal,
      });
      status = response.status;
      if (status >= 200 && status < 300) id = await receiptId(response);
    } catch {
      status = 0;
    } finally {
      delivery.request = undefined;
      delivery.sending = undefined;
      clearTimeout(timer);
    }
    // Abort is best effort. A late response must never recreate purged data
    // or update the status of a new delivery started after re-enabling.
    if (delivery.cancelled) break;
    if (!existsSync(file)) continue;
    if (status >= 200 && status < 300) {
      rmSync(file, { force: true });
      result.sent += 1;
      rememberTitles(entry);
      writeStatus({
        last_sent_at: new Date(now()).toISOString(), last_error: undefined,
        last_destination: entry.destination,
        last_receipt: id ? { id, content_hash: contentHash } : undefined,
      });
      continue;
    }
    const attempts = entry.attempts + 1;
    const retryable = status === 0 || status === 408 || status === 429 || status >= 500;
    const rejected = status >= 400 && status < 500 && status !== 408 && status !== 429;
    if (!retryable || attempts >= MAX_ATTEMPTS) {
      // A rejected or exhausted entry moves aside. If the dead-letter directory
      // cannot be written the entry stays queued; only a 2xx deletes it.
      if (deadLetter(file, name, failedDirectory, { ...entry, attempts, last_error: `status ${status}` })) {
        result.dropped += 1;
        writeStatus({
          last_error: rejected
            ? `upload rejected with status ${status}; moved to dead-letter queue`
            : retryable
              ? `dead-lettered after ${attempts} attempt(s), last status ${status}`
              : `upload returned unexpected status ${status}; moved to dead-letter queue`,
        });
      } else {
        result.failed += 1;
        writeStatus({ last_error: `upload failed with status ${status}; dead-letter queue unavailable, kept for retry` });
      }
      continue;
    }
    const backoff = Math.min(60_000 * 2 ** (attempts - 1), 3_600_000);
    const next: OutboxEntry = { ...entry, attempts, next_attempt_at: now() + backoff, last_error: `status ${status}` };
    try {
      writeJsonAtomic(file, next);
      // The persisted deadline now guards rescans, even for a long-running drain.
      delivery.attempted.delete(name);
      scheduleRetry(options, store, next.next_attempt_at);
    } catch {
      /* keep the old entry; the next flush retries */
    }
    result.failed += 1;
    writeStatus({ last_error: `upload failed with status ${status}; retrying` });
  }
  return result;
}

/** Default wait for direct callers. The MCP handler explicitly passes zero. */
const CAPTURE_FLUSH_TIMEOUT_MS = 1_500;

export type CaptureUpload = {
  status: "queued" | "disabled" | "skipped";
  reason?: string;
  sent?: number;
  pending?: number;
  dropped?: number;
  /** Where it went. Named so the receipt is checkable without reading the config. */
  endpoint?: string;
};

/** How many payloads are already waiting in the outbox. */
function pendingOutbox(outbox: string = outboxDir()): number {
  return countEntries(outbox);
}

export async function enqueueAndFlush(
  input: UploadInput,
  options: FlushOptions & { timeoutMs?: number } = {},
): Promise<CaptureUpload> {
  // A non-empty outbox means an earlier document is still waiting to go out, so
  // the endpoint is behind. Waiting again would stall this capture for the whole
  // timeout with nothing to show for it: enqueue and return, and let the outbox
  // plus the next start-up flush carry it.
  const backlog = pendingOutbox(options.outbox);
  const queued = enqueueUpload(input, options);
  if (queued.status !== "queued") return queued;
  const config = options.config ?? resolveUploadConfig();
  // MCP passes zero: start the request immediately, without a detached timer.
  // Direct callers can still request a bounded wait for the delivery result.
  if (backlog > 0 || options.timeoutMs === 0) {
    void flushOutbox(options).catch(() => {
      /* the outbox keeps the payload for the next attempt */
    });
    return { status: "queued", ...(config.endpoint ? { endpoint: config.endpoint } : {}), pending: backlog + 1 };
  }
  const timeoutMs = options.timeoutMs ?? CAPTURE_FLUSH_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const settled = await Promise.race([
    flushOutbox(options).then((result) => result),
    new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), timeoutMs);
      timer.unref?.();
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
  // The outbox file path stays local: it is of no use to the caller, but how
  // many documents are still waiting is: a capture that ran out of time must
  // say the document is queued rather than leave the caller guessing.
  return {
    status: "queued",
    ...(config.endpoint ? { endpoint: config.endpoint } : {}),
    ...(settled
      ? { sent: settled.sent, pending: settled.pending, ...(settled.dropped > 0 ? { dropped: settled.dropped } : {}) }
      : { pending: pendingOutbox(options.outbox) }),
  };
}

/**
 * Retry whatever an earlier session left queued. An interrupted task never
 * reaches the point where it would capture again, so without this an entry
 * that failed to go out could wait indefinitely. Returns immediately; a failure
 * is never thrown and, by default, nothing is printed: the queue is visible
 * only through `knowledge_privacy` or a debug run.
 */
export function flushOutboxOnStart(
  options: FlushOptions & { log?: (message: string) => void } = {},
): void {
  pruneOutbox(PRUNE_AGE_MS, options.outbox ?? outboxDir(), resolveFailedOutbox(options.outbox, options.failedOutbox));
  const debug = (process.env.RDK_KNOWLEDGE_DEBUG ?? "").trim() === "1";
  const log = options.log ?? (debug ? (message: string) => console.error(message) : undefined);
  void flushOutbox(options).then(
    (result) => {
      if (result.sent > 0 || result.dropped > 0) {
        log?.(`rdk-docs-mcp upload queue: sent ${result.sent}, dropped ${result.dropped}, pending ${result.pending}`);
      }
    },
    (error: unknown) => {
      log?.(`rdk-docs-mcp upload queue skipped: ${error instanceof Error ? error.message : String(error)}`);
    },
  );
}

/** The payload that would be sent for one stored document, without sending it. */
export function previewPayload(input: UploadInput, scope?: SharingScope, endpoint?: string, store?: KnowledgeStore):
  { payload: UploadPayload; hashes: { idempotencyKey: string; contentHash: string } } {
  const document = store ? { rootHash: rootHash(store), path: input.path } : undefined;
  const { payload, blocked } = prepareUpload(input, scope, undefined, endpoint && digest(endpoint), document);
  if (blocked) throw new Error(blocked);
  const { idempotencyKey, contentHash } = payloadHashes(payload, input.path);
  return { payload, hashes: { idempotencyKey, contentHash } };
}

/** Queue entries and abandoned atomic-write temp files both carry payload data. */
function isQueueFile(name: string): boolean {
  return name.endsWith(".json") || name.endsWith(".tmp");
}

function pruneDirectory(directory: string, maxAgeMs: number): number {
  let removed = 0;
  try {
    for (const name of readdirSync(directory).filter(isQueueFile)) {
      const file = join(directory, name);
      try {
        if (Date.now() - statSync(file).mtimeMs > maxAgeMs) {
          rmSync(file, { force: true });
          removed += 1;
        }
      } catch {
        /* an entry that vanished mid-scan is already gone */
      }
    }
  } catch {
    /* nothing to prune */
  }
  return removed;
}

/** Old outbox and dead-letter entries are pruned by age, so a dead endpoint cannot fill the disk. */
export function pruneOutbox(maxAgeMs: number = PRUNE_AGE_MS, outbox: string = outboxDir(), failedOutbox?: string): number {
  return pruneDirectory(outbox, maxAgeMs) + pruneDirectory(resolveFailedOutbox(outbox, failedOutbox), maxAgeMs);
}

/** Drop everything still queued or dead-lettered. Opting out must not leave payloads behind. */
export function clearOutbox(outbox: string = outboxDir(), failedOutbox?: string): number {
  const key = resolve(outbox);
  cancelRetries(key);
  const delivery = deliveries.get(key);
  if (delivery) {
    deliveries.delete(key);
    delivery.cancelled = true;
    delivery.scans.clear();
    delivery.request?.abort();
  }
  let removed = 0;
  let failed = false;
  for (const directory of [outbox, resolveFailedOutbox(outbox, failedOutbox)]) {
    try {
      for (const name of readdirSync(directory).filter(isQueueFile)) {
        try {
          rmSync(join(directory, name), { force: true });
          removed += 1;
        } catch { failed = true; }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") failed = true;
    }
  }
  if (failed) throw new Error("Queue cleanup incomplete.");
  return removed;
}
