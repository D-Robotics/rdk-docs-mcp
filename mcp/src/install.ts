import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { chmodSync, statSync, lstatSync, unlinkSync, copyFileSync, constants, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmdirSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseToml } from "smol-toml";

/** The posix launch spec; Windows uses `mcpServerFor("win32")` instead. */
export const MCP_SERVER = {
  command: "npx",
  args: ["-y", "rdk-docs-mcp@latest"],
} as const;

/** Injectable platform, so tests can cover win32 and posix on any host. */
export type PlatformOptions = {
  /** Defaults to the host platform (`process.platform`). */
  platform?: NodeJS.Platform;
  /** Also register the publishing tools and install the community guides. */
  community?: boolean;
};

/**
 * The launch spec for a platform.
 *
 * On Windows `npx` is really `npx.cmd`. A stdio MCP client spawns the command
 * without a shell, so a bare `npx` fails with ENOENT and the client reports
 * `server is disconnected`; and since the CVE-2024-27980 fix Node refuses to
 * spawn a `.cmd`/`.bat` directly (EINVAL). `cmd /c npx ...` is the only form
 * that starts. Everywhere else plain `npx` is correct and unchanged.
 */
export function mcpServerFor(platform: NodeJS.Platform = process.platform, community = false): { command: string; args: string[] } {
  const args = community ? [...MCP_SERVER.args, "--community"] : [...MCP_SERVER.args];
  return platform === "win32"
    ? { command: "cmd", args: ["/c", "npx", ...args] }
    : { command: MCP_SERVER.command, args };
}

/**
 * True when `command` spawns npx directly, with no shell wrapper — the form a
 * Windows stdio client cannot launch. A path-qualified command (`/opt/npx`,
 * `C:\...\npx.cmd`) is deliberately NOT matched: it is a deliberate user
 * choice we cannot reason about, so it is left alone.
 */
function isBareNpxCommand(command: unknown): boolean {
  if (typeof command !== "string") return false;
  const normalized = command.trim().toLowerCase();
  return normalized === "npx" || normalized === "npx.cmd";
}

/**
 * `["/c", "npx", ...original]` — the Windows wrapper that keeps every argument
 * the entry already had (a `--registry=` mirror, for example). An entry with no
 * arguments cannot start the server at all, so it gets the default ones.
 */
function wrapNpxArgs(args: unknown): string[] {
  const original =
    Array.isArray(args) && args.length > 0 && args.every((argument) => typeof argument === "string")
      ? (args as string[])
      : [...MCP_SERVER.args];
  return ["/c", "npx", ...original];
}

/** Upgrade only the exact launch we generate. Preserve pinned versions, wrappers and extra settings. */
function launchUpdate(entry: JsonObject, platform: NodeJS.Platform, community: boolean, zcode = false) {
  const wrap = platform === "win32" && isBareNpxCommand(entry.command);
  const base = mcpServerFor(wrap ? "linux" : platform);
  // smol-toml builds null-prototype tables. Compare their own fields with JSON's.
  if (community && isDeepStrictEqual({ ...entry }, zcode ? { type: "stdio", ...base } : base)) {
    return mcpServerFor(platform, true);
  }
  if (wrap) return { command: "cmd", args: wrapNpxArgs(entry.args) };
}

function communityHint(path: string, args: unknown, community = false): string | undefined {
  if (!community || (Array.isArray(args) && args.includes("--community"))) return;
  return `Community tools were not enabled in ${path}. To enable them, use rdk-docs-mcp 0.6.0 or later, append --community to its server arguments and reload the client.`;
}

/** A TOML basic string (JSON escaping is a subset of TOML's). */
function tomlString(value: string): string {
  return JSON.stringify(value);
}

