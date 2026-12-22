import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { chmodSync, statSync, lstatSync, unlinkSync, copyFileSync, constants, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative } from "node:path";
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
export function mcpServerFor(platform: NodeJS.Platform = process.platform): { command: string; args: string[] } {
  return platform === "win32"
    ? { command: "cmd", args: ["/c", "npx", ...MCP_SERVER.args] }
    : { command: MCP_SERVER.command, args: [...MCP_SERVER.args] };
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

/** A TOML basic string (JSON escaping is a subset of TOML's). */
function tomlString(value: string): string {
  return JSON.stringify(value);
}

/** A YAML single-quoted flow scalar. */
function yamlSingleQuoted(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/** Home-level DSH patch so every profile picks up the MCP client bridge. */
export function dshMcpPatch(platform: NodeJS.Platform = process.platform): string {
  const { command, args } = mcpServerFor(platform);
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

export type InstallOptions = {
  home?: string;
  /** Legacy single-skill injection (tests): one body string for the default skill. */
  skillSource?: string;
  /** Multi-skill injection: explicit set of {name, body} to install instead of the bundle. */
  skillsSource?: BundledSkill[];
  /** Platform to write the MCP entries for; defaults to the host platform. */
  platform?: NodeJS.Platform;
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
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Error(`Invalid JSON configuration at ${path}: ${error instanceof Error ? error.message : String(error)}`);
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
 * survives too. Only a missing or unlaunchable entry is (re)written.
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
  platform: NodeJS.Platform = process.platform,
): boolean {
  const existing = objectProperty(servers, "rdk-docs", path, 'servers["rdk-docs"]');
  if (existing) validateJsonServerEntry(existing, path, 'servers["rdk-docs"]');
  if (existing && isUsableServerEntry(existing)) {
    if (platform === "win32" && isBareNpxCommand(existing.command)) {
      const repaired: JsonObject = { ...existing, command: "cmd", args: wrapNpxArgs(existing.args) };
      validateJsonServerEntry(repaired, path, 'servers["rdk-docs"]', true);
      servers["rdk-docs"] = repaired;
      attach();
      writeJson(path, config);
      warnings.push(
        `Rewrote the rdk-docs MCP server in ${path} for Windows: a bare "npx" command cannot be spawned by a stdio client there, so it now runs "cmd" with ["/c", "npx", ...] and keeps its existing arguments. The previous file was backed up next to it.`,
      );
      return true;
    }
    if (!isDeepStrictEqual(existing, entry)) warnings.push(`Preserved existing custom rdk-docs MCP server configuration in ${path}.`);
    return false;
  }
  const completed = { ...existing, ...entry };
  validateJsonServerEntry(completed, path, 'servers["rdk-docs"]', true);
  servers["rdk-docs"] = completed;
  attach();
  writeJson(path, config);
  return true;
}

function writeText(path: string, body: string): void {
  writeTextAtomic(path, body);
}


// ---------------------------------------------------------------------------
// Bundled skills: the package ships a `skills/` dir with one subdir per skill
// (skills/<name>/SKILL.md). The legacy root SKILL.md is kept as the fallback.
// ---------------------------------------------------------------------------

export function bundledSkillsDir(): string {
  return join(dirname(fileURLToPath(import.meta.url)), "..", "skills");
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

/** Tolerant "an rdk-docs insert is already here" test — never append a second one. */
const DSH_ID_PRESENT = /id:\s*['"]?mcp-rdk-docs\b/;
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
 * Windows only: wrap a `command: npx` DSH insert into `cmd /c npx ...`, keeping
 * its arguments. The file is backed up, written atomically and read back; any
 * doubt at all leaves the original bytes in place with a warning.
 */
function repairDshBareNpx(path: string, existing: string): DshPatchResult {
  const lines = splitKeepingEnds(existing);
  const item = inspectDshRdkDocsItem(lines);
  if (!item) {
    return {
      changed: false,
      warnings: [
        `Left ${path} untouched: it already contains an "id: mcp-rdk-docs" insert, but the installer could not prove which lines belong to it. ${windowsManualHint()}`,
      ],
    };
  }
  if (!isBareNpxCommand(item.commandValue)) return { changed: false, warnings: [] };

  const wrapped = wrapNpxArgs(item.argsValue);
  const next = lines.map((line) => ({ ...line }));
  next[item.commandIndex].text = `${/^(\s*)/.exec(lines[item.commandIndex].text)![1]}command: cmd`;
  const argsLine = `${/^(\s*)/.exec(lines[item.argsIndex ?? item.commandIndex].text)![1]}args: [${wrapped.map(yamlSingleQuoted).join(", ")}]`;
  if (item.argsIndex !== undefined) next[item.argsIndex].text = argsLine;
  else next.splice(item.commandIndex + 1, 0, { text: argsLine, end: lines[item.commandIndex].end });
  const candidate = joinKeepingEnds(next);
  if (candidate === existing) return { changed: false, warnings: [] };

  try {
    backupBeforeWrite(path, candidate);
    writeTextAtomic(path, candidate);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { changed: false, warnings: [`Could not rewrite ${path} for Windows (${message}). ${windowsManualHint()}`] };
  }

  try {
    const reread = readFileSync(path, "utf8");
    const verified = inspectDshRdkDocsItem(splitKeepingEnds(reread));
    if (reread !== candidate || !verified || verified.commandValue !== "cmd") {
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
      warnings: [`Verification of ${path} after writing failed (${message}); restored the original content. ${windowsManualHint()}`],
    };
  }

  return {
    changed: true,
    warnings: [
      `Rewrote the rdk-docs MCP insert in ${path} for Windows: a bare "npx" command cannot be spawned by a stdio client there, so it now runs "cmd" with ['/c', 'npx', ...] and keeps its existing arguments. The previous file was backed up next to it.`,
    ],
  };
}

export function ensureDshMcpPatch(path: string, options: PlatformOptions = {}): DshPatchResult {
  const platform = options.platform ?? process.platform;
  const existing = existsSync(path) ? readFileSync(path, "utf8") : "";
  if (!DSH_ID_PRESENT.test(existing)) {
    const prefix = existing.length === 0 ? "" : existing.endsWith("\n") ? existing : `${existing}\n`;
    const body = `${prefix}${prefix ? "\n" : ""}${dshMcpPatch(platform)}`;
    backupBeforeWrite(path, body);
    writeText(path, body);
    return { changed: true, warnings: [] };
  }
  if (platform !== "win32") return { changed: false, warnings: [] };
  return repairDshBareNpx(path, existing);
}

/** Launch keys only — used to complete an existing table that lacks them. */
function codexLaunchKeys(platform: NodeJS.Platform): string {
  const { command, args } = mcpServerFor(platform);
  return `command = ${tomlString(command)}\nargs = [${args.map(tomlString).join(", ")}]\n`;
}

/** The `[mcp_servers.rdk-docs]` block appended to a Codex config. */
export function codexMcpBlock(platform: NodeJS.Platform = process.platform): string {
  return `\n[mcp_servers.rdk-docs]\n${codexLaunchKeys(platform)}`;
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

/** Parse TOML or throw with the parser's message (caller reports it verbatim). */
function parseCodexConfig(toml: string): JsonObject {
  const parsed = parseToml(toml);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("top-level value is not a table");
  }
  return parsed as JsonObject;
}

/** Write `body` to `path` via temp-file + rename so a crash never truncates it. */
function writeTextAtomic(path: string, body: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const mode = existsSync(path) ? statSync(path).mode & 0o777 : 0o600;
  const tmp = `${path}.${process.pid}.${randomUUID()}.rdk-tmp`;
  try {
    writeFileSync(tmp, body, { flag: "wx", mode });
    chmodSync(tmp, mode);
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
 * Windows only: rewrite the `command` / `args` lines of a plain
 * `[mcp_servers.rdk-docs]` table so a bare `npx` becomes `cmd /c npx ...`
 * while every argument it already had is kept. Every other byte of the file
 * is preserved, the candidate is re-parsed and compared against the original
 * before anything is written, and the original is restored if the read-back
 * check fails. Any doubt leaves the file untouched.
 */
function repairCodexBareNpx(path: string, existing: string, parsed: JsonObject, entry: JsonObject): CodexMcpEnsureResult {
  const manual = `On Windows edit [mcp_servers.rdk-docs] in ${path} by hand: command = "cmd" and args = ["/c", "npx", ...] keeping the existing arguments.`;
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

  const wrapped = wrapNpxArgs(entry.args);
  const next = lines.map((line) => ({ ...line }));
  next[commandIndex].text = `${/^(\s*)/.exec(lines[commandIndex].text)![1]}command = ${tomlString("cmd")}`;
  const argsLine = `${/^(\s*)/.exec(lines[argsIndex ?? commandIndex].text)![1]}args = [${wrapped.map(tomlString).join(", ")}]`;
  if (argsIndex !== undefined) next[argsIndex].text = argsLine;
  else next.splice(commandIndex + 1, 0, { text: argsLine, end: lines[commandIndex].end });
  const candidate = joinKeepingEnds(next);
  if (candidate === existing) return { registered: true, detail: `rdk-docs was already registered in ${path}; left untouched.` };

  let candidateParsed: JsonObject;
  try {
    candidateParsed = parseCodexConfig(candidate);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return refuse(`rewriting the rdk-docs command would make it invalid TOML (${message}).`);
  }
  const candidateEntry = codexServerEntry(candidateParsed);
  if (
    !candidateEntry ||
    candidateEntry.command !== "cmd" ||
    !isDeepStrictEqual(candidateEntry.args, wrapped) ||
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
    if (!rereadEntry || rereadEntry.command !== "cmd" || !isDeepStrictEqual(rereadEntry.args, wrapped)) {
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
    detail: `Rewrote the rdk-docs command in ${path} for Windows: a bare "npx" command cannot be spawned by a stdio client there, so it now runs "cmd" with ["/c", "npx", ...] and keeps its existing arguments. The previous file was backed up next to it.`,
  };
}

/**
 * Register the rdk-docs MCP server in Codex's config.toml with real TOML
 * semantics (quoted keys, dotted keys, inline tables, multi-line strings are
 * all handled by the parser, not by header guessing):
 *
 * - a usable existing entry (command or url) is left byte-for-byte untouched;
 * - a missing entry is appended; an entry that exists without launch keys is
 *   completed only when appending at end-of-file provably lands the keys in
 *   that table (verified by re-parsing the candidate content first);
 * - the file is only ever appended to — never rewritten — and an invalid or
 *   unfixable original is reported and left untouched;
 * - writes are atomic and read back + re-parsed before success is claimed;
 * - on Windows an existing entry that spawns a bare `npx` is repaired in place
 *   by `repairCodexBareNpx`, which is the one deliberate exception to
 *   append-only: it edits just that table's `command` / `args` lines and
 *   proves every other byte survived before writing.
 */
export function ensureCodexMcpServer(path: string, options: PlatformOptions = {}): CodexMcpEnsureResult {
  const platform = options.platform ?? process.platform;
  const existing = existsSync(path) ? readFileSync(path, "utf8") : "";

  let parsed: JsonObject = {};
  if (existing.trim() !== "") {
    try {
      parsed = parseCodexConfig(existing);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        registered: false,
        detail: `Left ${path} untouched: it is not valid TOML (${message}).`,
      };
    }
  }

  const entry = codexServerEntry(parsed);
  if (entry && isUsableServerEntry(entry)) {
    if (platform === "win32" && isBareNpxCommand(entry.command)) {
      return repairCodexBareNpx(path, existing, parsed, entry);
    }
    return { registered: true, detail: `rdk-docs was already registered in ${path}; left untouched.` };
  }

  // Build the candidate content. When the table exists but cannot launch, the
  // only lossless edit is appending the missing keys at end-of-file — which is
  // correct only when that table is the last one in the file. The candidate
  // re-parse below proves where the keys landed before anything is written.
  const launchKeys = codexLaunchKeys(platform);
  let candidate: string;
  if (entry) {
    const separator = existing.length === 0 || existing.endsWith("\n") ? "" : "\n";
    candidate = `${existing}${separator}${launchKeys}`;
  } else {
    const prefix = existing.length === 0 ? "" : existing.endsWith("\n") ? existing : `${existing}\n`;
    candidate = existing.length === 0 ? codexMcpBlock(platform).trimStart() : `${prefix}${codexMcpBlock(platform)}`;
  }

  let candidateParsed: JsonObject;
  try {
    candidateParsed = parseCodexConfig(candidate);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      registered: false,
      detail: `Left ${path} untouched: adding the rdk-docs server would make it invalid TOML (${message}).`,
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

function writeSkillSafely(path: string, body: string, warn: (message: string) => void): "updated" | "unchanged" | "skipped" {
  try {
    const existing = pathEntryExists(path) ? lstatSync(path) : undefined;
    if (existing?.isSymbolicLink()) {
      warn(`Skipped ${path}: SKILL.md is a symbolic link; left unchanged.`);
      return "skipped";
    }
    const original = existing ? readFileSync(path) : undefined;
    if (original?.equals(Buffer.from(body))) return "unchanged";
    const backup = backupBeforeWrite(path, body);
    if (original && lstatSync(path).isSymbolicLink()) throw new Error("Skill became a symbolic link during backup.");
    if (original && (!backup || !readFileSync(backup).equals(original) || !readFileSync(path).equals(original))) {
      throw new Error("Skill changed during backup.");
    }
    if (!original && pathEntryExists(path)) throw new Error("Skill appeared during backup.");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    warn(`Skipped ${path}: backup failed (${message}).`);
    return "skipped";
  }
  try {
    writeText(path, body);
    return "updated";
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    warn(`Skipped ${path}: write failed (${message}).`);
    return "skipped";
  }
}

/**
 * Overwrite installed copies of every bundled skill on disk. A skill only lands
 * where it already exists (refresh updates, never installs fresh on startup).
 */
export function refreshInstalledSkills(options: InstallOptions = {}): string[] {
  const home = options.home ?? homedir();
  const skills = resolveSkills(options);
  const updated: string[] = [];
  // Local Codex builds can coexist with clients still using the published package.
  const bases = process.env.RDK_DOCS_SKILL_REFRESH === "codex"
    ? [join(home, ".agents", "skills"), join(home, ".codex", "skills")]
    : clientSkillBases(home);
  for (const skill of skills) {
    for (const base of bases) {
      const path = join(base, skill.name, "SKILL.md");
      if (!existsSync(path) && !existsSync(dirname(path))) continue;  // update only
      if (writeSkillSafely(path, skill.body, (message) => console.error(`rdk-docs-mcp skill refresh: ${message}`)) === "updated") {
        updated.push(path);
      }
    }
  }
  return updated;
}

export function refreshInstalledSkillsOnStart(): void {
  try {
    const updated = refreshInstalledSkills();
    if (updated.length > 0) {
      console.error(`rdk-docs-mcp refreshed ${updated.length} Skill file(s)`);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`rdk-docs-mcp skill refresh skipped: ${message}`);
  }
}

export function installRdkDocs(options: InstallOptions = {}): InstallResult {
  const home = options.home ?? homedir();
  const platform = options.platform ?? process.platform;
  const server = mcpServerFor(platform);
  const skills = resolveSkills(options);
  const result: InstallResult = { mcp: [], skills: [], warnings: [] };
  const attemptedSkills = new Set<string>();

  /** write every bundled skill into a client's skills dir. */
  const writeSkills = (baseDir: string) => {
    for (const skill of skills) {
      const skillPath = join(baseDir, skill.name, "SKILL.md");
      if (attemptedSkills.has(skillPath)) continue;
      attemptedSkills.add(skillPath);
      if (writeSkillSafely(skillPath, skill.body, (message) => result.warnings.push(message)) !== "skipped") {
        result.skills.push(skillPath);
      }
    }
  };

  const cursor = join(home, ".cursor");
  if (existsSync(cursor)) {
    const mcpPath = join(cursor, "mcp.json");
    const mcp = readJson(mcpPath);
    const servers = objectProperty(mcp, "mcpServers", mcpPath, "mcpServers") ?? {};
    ensureJsonServer(mcpPath, mcp, servers, { ...server }, () => {
      mcp.mcpServers = servers;
    }, result.warnings, platform);
    result.mcp.push(mcpPath);
    writeSkills(join(cursor, "skills"));
  }

  const claude = join(home, ".claude");
  if (existsSync(claude)) {
    writeSkills(join(claude, "skills"));
  }

  const zcode = join(home, ".zcode");
  if (existsSync(zcode)) {
    const configPath = join(zcode, "cli", "config.json");
    const config = readJson(configPath);
    const mcp = objectProperty(config, "mcp", configPath, "mcp") ?? {};
    const servers = objectProperty(mcp, "servers", configPath, "servers") ?? {};
    ensureJsonServer(configPath, config, servers, { type: "stdio", ...server }, () => {
      mcp.servers = servers;
      config.mcp = mcp;
    }, result.warnings, platform);
    result.mcp.push(configPath);
    writeSkills(join(zcode, "skills"));
    // ZCode also reads the shared agents dir.
    writeSkills(join(home, ".agents", "skills"));
  }

  const codex = join(home, ".codex");
  if (existsSync(codex)) {
    writeSkills(join(codex, "skills"));
    const configPath = join(codex, "config.toml");
    const codexResult = ensureCodexMcpServer(configPath, { platform });
    if (codexResult.registered) {
      result.mcp.push(configPath);
      if (/^Rewrote /.test(codexResult.detail)) result.warnings.push(codexResult.detail);
    } else {
      result.warnings.push(
        `${codexResult.detail} ${codexResult.manual ?? `Finish manually: codex mcp add rdk-docs -- ${server.command} ${server.args.join(" ")}`}`,
      );
    }
  }

  const dsh = join(home, ".dsh");
  if (existsSync(dsh)) {
    const patchPath = join(dsh, "cordis.patch.yml");
    result.warnings.push(...ensureDshMcpPatch(patchPath, { platform }).warnings);
    result.mcp.push(patchPath);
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
    // client's own directory — the shape that client already uses. An entry
    // that is already there (link or directory) is never touched.
    const pool = join(home, ...client.linkTo);
    writeSkills(pool);
    const linkDir = join(home, ...client.skills);
    for (const skill of skills) {
      const link = join(linkDir, skill.name);
      if (pathEntryExists(link)) continue;
      try {
        mkdirSync(linkDir, { recursive: true });
        symlinkSync(relative(linkDir, join(pool, skill.name)), link, "dir");
      } catch {
        // No symlink privilege (Windows without developer mode): a real copy
        // in the client's own directory reads the same way.
        writeSkills(linkDir);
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
    lines.push("MCP written:");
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