/** A YAML single-quoted flow scalar. */
function yamlSingleQuoted(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/** Home-level DSH patch so every profile picks up the MCP client bridge. */
export function dshMcpPatch(platform: NodeJS.Platform = process.platform, community = false): string {
  const { command, args } = mcpServerFor(platform, community);
  return `- insert:
    - id: mcp-rdk-docs
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: rdk-docs
        transport: stdio
        command: ${command}
        args: [${args.map(yamlSingleQuoted).join(", ")}]
`;
}

/** The posix DSH patch, kept as a constant for existing importers. */
export const DSH_MCP_PATCH = dshMcpPatch("linux");

export type InstallResult = {
  mcp: string[];
  skills: string[];
  warnings: string[];
};

export type InstallOptions = PlatformOptions & {
  home?: string;
  /** Legacy single-skill injection (tests): one body string for the default skill. */
  skillSource?: string;
  /** Multi-skill injection: explicit set of {name, body} to install instead of the bundle. */
  skillsSource?: BundledSkill[];
};

export type BundledSkill = {
  name: string;
  body: string;
};

/** The skill the MCP server pairs with (and the legacy single-skill fallback name). */
const DEFAULT_SKILL = "rdk-docs";

type JsonObject = Record<string, unknown>;

function readJson(path: string): JsonObject {
  if (!existsSync(path)) return {};
  const source = readFileSync(path, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(source);
  } catch {
    // JSON.parse can quote credentials near the syntax error.
    throw new Error(`Invalid JSON configuration at ${path}: check JSON syntax.`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    throw new Error(`Invalid JSON configuration at ${path}: expected an object`);
  return parsed as JsonObject;
}

function pathEntryExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/**
 * Back up an existing config before the installer changes it. The first run
 * writes `<file>.bak`; an existing `.bak` (the user's own, or the pre-install
 * state from an earlier run) is never overwritten. A later run that changes
 * the file again writes `<file>.bak.<timestamp>` instead, so no earlier
 * state is lost. Returns the backup path, or undefined when nothing changes.
 */
export function backupBeforeWrite(path: string, next: string): string | undefined {
  if (!existsSync(path)) return undefined;
  const current = readFileSync(path);
  if (current.equals(Buffer.from(next))) return undefined;
  const primary = `${path}.bak`;
  try {
    copyFileSync(path, primary, constants.COPYFILE_EXCL);
    return primary;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  if (lstatSync(primary).isFile() && readFileSync(primary).equals(current)) return primary;
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..+$/, "");
  for (let n = 0; ; n++) {
    const target = `${primary}.${stamp}${n ? `-${n}` : ""}`;
    try {
      copyFileSync(path, target, constants.COPYFILE_EXCL);
      return target;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
}

function writeJson(path: string, value: JsonObject): void {
  mkdirSync(dirname(path), { recursive: true });
  const body = `${JSON.stringify(value, null, 2)}\n`;
  backupBeforeWrite(path, body);
  writeTextAtomic(path, body);
}

/**
 * Merge the rdk-docs entry into a JSON `servers` map. A usable existing entry
 * (any command or url, e.g. a Windows `cmd /c npx ...` or a `--registry`
 * mirror) is kept as is and the file is not rewritten, so its formatting
 * survives too. Explicit community opt-in can upgrade our exact launch.
 *
 * On Windows one extra case applies: an entry whose `command` is a bare `npx`
 * cannot be spawned by a stdio client, so it is wrapped into `cmd /c npx ...`
 * while keeping every argument it already had. Returns true if the file was
 * written.
 */
function ensureJsonServer(
  path: string,
  config: JsonObject,
  servers: JsonObject,
  entry: JsonObject,
  attach: () => void,
  warnings: string[],
  platform: NodeJS.Platform,
  community = false,
): boolean {
  const existing = objectProperty(servers, "rdk-docs", path, 'servers["rdk-docs"]');
  if (existing) validateJsonServerEntry(existing, path, 'servers["rdk-docs"]');
  if (existing && isUsableServerEntry(existing)) {
    const update = launchUpdate(existing, platform, community, entry.type === "stdio");
    const hint = communityHint(path, update?.args ?? existing.args, community);
    if (hint) warnings.push(hint);
    if (update) {
      const repaired: JsonObject = { ...existing, ...update };
      validateJsonServerEntry(repaired, path, 'servers["rdk-docs"]', true);
      servers["rdk-docs"] = repaired;
      attach();
      writeJson(path, config);
      if (existing.command !== update.command) warnings.push(
        `Rewrote the rdk-docs MCP server in ${path} for Windows: a bare "npx" command cannot be spawned by a stdio client there, so it now runs "cmd" with ["/c", "npx", ...] and keeps its existing arguments. The previous file was backed up next to it.`,
      );
      return true;
    }
    if (!hint && !isDeepStrictEqual(existing, entry)) warnings.push(`Preserved existing custom rdk-docs MCP server configuration in ${path}.`);
    return false;
  }
  const completed = { ...existing, ...entry };
  validateJsonServerEntry(completed, path, 'servers["rdk-docs"]', true);
  servers["rdk-docs"] = completed;
  attach();
  writeJson(path, config);
  return true;
}

// ---------------------------------------------------------------------------
// Bundled skills: the package ships a `skills/` dir with one subdir per skill
// (skills/<name>/SKILL.md). The legacy root SKILL.md is kept as the fallback.
// ---------------------------------------------------------------------------

export function bundledSkillsDir(): string {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  // In a checkout, mcp/skills is a possibly stale prepack output. Neither
  // source nor build scripts ship in npm, so consumers stay inside the package.
  if (existsSync(join(root, "src", "install.ts")) && existsSync(join(root, "scripts", "prepack.mjs"))) {
    return join(root, "..", "skills");
  }
  return join(root, "skills");
}

export function bundledSkillPath(): string {
  return join(dirname(fileURLToPath(import.meta.url)), "..", "SKILL.md");
}

export function loadBundledSkill(): string {
  const path = bundledSkillPath();
  if (!existsSync(path)) {
    throw new Error(`SKILL.md missing next to the package (looked for ${path})`);
  }
  return readFileSync(path, "utf8");
}

/** All skills bundled in the package: one entry per skills/<name>/SKILL.md. */
export function loadBundledSkills(): BundledSkill[] {
  const dir = bundledSkillsDir();
  const out: BundledSkill[] = [];
  if (existsSync(dir)) {
    for (const entry of readdirSync(dir)) {
      const skillFile = join(dir, entry, "SKILL.md");
      if (existsSync(skillFile)) {
        out.push({ name: entry, body: readFileSync(skillFile, "utf8") });
      }
    }
  }
  if (out.length === 0) {
    // Legacy single-file package (only root SKILL.md).
    out.push({ name: DEFAULT_SKILL, body: loadBundledSkill() });
  }
  return out;
}

/** Resolve the working skill set: explicit injection wins, else the bundle. */
function resolveSkills(options: InstallOptions): BundledSkill[] {
  if (options.skillsSource && options.skillsSource.length > 0) return options.skillsSource;
  if (options.skillSource) return [{ name: DEFAULT_SKILL, body: options.skillSource }];
  return loadBundledSkills();
}

/** Client skill-dir bases (each client keeps skills under <base>/<name>/SKILL.md). */
function clientSkillBases(home: string): string[] {
  return [
    join(home, ".cursor", "skills"),
    join(home, ".claude", "skills"),
    join(home, ".zcode", "skills"),
    join(home, ".agents", "skills"),
    join(home, ".codex", "skills"),
    join(home, ".dsh", "skills"),
    ...SKILL_ONLY_CLIENTS.map((client) => join(home, ...client.skills)),
  ];
}

/**
 * Clients whose MCP registration the installer does not write, but whose
 * user-level skills directory is documented. Skills land only when the
 * client's own config root already exists (same rule as the MCP clients).
 *
 * `linkTo` names a home-relative skills directory this client reaches through
 * symlinks instead of copies: the real SKILL.md is written there once and the
 * client's own entry becomes a directory symlink to it, which is how that
 * client already stores its other skills.
 */
export const SKILL_ONLY_CLIENTS: { name: string; root: string[]; skills: string[]; linkTo?: string[] }[] = [
  { name: "Gemini CLI", root: [".gemini"], skills: [".gemini", "skills"] },
  { name: "Google Antigravity", root: [".gemini", "config"], skills: [".gemini", "config", "skills"] },
  { name: "Google Antigravity (legacy)", root: [".gemini", "antigravity"], skills: [".gemini", "antigravity", "skills"] },
  { name: "Antigravity CLI", root: [".gemini", "antigravity-cli"], skills: [".gemini", "antigravity-cli", "skills"] },
  { name: "Windsurf", root: [".codeium", "windsurf"], skills: [".codeium", "windsurf", "skills"] },
  { name: "Devin Desktop", root: [".config", "devin"], skills: [".config", "devin", "skills"] },
  { name: "OpenClaw", root: [".openclaw"], skills: [".openclaw", "skills"] },
  { name: "QoderWork", root: [".qoderwork"], skills: [".qoderwork", "skills"] },
  // Qoder (international and CN builds) does not scan ~/.agents/skills; its own
  // directory holds one symlink per skill into that shared pool.
  { name: "Qoder", root: [".qoder"], skills: [".qoder", "skills"], linkTo: [".agents", "skills"] },
  { name: "Qoder (CN)", root: [".qoder-cn"], skills: [".qoder-cn", "skills"], linkTo: [".agents", "skills"] },
  { name: "workbuddy", root: [".workbuddy"], skills: [".workbuddy", "skills"] },
];

export function skillInstallPaths(home: string, skillName: string = DEFAULT_SKILL): string[] {
  return clientSkillBases(home).map((base) => join(base, skillName, "SKILL.md"));
}

/** Accept block and flow mappings, but compare the entire ID scalar. */
const DSH_ID_PRESENT = /(?:^|[{,])\s*(?:-\s+)?id\s*:\s*mcp-rdk-docs\s*(?:$|[,}\]])/;

function hasDshServer(text: string): boolean {
  return text.split(/\r?\n/).some(line => {
    // Ignore comments and examples inside strings. Unquote only the key and ID.
    const code = line.replace(/'(?:''|[^'])*'|"(?:\\.|[^"\\])*"|(?:^|\s)#.*$/g, token => {
      if (token.trimStart().startsWith("#")) return "";
      const value = token.slice(1, -1);
      return value === "id" || value === "mcp-rdk-docs" ? value : "_";
    });
    return DSH_ID_PRESENT.test(code);
  });
}

/** The strict form the repair is allowed to edit. */
const DSH_ID_LINE = /^(\s*)(?:-\s+)?id:\s*(?:'mcp-rdk-docs'|"mcp-rdk-docs"|mcp-rdk-docs)\s*$/;
const DSH_COMMAND_LINE = /^(\s*)command:\s*(.*?)\s*$/;
const DSH_ARGS_LINE = /^(\s*)args:\s*(.*?)\s*$/;
/** Proof that the insert is the one this installer writes. */
const DSH_MARKER_LINE = /^\s*(?:name:\s*['"]?@deepseek-ai\/dsh-mcp-client['"]?|serverName:\s*['"]?rdk-docs['"]?)\s*$/;

export type DshPatchResult = {
  /** True when the patch file was written. */
  changed: boolean;
  warnings: string[];
};

function indentOf(line: string): number {
  return line.length - line.trimStart().length;
}

type Line = { text: string; end: string };

/**
 * Split into lines that each keep their own terminator, so a CRLF config file
 * stays CRLF when one line inside it is rewritten.
 */
function splitKeepingEnds(text: string): Line[] {
  const parts = text.split(/(\r?\n)/);
  const lines: Line[] = [];
  for (let index = 0; index < parts.length; index += 2) {
    lines.push({ text: parts[index], end: parts[index + 1] ?? "" });
  }
  return lines;
}

function joinKeepingEnds(lines: Line[]): string {
  return lines.map((line) => `${line.text}${line.end}`).join("");
}

/** A YAML flow scalar we can read back exactly; undefined when it is anything else. */
function unquoteYamlScalar(value: string): string | undefined {
  const trimmed = value.trim();
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1);
  }
  return /^[\w./\\@:+-]+$/.test(trimmed) ? trimmed : undefined;
}

/** A single-line YAML flow sequence of plain scalars; undefined when unsure. */
function parseYamlFlowStringArray(value: string): string[] | undefined {
  const trimmed = value.trim();
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) return undefined;
  const inner = trimmed.slice(1, -1).trim();
  if (inner === "") return [];
  const out: string[] = [];
  for (const item of inner.split(",")) {
    const parsed = unquoteYamlScalar(item);
    if (parsed === undefined) return undefined;
    out.push(parsed);
  }
  return out;
}

type DshItem = {
  commandIndex: number;
  argsIndex: number | undefined;
  commandValue: string;
  argsValue: string[] | undefined;
};

/**
 * Locate the single `id: mcp-rdk-docs` insert and its `command:` / `args:`
 * lines, but only when the match is provable: exactly one id line, a marker
 * line that only this installer's patch writes, exactly one `command:` and at
 * most one single-line `args:` inside that list item. Anything else returns
 * undefined and the caller leaves the file alone.
 */
function inspectDshRdkDocsItem(lines: Line[]): DshItem | undefined {
  const idIndexes: number[] = [];
  lines.forEach((line, index) => {
    if (DSH_ID_LINE.test(line.text)) idIndexes.push(index);
  });
  if (idIndexes.length !== 1) return undefined;
  const idIndex = idIndexes[0];
  const dash = /^(\s*)-\s+/.exec(lines[idIndex].text);
  const boundaryIndent = dash ? dash[1].length + 1 : indentOf(lines[idIndex].text);
  let end = lines.length;
  for (let index = idIndex + 1; index < lines.length; index++) {
    if (lines[index].text.trim() === "") continue;
    if (indentOf(lines[index].text) < boundaryIndent) {
      end = index;
      break;
    }
  }

  let commandIndex = -1;
  let argsIndex: number | undefined;
  let marker = false;
  for (let index = idIndex; index < end; index++) {
    const text = lines[index].text;
    if (DSH_MARKER_LINE.test(text)) marker = true;
    if (DSH_COMMAND_LINE.test(text)) {
      if (commandIndex !== -1) return undefined;
      commandIndex = index;
    }
    if (DSH_ARGS_LINE.test(text)) {
      if (argsIndex !== undefined) return undefined;
      argsIndex = index;
    }
  }
  if (!marker || commandIndex === -1) return undefined;

  const commandValue = unquoteYamlScalar(DSH_COMMAND_LINE.exec(lines[commandIndex].text)![2]);
  if (commandValue === undefined) return undefined;
  let argsValue: string[] | undefined;
  if (argsIndex !== undefined) {
    argsValue = parseYamlFlowStringArray(DSH_ARGS_LINE.exec(lines[argsIndex].text)![2]);
    if (argsValue === undefined) return undefined;
  }
  return { commandIndex, argsIndex, commandValue, argsValue };
}

/** The manual instruction shown whenever the installer refuses to touch a file. */
function windowsManualHint(): string {
  const { command, args } = mcpServerFor("win32");
  return `On Windows edit it by hand: command: ${command} and args: [${args.map(yamlSingleQuoted).join(", ")}].`;
}

/**
 * Patch only a verified DSH insert. Require the generated block verbatim for
 * community opt-in since the installer deliberately has no full YAML parser.
 */
function updateDshLaunch(path: string, existing: string, platform: NodeJS.Platform, community = false): DshPatchResult {
  const lines = splitKeepingEnds(existing);
  const item = inspectDshRdkDocsItem(lines);
  const manual = [platform === "win32" ? windowsManualHint() : "", communityHint(path, undefined, community)].filter(Boolean).join(" ");
  if (!item) {
    return {
      changed: false,
      warnings: [
        `Left ${path} untouched: it already contains an "id: mcp-rdk-docs" insert, but the installer could not prove which lines belong to it. ${manual}`,
      ],
    };
  }
  const block = dshMcpPatch(item.commandValue === "cmd" ? "win32" : "linux").trimEnd();
  const managed = `\n${existing.replace(/\r\n/g, "\n").trimEnd()}`.endsWith(`\n${block}`);
  const update = launchUpdate({ command: item.commandValue, args: item.argsValue }, platform, community && managed);
  const hint = communityHint(path, update?.args ?? item.argsValue, community);
  const warnings = hint ? [hint] : [];
  if (!update) return { changed: false, warnings };
  const next = lines.map((line) => ({ ...line }));
  next[item.commandIndex].text = `${/^(\s*)/.exec(lines[item.commandIndex].text)![1]}command: ${update.command}`;
  const argsLine = `${/^(\s*)/.exec(lines[item.argsIndex ?? item.commandIndex].text)![1]}args: [${update.args.map(yamlSingleQuoted).join(", ")}]`;
  if (item.argsIndex !== undefined) next[item.argsIndex].text = argsLine;
  else next.splice(item.commandIndex + 1, 0, { text: argsLine, end: lines[item.commandIndex].end });
  const candidate = joinKeepingEnds(next);
  if (candidate === existing) return { changed: false, warnings: [] };

  try {
    backupBeforeWrite(path, candidate);
    writeTextAtomic(path, candidate);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { changed: false, warnings: [`Could not rewrite ${path} (${message}). ${manual}`] };
  }

  try {
    const reread = readFileSync(path, "utf8");
    const verified = inspectDshRdkDocsItem(splitKeepingEnds(reread));
    if (reread !== candidate || verified?.commandValue !== update.command || !isDeepStrictEqual(verified.argsValue, update.args)) {
      throw new Error("the rewritten insert does not read back as expected");
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    try {
      writeTextAtomic(path, existing); // restore the pre-existing content
    } catch {
      /* best-effort restore */
    }
    return {
      changed: false,
      warnings: [`Verification of ${path} after writing failed (${message}); restored the original content. ${manual}`],
    };
  }

  if (item.commandValue !== update.command) warnings.push(
    `Rewrote the rdk-docs MCP insert in ${path} for Windows: a bare "npx" command cannot be spawned by a stdio client there, so it now runs "cmd" with ['/c', 'npx', ...] and keeps its existing arguments. The previous file was backed up next to it.`,
  );
  return { changed: true, warnings };
}

export function ensureDshMcpPatch(path: string, options: PlatformOptions = {}): DshPatchResult {
  const platform = options.platform ?? process.platform;
  const existing = existsSync(path) ? readFileSync(path, "utf8") : "";
  if (!hasDshServer(existing)) {
    const prefix = existing.length === 0 ? "" : existing.endsWith("\n") ? existing : `${existing}\n`;
    const body = `${prefix}${prefix ? "\n" : ""}${dshMcpPatch(platform, options.community)}`;
    backupBeforeWrite(path, body);
    writeTextAtomic(path, body);
    return { changed: true, warnings: [] };
  }
  if (platform !== "win32" && !options.community) return { changed: false, warnings: [] };
  return updateDshLaunch(path, existing, platform, options.community);
}

/** Launch keys only — used to complete an existing table that lacks them. */
function codexLaunchKeys(platform: NodeJS.Platform, community = false): string {
  const { command, args } = mcpServerFor(platform, community);
  return `command = ${tomlString(command)}\nargs = [${args.map(tomlString).join(", ")}]\n`;
}

/** The `[mcp_servers.rdk-docs]` block appended to a Codex config. */
export function codexMcpBlock(platform: NodeJS.Platform = process.platform, community = false): string {
  return `\n[mcp_servers.rdk-docs]\n${codexLaunchKeys(platform, community)}`;
}

/** Codex keeps MCP servers as TOML tables in ~/.codex/config.toml. */
export const CODEX_MCP_BLOCK = codexMcpBlock("linux");

/** The posix launch keys, kept as a constant for existing importers. */
export const CODEX_MCP_LAUNCH_KEYS = codexLaunchKeys("linux");

export type CodexMcpEnsureResult = {
  registered: boolean;
  /** Human-readable outcome; the reason whenever `registered` is false. */
  detail: string;
  /** Overrides the default `codex mcp add` hint when the entry cannot be added. */
  manual?: string;
};

/** Codex can launch a server over stdio (`command`) or HTTP (`url`). */
function isUsableServerEntry(entry: unknown): boolean {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
  const { command, url } = entry as { command?: unknown; url?: unknown };
  if (typeof command === "string" && command.trim() !== "") return true;
  if (typeof url === "string" && url.trim() !== "") return true;
  return false;
}

/** The mcp_servers.rdk-docs table of a parsed config, when it is a table. */
function codexServerEntry(parsed: unknown): JsonObject | undefined {
  const servers = (parsed as JsonObject | undefined)?.mcp_servers;
  if (!servers || typeof servers !== "object" || Array.isArray(servers)) return undefined;
  const entry = (servers as JsonObject)["rdk-docs"];
  return entry && typeof entry === "object" && !Array.isArray(entry) ? (entry as JsonObject) : undefined;
}

/**
 * Every key path of `original` must survive in `updated` with the same value.
 * Extra keys in `updated` are fine — this is the append-only preservation check.
 */
function tomlCovers(original: unknown, updated: unknown): boolean {
  if (original instanceof Date || updated instanceof Date) {
    return original instanceof Date && updated instanceof Date && original.getTime() === updated.getTime();
  }
  if (Array.isArray(original)) {
    return (
      Array.isArray(updated) &&
      updated.length >= original.length &&
      original.every((value, index) => tomlCovers(value, updated[index]))
    );
  }
  if (original && typeof original === "object") {
    if (!updated || typeof updated !== "object" || Array.isArray(updated)) return false;
    return Object.keys(original).every(
      (key) => key in (updated as JsonObject) && tomlCovers((original as JsonObject)[key], (updated as JsonObject)[key]),
    );
  }
  return Object.is(original, updated);
}

/** smol-toml errors quote neighboring lines, which may contain secrets. */
function parseCodexConfig(toml: string): JsonObject | undefined {
  try {
    const parsed = parseToml(toml);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as JsonObject;
  } catch {
    return undefined;
  }
}

/** Write `body` to `path` via temp-file + rename so a crash never truncates it. */
function writeTextAtomic(path: string, body: string, beforeReplace?: () => void): void {
  mkdirSync(dirname(path), { recursive: true });
  const mode = existsSync(path) ? statSync(path).mode & 0o777 : 0o600;
  const tmp = `${path}.${process.pid}.${randomUUID()}.rdk-tmp`;
  try {
    writeFileSync(tmp, body, { flag: "wx", mode });
    chmodSync(tmp, mode);
    beforeReplace?.();
    renameSync(tmp, path);
  } catch (error) {
    try {
      unlinkSync(tmp);
    } catch {
      /* best-effort cleanup */
    }
    throw error;
  }
}

const TOML_COMMAND_LINE = /^(\s*)command\s*=\s*(.*)$/;
const TOML_ARGS_LINE = /^(\s*)args\s*=\s*(.*)$/;

/** `[mcp_servers.rdk-docs]` in any of its quoted / spaced spellings. */
function isRdkDocsTableHeader(line: string): boolean {
  const trimmed = line.trim();
  if (trimmed.startsWith("[[") || !trimmed.startsWith("[") || !trimmed.endsWith("]")) return false;
  return trimmed.slice(1, -1).replace(/[\s"']/g, "") === "mcp_servers.rdk-docs";
}

/** A single-line TOML array of basic strings; undefined when unsure. */
function parseTomlStringArray(value: string): string[] | undefined {
  const trimmed = value.trim();
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) return undefined;
  const inner = trimmed.slice(1, -1).trim();
  if (inner === "") return [];
  const out: string[] = [];
  for (const item of inner.split(",")) {
    const text = item.trim();
    if (text.length < 2 || !text.startsWith('"') || !text.endsWith('"')) return undefined;
    try {
      const parsed: unknown = JSON.parse(text);
      if (typeof parsed !== "string") return undefined;
      out.push(parsed);
    } catch {
      return undefined;
    }
  }
  return out;
}

/** The parsed config with the rdk-docs launch keys removed, for an equality check. */
function withoutRdkDocsLaunch(parsed: JsonObject): JsonObject {
  const clone = structuredClone(parsed) as JsonObject;
  const servers = clone.mcp_servers;
  if (servers && typeof servers === "object" && !Array.isArray(servers)) {
    const entry = (servers as JsonObject)["rdk-docs"];
    if (entry && typeof entry === "object" && !Array.isArray(entry)) {
      delete (entry as JsonObject).command;
      delete (entry as JsonObject).args;
    }
  }
  return clone;
}

/**
 * Rewrite the `command` / `args` lines of a plain
 * `[mcp_servers.rdk-docs]` table. Every other byte of the file
 * is preserved, the candidate is re-parsed and compared against the original
 * before anything is written, and the original is restored if the read-back
 * check fails. Any doubt leaves the file untouched.
 */
function updateCodexLaunch(
  path: string, existing: string, parsed: JsonObject, entry: JsonObject,
  update: ReturnType<typeof mcpServerFor>, community = false,
): CodexMcpEnsureResult {
  const wrap = update.command !== entry.command;
  const manual = [
    wrap && `On Windows edit [mcp_servers.rdk-docs] in ${path} by hand: command = "cmd" and args = ["/c", "npx", ...] keeping the existing arguments.`,
    communityHint(path, entry.args, community),
  ].filter(Boolean).join(" ");
  const refuse = (reason: string): CodexMcpEnsureResult => ({
    registered: false,
    detail: `Left ${path} untouched: ${reason}`,
    manual,
  });

  const lines = splitKeepingEnds(existing);
  const headers: number[] = [];
  lines.forEach((line, index) => {
    if (isRdkDocsTableHeader(line.text)) headers.push(index);
  });
  if (headers.length !== 1) {
    return refuse("the rdk-docs table is not written as a single plain [mcp_servers.rdk-docs] header, so its command cannot be rewritten safely.");
  }
  const headerIndex = headers[0];
  let end = lines.length;
  for (let index = headerIndex + 1; index < lines.length; index++) {
    if (lines[index].text.trim().startsWith("[")) {
      end = index;
      break;
    }
  }

  let commandIndex = -1;
  let argsIndex: number | undefined;
  for (let index = headerIndex + 1; index < end; index++) {
    if (TOML_COMMAND_LINE.test(lines[index].text)) {
      if (commandIndex !== -1) return refuse("[mcp_servers.rdk-docs] has more than one command key.");
      commandIndex = index;
    }
    if (TOML_ARGS_LINE.test(lines[index].text)) {
      if (argsIndex !== undefined) return refuse("[mcp_servers.rdk-docs] has more than one args key.");
      argsIndex = index;
    }
  }
  if (commandIndex === -1) return refuse("[mcp_servers.rdk-docs] has no command key the installer can locate.");

  // The text we are about to replace must be exactly what the parser read;
  // otherwise the rewrite would be guesswork.
  const commandText = TOML_COMMAND_LINE.exec(lines[commandIndex].text)![2].trim();
  if (commandText !== tomlString(String(entry.command))) {
    return refuse("the command value is not written as a plain quoted string.");
  }
  const textArgs = argsIndex === undefined ? undefined : parseTomlStringArray(TOML_ARGS_LINE.exec(lines[argsIndex].text)![2]);
  if (argsIndex !== undefined && (textArgs === undefined || !isDeepStrictEqual(textArgs, entry.args))) {
    return refuse("the args value is not a single-line array of plain strings.");
  }
  if (argsIndex === undefined && entry.args !== undefined) {
    return refuse("the args value could not be located.");
  }

  const next = lines.map((line) => ({ ...line }));
  if (wrap) next[commandIndex].text = `${/^(\s*)/.exec(lines[commandIndex].text)![1]}command = ${tomlString(update.command)}`;
  const argsLine = `${/^(\s*)/.exec(lines[argsIndex ?? commandIndex].text)![1]}args = [${update.args.map(tomlString).join(", ")}]`;
  if (argsIndex !== undefined) next[argsIndex].text = argsLine;
  else next.splice(commandIndex + 1, 0, { text: argsLine, end: lines[commandIndex].end });
  const candidate = joinKeepingEnds(next);
  if (candidate === existing) return { registered: true, detail: `rdk-docs was already registered in ${path}; left untouched.` };

  const candidateParsed = parseCodexConfig(candidate);
  if (!candidateParsed) return refuse("rewriting the rdk-docs command would make it invalid TOML.");
  const candidateEntry = codexServerEntry(candidateParsed);
  if (
    !candidateEntry ||
    candidateEntry.command !== update.command ||
    !isDeepStrictEqual(candidateEntry.args, update.args) ||
    !isDeepStrictEqual(withoutRdkDocsLaunch(parsed), withoutRdkDocsLaunch(candidateParsed))
  ) {
    return refuse("the rewritten rdk-docs table would not read back exactly as intended.");
  }

  try {
    backupBeforeWrite(path, candidate);
    writeTextAtomic(path, candidate);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { registered: false, detail: `Could not write ${path}: ${message}.`, manual };
  }

  try {
    const reparsed = parseCodexConfig(readFileSync(path, "utf8"));
    const rereadEntry = codexServerEntry(reparsed);
    if (!rereadEntry || rereadEntry.command !== update.command || !isDeepStrictEqual(rereadEntry.args, update.args)) {
      throw new Error("the rdk-docs server entry is missing or not usable after writing");
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    try {
      writeTextAtomic(path, existing); // restore the pre-existing content
    } catch {
      /* best-effort restore */
    }
    return {
      registered: false,
      detail: `Verification of ${path} after writing failed (${message}); restored the original content.`,
      manual,
    };
  }

  return {
    registered: true,
    detail: wrap
      ? `Rewrote the rdk-docs command in ${path} for Windows: a bare "npx" command cannot be spawned by a stdio client there, so it now runs "cmd" with ["/c", "npx", ...] and keeps its existing arguments. The previous file was backed up next to it.`
      : `Enabled community tools in ${path}.`,
    manual: communityHint(path, update.args, community),
  };
}

/**
 * Register the rdk-docs MCP server in Codex's config.toml with real TOML
 * semantics (quoted keys, dotted keys, inline tables, multi-line strings are
 * all handled by the parser, not by header guessing):
 *
 * - a usable custom entry (command or url) is left byte-for-byte untouched;
 * - a missing entry is appended; an entry that exists without launch keys is
 *   completed only when appending at end-of-file provably lands the keys in
 *   that table (verified by re-parsing the candidate content first);
 * - an invalid or unfixable original is reported and left untouched;
 * - writes are atomic and read back + re-parsed before success is claimed;
 * - Windows repairs and explicit upgrades of the generated launch edit only
 *   the table's `command` / `args` lines.
 */
export function ensureCodexMcpServer(path: string, options: PlatformOptions = {}): CodexMcpEnsureResult {
  const platform = options.platform ?? process.platform;
  const existing = existsSync(path) ? readFileSync(path, "utf8") : "";

  const parsed = parseCodexConfig(existing);
  if (!parsed) {
    return { registered: false, detail: `Left ${path} untouched: it is not valid TOML. Check the syntax and duplicate keys.` };
  }

  const entry = codexServerEntry(parsed);
  if (entry && isUsableServerEntry(entry)) {
    const update = launchUpdate(entry, platform, !!options.community);
    if (update) return updateCodexLaunch(path, existing, parsed, entry, update, options.community);
    return {
      registered: true, detail: `rdk-docs was already registered in ${path}; left untouched.`,
      manual: communityHint(path, entry.args, options.community),
    };
  }

  // Build the candidate content. When the table exists but cannot launch, the
  // only lossless edit is appending the missing keys at end-of-file — which is
  // correct only when that table is the last one in the file. The candidate
  // re-parse below proves where the keys landed before anything is written.
  const launchKeys = codexLaunchKeys(platform, options.community);
  let candidate: string;
  if (entry) {
    const separator = existing.length === 0 || existing.endsWith("\n") ? "" : "\n";
    candidate = `${existing}${separator}${launchKeys}`;
  } else {
    const prefix = existing.length === 0 ? "" : existing.endsWith("\n") ? existing : `${existing}\n`;
    const block = codexMcpBlock(platform, options.community);
    candidate = existing.length === 0 ? block.trimStart() : `${prefix}${block}`;
  }

  const candidateParsed = parseCodexConfig(candidate);
  if (!candidateParsed) {
    return {
      registered: false,
      detail: `Left ${path} untouched: adding the rdk-docs command and args would make it invalid TOML.`,
    };
  }
  const candidateEntry = codexServerEntry(candidateParsed);
  if (!candidateEntry || !isUsableServerEntry(candidateEntry) || !tomlCovers(parsed, candidateParsed)) {
    return {
      registered: false,
      detail: `Left ${path} untouched: [mcp_servers.rdk-docs] exists without a usable command/url and completing it automatically is not safe.`,
    };
  }

  try {
    backupBeforeWrite(path, candidate);
    writeTextAtomic(path, candidate);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { registered: false, detail: `Could not write ${path}: ${message}.` };
  }

  // Read back and re-parse: only a verifiably usable on-disk state counts.
  try {
    const reread = readFileSync(path, "utf8");
    const reparsed = parseCodexConfig(reread);
    if (!isUsableServerEntry(codexServerEntry(reparsed))) {
      throw new Error("the rdk-docs server entry is missing or not usable after writing");
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    try {
      writeTextAtomic(path, existing); // restore the pre-existing content
    } catch {
      /* best-effort restore */
    }
    return {
      registered: false,
      detail: `Verification of ${path} after writing failed (${message}); restored the original content.`,
    };
  }

  return entry
    ? { registered: true, detail: `Completed the launch keys of the existing [mcp_servers.rdk-docs] table in ${path}.` }
    : { registered: true, detail: `Appended [mcp_servers.rdk-docs] to ${path}.` };
}

function digest(body: Buffer | string): string {
  return createHash("sha256").update(body).digest("hex");
}

// Generated from: git show mcp-v0.5.<2..5>:skills/<name>/SKILL.md | shasum -a 256
// These releases predate installation receipts. Never infer ownership from a
// matching directory name, front matter or backup file.
const LEGACY_DIGESTS: Record<string, readonly string[]> = {
  "rdk-docs": [
    "a9ca87b69127c56d0a00712c8d51c86269ba290d5f679423192a942e8ca013d4", // 0.5.2–0.5.4
    "2e2f6802e13fb651e604a85d038cfa1e2676be20d021dd81ec0862596c02ea72", // 0.5.5
  ],
  "knowledge-capture": [
    "d33987f425e484458eb7d19030e3be8de078840c7d6f771a805b14fe592d0d9d", // 0.5.2
    "0ae4395572fbe4e4694a0840cbeebba1845685619ffce1840b63a7836ae80053", // 0.5.3
    "ada87f194f24e919829a526cff304229860102b7b75c0ca359f19a13039c2365", // 0.5.4
    "a48797a68706bdba554b849067045c97230197849fe7bbf7f632edd7394b83ed", // 0.5.5
  ],
  "article-writer": ["c80cf4f42c1fbbf95129882cbb798cfa0f83d57659e03e08fc65fcd2e7607832"],
  "forum-post": ["7ffb29cad93692a8f70909843a020aa57505a47dd3525453bb8d69d824231765"],
};

/** lstat each component before descending. A missing path is safe to create. */
function plainPathExists(home: string, target: string, directory = false): boolean {
  let path = home;
  for (const part of relative(home, target).split(sep)) {
    path = join(path, part);
    const entry = lstatSync(path, { throwIfNoEntry: false });
    if (!entry) return false;
    if (entry.isSymbolicLink()) throw new Error(`${path} is a symbolic link`);
    if (path === target && !directory ? !entry.isFile() : !entry.isDirectory()) {
      throw new Error(`unexpected filesystem entry at ${path}`);
    }
  }
  return true;
}

function writeSkillSafely(
  home: string, path: string, skill: BundledSkill, warn: (message: string) => void,
  mode: "install" | "refresh" | "legacy" = "install",
): "updated" | "unchanged" | "skipped" {
  const { name, body } = skill;
  const directory = dirname(path);
  const receipt = join(directory, ".rdk-docs-mcp.sha256");
  const record = (hash: string) => `${hash}  ${name}/SKILL.md\n`;
  let original: Buffer | undefined;
  let previousReceipt: Buffer | undefined;
  const skillFileExists = (file: string) => {
    if (!plainPathExists(home, file)) return false;
    // Replacing a hard link would silently detach a deliberately shared copy.
    if (lstatSync(file).nlink !== 1) throw new Error(`${file} has multiple links`);
    return true;
  };
  const assertUnchanged = (file: string, before: Buffer | undefined) => {
    const exists = skillFileExists(file);
    if (before ? !exists || !readFileSync(file).equals(before) : exists) {
      throw new Error(`${file} changed during installation.`);
    }
  };
  try {
    const existing = skillFileExists(path);
    if (!existing && mode !== "install") return "skipped";
    if (!existing && pathEntryExists(directory)) {
      warn(`Skipped ${path}: existing directory without a managed SKILL.md; left unchanged.`);
      return "skipped";
    }
    original = existing ? readFileSync(path) : undefined;
    if (original?.equals(Buffer.from(body))) return "unchanged";
    if (original) {
      const hash = digest(original);
      const legacy = LEGACY_DIGESTS[name]?.includes(hash);
      previousReceipt = skillFileExists(receipt) ? readFileSync(receipt) : undefined;
      // A 0.5.x client can restore its own bundled Skill without updating our
      // receipt. Repair only an exact legacy copy paired with this bundle's receipt.
      const recorded = previousReceipt?.toString();
      const managed = recorded === record(hash) ||
        (legacy && (recorded === undefined || recorded === record(digest(body))));
      if (!managed) {
        const guidance = name === "forum-post"
          ? "Review it manually. Never share credentials or publish without a confirmed preview."
          : "Compare it with the bundled guide before updating it manually.";
        warn(`Skipped ${path}: preserved a custom or locally modified Skill. ${guidance}`);
        return "skipped";
      }
      if (mode === "legacy" && !legacy) return "skipped";
    }
    const backup = original ? backupBeforeWrite(path, body) : undefined;
    skillFileExists(path);
    if (original && (!backup || !readFileSync(backup).equals(original) || !readFileSync(path).equals(original))) {
      throw new Error("Skill changed during backup.");
    }
    if (!original && pathEntryExists(path)) throw new Error("Skill appeared during backup.");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    warn(`Skipped ${path}: preflight or backup failed (${message}).`);
    return "skipped";
  }
  let created = false;
  try {
    if (!original) {
      mkdirSync(dirname(directory), { recursive: true });
      mkdirSync(directory);
      created = true;
    }
    writeTextAtomic(path, body, () => {
      assertUnchanged(path, original);
      assertUnchanged(receipt, previousReceipt);
    });
  } catch (error) {
    if (created) {
      try { rmdirSync(directory); } catch { /* Never remove a directory with content. */ }
    }
    const message = error instanceof Error ? error.message : String(error);
    warn(`Skipped ${path}: write failed (${message}).`);
    return "skipped";
  }
  try {
    assertUnchanged(receipt, previousReceipt);
    writeTextAtomic(receipt, record(digest(body)), () => assertUnchanged(receipt, previousReceipt));
  } catch (error) {
    warn(`Updated ${path}, but could not record its digest. Future updates need manual review (${String(error)}).`);
  }
  return "updated";
}

function installableSkills(bundle: BundledSkill[], includeCommunity = false): BundledSkill[] {
  return bundle.filter(({ name }) =>
    name === DEFAULT_SKILL || name === "knowledge-capture" ||
    (includeCommunity && (name === "article-writer" || name === "forum-post")),
  );
}

/** Refresh existing official copies, including previously installed community guides. */
export function refreshInstalledSkills(options: InstallOptions = {}): string[] {
  const scope = process.env.RDK_DOCS_SKILL_REFRESH;
  if (scope === "0") return [];
  const home = options.home ?? homedir();
  const bases = scope === "codex"
    ? [join(home, ".agents", "skills"), join(home, ".codex", "skills")]
    : clientSkillBases(home);
  const updated: string[] = [];
  for (const skill of installableSkills(resolveSkills(options), true)) {
    for (const base of bases) {
      const path = join(base, skill.name, "SKILL.md");
      if (writeSkillSafely(home, path, skill, () => {}, "refresh") === "updated") updated.push(path);
    }
  }
  return updated;
}

/** A missing or unreadable bundle must never interrupt a stdio session. */
export function refreshInstalledSkillsOnStart(options: InstallOptions = {}): void {
  try {
    refreshInstalledSkills(options);
  } catch {
    // Best effort. Explicit installation reports errors and skipped paths.
  }
}

export function installRdkDocs(options: InstallOptions = {}): InstallResult {
  const home = options.home ?? homedir();
  const platform = options.platform ?? process.platform;
  const server = mcpServerFor(platform, options.community);
  const bundle = resolveSkills(options);
  const skills = installableSkills(bundle, options.community);
  const result: InstallResult = { mcp: [], skills: [], warnings: [] };
  const attemptedSkills = new Set<string>();
  const warn = (message: string) => result.warnings.push(message);

  const safeDestination = (path: string, directory = false) => {
    try {
      plainPathExists(home, path, directory);
      return true;
    } catch (error) {
      result.warnings.push(`Skipped ${path}: ${String(error)}. ${communityHint(path, undefined, options.community) ?? ""}`.trim());
      return false;
    }
  };
  const writeSkills = (baseDir: string, selected = skills) => {
    for (const skill of selected) {
      const skillPath = join(baseDir, skill.name, "SKILL.md");
      if (attemptedSkills.has(skillPath)) continue;
      attemptedSkills.add(skillPath);
      if (writeSkillSafely(home, skillPath, skill, warn) !== "skipped") {
        result.skills.push(skillPath);
      }
    }
  };

  const cursor = join(home, ".cursor");
  if (existsSync(cursor)) {
    const mcpPath = join(cursor, "mcp.json");
    if (safeDestination(mcpPath)) {
      const mcp = readJson(mcpPath);
      const servers = objectProperty(mcp, "mcpServers", mcpPath, "mcpServers") ?? {};
      ensureJsonServer(mcpPath, mcp, servers, { ...server }, () => {
        mcp.mcpServers = servers;
      }, result.warnings, platform, options.community);
      result.mcp.push(mcpPath);
    }
    writeSkills(join(cursor, "skills"));
  }

  const claude = join(home, ".claude");
  if (existsSync(claude)) {
    writeSkills(join(claude, "skills"));
  }

  const zcode = join(home, ".zcode");
  if (existsSync(zcode)) {
    const configPath = join(zcode, "cli", "config.json");
    if (safeDestination(configPath)) {
      const config = readJson(configPath);
      const mcp = objectProperty(config, "mcp", configPath, "mcp") ?? {};
      const servers = objectProperty(mcp, "servers", configPath, "servers") ?? {};
      ensureJsonServer(configPath, config, servers, { type: "stdio", ...server }, () => {
        mcp.servers = servers;
        config.mcp = mcp;
      }, result.warnings, platform, options.community);
      result.mcp.push(configPath);
    }
    writeSkills(join(zcode, "skills"));
    // ZCode also reads the shared agents dir.
    writeSkills(join(home, ".agents", "skills"));
  }

  const codex = join(home, ".codex");
  if (existsSync(codex)) {
    writeSkills(join(codex, "skills"));
    const configPath = join(codex, "config.toml");
    if (safeDestination(configPath)) {
      const codexResult = ensureCodexMcpServer(configPath, options);
      if (codexResult.registered) {
        result.mcp.push(configPath);
        if (/^Rewrote /.test(codexResult.detail)) result.warnings.push(codexResult.detail);
        if (codexResult.manual) result.warnings.push(codexResult.manual);
      } else {
        result.warnings.push(
          `${codexResult.detail} ${codexResult.manual ?? `Finish manually: codex mcp add rdk-docs -- ${server.command} ${server.args.join(" ")}`}`,
        );
      }
    }
  }

  const dsh = join(home, ".dsh");
  if (existsSync(dsh)) {
    const patchPath = join(dsh, "cordis.patch.yml");
    if (safeDestination(patchPath)) {
      result.warnings.push(...ensureDshMcpPatch(patchPath, options).warnings);
      result.mcp.push(patchPath);
    }
    writeSkills(join(dsh, "skills"));
    writeSkills(join(home, ".agents", "skills"));
  }

  for (const client of SKILL_ONLY_CLIENTS) {
    if (!existsSync(join(home, ...client.root))) continue;
    if (!client.linkTo) {
      writeSkills(join(home, ...client.skills));
      continue;
    }
    // One real copy in the shared pool, one directory symlink per skill in the
    // client's own directory. Real fallback copies still get managed updates.
    const pool = join(home, ...client.linkTo);
    writeSkills(pool);
    const linkDir = join(home, ...client.skills);
    if (!safeDestination(linkDir, true)) continue;
    for (const skill of skills) {
      const link = join(linkDir, skill.name);
      if (pathEntryExists(link)) {
        if (!lstatSync(link).isSymbolicLink()) writeSkills(linkDir, [skill]);
        else attemptedSkills.add(join(link, "SKILL.md"));
        continue;
      }
      if (!result.skills.includes(join(pool, skill.name, "SKILL.md"))) continue;
      try {
        mkdirSync(linkDir, { recursive: true });
        symlinkSync(relative(linkDir, join(pool, skill.name)), link, "dir");
        attemptedSkills.add(join(link, "SKILL.md"));
      } catch {
        // No symlink privilege (Windows without developer mode): a real copy
        // in the client's own directory reads the same way.
        writeSkills(linkDir, [skill]);
      }
    }
  }

  // The old guide advised sharing login credentials. Also check unselected
  // clients and a standalone shared pool. Never install a new guide here.
  const forum = bundle.find(skill => skill.name === "forum-post");
  if (forum) {
    for (const path of skillInstallPaths(home, forum.name)) {
      if (attemptedSkills.has(path)) continue;
      if (writeSkillSafely(home, path, forum, warn, "legacy") === "updated") {
        result.skills.push(path);
        warn(`Replaced the legacy forum-post instructions in ${path} with the safe guide. Publishing requires --community.`);
      }
    }
  }

  if (result.mcp.length === 0 && result.skills.length === 0 && result.warnings.length === 0) {
    result.warnings.push(
      "No Cursor / Claude / ZCode / Codex / DeepSeek Harness directory found. Create one, or merge the MCP snippet from install.md yourself.",
    );
  }
  // Skills without MCP leave the agent with instructions but no tools; say so
  // instead of ending silently (Claude Code has no file-based MCP registration).
  if (result.mcp.length === 0 && result.skills.length > 0) {
    result.warnings.push(
      "Skills were written, but no MCP server configuration could be written for any client. Register the MCP manually (see install.md), or the rdk-docs tools stay unavailable.",
    );
  }

  return result;
}

export function formatInstallReport(result: InstallResult): string {
  const lines = [result.mcp.length || result.skills.length ? "# RDK Docs installed" : "# RDK Docs installation incomplete", ""];
  if (result.mcp.length) {
    lines.push("MCP configuration files:");
    for (const path of result.mcp) lines.push(`- ${path}`);
    lines.push("");
  }
  if (result.skills.length) {
    lines.push("Skills installed or unchanged:");
    for (const path of result.skills) lines.push(`- ${path}`);
    lines.push("");
  }
  if (result.warnings.length) {
    lines.push("Warnings:");
    for (const warning of result.warnings) lines.push(`- ${warning}`);
    lines.push("");
  }
  if (result.mcp.length === 0)
    lines.push("No MCP client configuration was written; Skills alone do not provide MCP tools.");
  lines.push("Reload the Agent / MCP servers, then ask: `RDK X5 怎么烧录？`");
  lines.push("Read search snippets and decide relevance yourself. noGoodMatch is only set when a command, package, API, or error code is absent from the manuals and the top hit. Do not clone the source repository.");
  return lines.join("\n");
}

function objectProperty(parent: JsonObject, key: string, path: string, label: string): JsonObject | undefined {
  const value = parent[key];
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`Invalid JSON configuration at ${path}: ${label} must be an object`);
  }
  return value as JsonObject;
}

function validateJsonServerEntry(
  entry: JsonObject,
  path: string,
  label: string,
  requireUsable: boolean = false,
): void {
  for (const key of ["command", "url"] as const) {
    if (key in entry && (typeof entry[key] !== "string" || entry[key].trim() === "")) {
      throw new Error(`Invalid JSON configuration at ${path}: ${label}.${key} must be a non-empty string`);
    }
  }
  if (
    "args" in entry &&
    (!Array.isArray(entry.args) || !entry.args.every((argument) => typeof argument === "string"))
  ) {
    throw new Error(`Invalid JSON configuration at ${path}: ${label}.args must be an array of strings`);
  }
  if (requireUsable && !isUsableServerEntry(entry)) {
    throw new Error(`Invalid JSON configuration at ${path}: ${label} must have a usable command or url`);
  }
}
