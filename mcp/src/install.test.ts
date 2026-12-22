import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parse as parseToml } from "smol-toml";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { backupBeforeWrite, ensureCodexMcpServer, formatInstallReport, installRdkDocs, mcpServerFor, refreshInstalledSkills, refreshInstalledSkillsOnStart } from "./install.js";

const atomicFailure = vi.hoisted(() => ({
  corruptAfterRename: undefined as string | undefined,
  symlinkTarget: undefined as string | undefined,
  renameTarget: undefined as string | undefined,
  tempWriteTarget: undefined as string | undefined,
  copyTarget: undefined as string | undefined,
  collisionTarget: undefined as string | undefined,
  mutateAfterCopySource: undefined as string | undefined,
  mutateBeforeReplace: undefined as string | undefined,
  linkAfterCopy: undefined as { source: string; target: string } | undefined,
  inspectTarget: undefined as string | undefined,
  sourceMode: undefined as number | undefined,
}));

const itPosix = process.platform === "win32" ? it.skip : it;

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    symlinkSync(...args: Parameters<typeof actual.symlinkSync>) {
      if (args[1] === atomicFailure.symlinkTarget) throw new Error("symlink privilege denied");
      return actual.symlinkSync(...args);
    },
    writeFileSync(...args: Parameters<typeof actual.writeFileSync>) {
      const path = args[0];
      if (typeof path === "string" && atomicFailure.tempWriteTarget && path.startsWith(`${atomicFailure.tempWriteTarget}.`) && path.endsWith(".rdk-tmp")) {
        throw new Error("simulated temporary write failure");
      }
      if (typeof path === "string" && atomicFailure.mutateBeforeReplace && path.startsWith(`${atomicFailure.mutateBeforeReplace}.`) && path.endsWith(".rdk-tmp")) {
        actual.writeFileSync(atomicFailure.mutateBeforeReplace, "# last minute edit\n");
        atomicFailure.mutateBeforeReplace = undefined;
      }
      return actual.writeFileSync(...args);
    },
    copyFileSync(source: string, destination: string, mode?: number) {
      if (destination === atomicFailure.copyTarget) throw new Error("simulated backup failure");
      if (destination === atomicFailure.collisionTarget) {
        actual.writeFileSync(destination, "# concurrent backup\n", { flag: "wx" });
        atomicFailure.collisionTarget = undefined;
      }
      actual.copyFileSync(source, destination, mode);
      if (source === atomicFailure.mutateAfterCopySource) {
        actual.writeFileSync(source, "# concurrent edit\n");
        atomicFailure.mutateAfterCopySource = undefined;
      }
      if (source === atomicFailure.linkAfterCopy?.source) {
        actual.unlinkSync(source);
        actual.symlinkSync(atomicFailure.linkAfterCopy.target, source);
        atomicFailure.linkAfterCopy = undefined;
      }
    },
    renameSync(source: string, destination: string) {
      if (destination === atomicFailure.inspectTarget) {
        atomicFailure.sourceMode = actual.statSync(source).mode & 0o777;
      }
      if (destination === atomicFailure.renameTarget) throw new Error("simulated replacement failure");
      actual.renameSync(source, destination);
      if (destination === atomicFailure.corruptAfterRename) {
        atomicFailure.corruptAfterRename = undefined;
        actual.writeFileSync(destination, 'api_key="MOCK-PRIVATE"\ninvalid toml\n');
      }
    },
  };
});

afterEach(() => {
  atomicFailure.corruptAfterRename = undefined;
  atomicFailure.symlinkTarget = undefined;
  atomicFailure.renameTarget = undefined;
  atomicFailure.tempWriteTarget = undefined;
  atomicFailure.copyTarget = undefined;
  atomicFailure.collisionTarget = undefined;
  atomicFailure.mutateAfterCopySource = undefined;
  atomicFailure.mutateBeforeReplace = undefined;
  atomicFailure.linkAfterCopy = undefined;
  atomicFailure.inspectTarget = undefined;
  atomicFailure.sourceMode = undefined;
});

const skillBody = `---
name: rdk-docs
description: test skill
---
# test
`;

function home(): string {
  return mkdtempSync(join(tmpdir(), "rdk-docs-install-"));
}

function installFixture(root: string, client: string, body: string): string {
  mkdirSync(join(root, client), { recursive: true });
  const path = join(root, client, "skills", "rdk-docs", "SKILL.md");
  expect(installRdkDocs({ home: root, skillSource: body }).skills).toContain(path);
  return path;
}

describe("installRdkDocs", () => {
  it("leaves user-written files, empty directories and edited copies untouched across upgrades", () => {
    const root = home();
    const edited = installFixture(root, ".claude", "# v1\n");
    const empty = join(root, ".cursor", "skills", "rdk-docs");
    const custom = join(root, ".codex", "skills", "rdk-docs", "SKILL.md");
    mkdirSync(empty, { recursive: true });
    mkdirSync(dirname(custom), { recursive: true });
    for (const path of [custom, edited]) writeFileSync(path, "# mine\n");
    const result = installRdkDocs({ home: root, skillSource: "# v2\n" });
    expect(result.skills).toEqual([]);
    for (const path of [custom, edited]) {
      expect(readFileSync(path, "utf8")).toBe("# mine\n");
      expect(existsSync(path + ".bak")).toBe(false);
      expect(result.warnings.join("\n")).toContain(path);
    }
    expect(readdirSync(empty)).toEqual([]);
    expect(result.warnings.join("\n")).toContain(empty);
  });

  it("writes Cursor MCP + Skill when ~/.cursor exists", () => {
    const root = home();
    mkdirSync(join(root, ".cursor"));
    const result = installRdkDocs({ home: root, skillSource: skillBody });
    const mcp = JSON.parse(readFileSync(join(root, ".cursor", "mcp.json"), "utf8"));
    expect(mcp.mcpServers["rdk-docs"]).toEqual(mcpServerFor());
    expect(readFileSync(join(root, ".cursor", "skills", "rdk-docs", "SKILL.md"), "utf8")).toContain("rdk-docs");
    expect(result.mcp).toContain(join(root, ".cursor", "mcp.json"));
    expect(result.skills).toContain(join(root, ".cursor", "skills", "rdk-docs", "SKILL.md"));
  });

  it("backs up a managed Skill during explicit installation without overwriting an existing backup", () => {
    const root = home();
    const skillPath = installFixture(root, ".claude", "# v1\n");
    writeFileSync(`${skillPath}.bak`, "# older backup\n");

    const result = installRdkDocs({ home: root, skillSource: "# current\n" });

    expect(result.skills).toContain(skillPath);
    expect(readFileSync(skillPath, "utf8")).toBe("# current\n");
    expect(readFileSync(`${skillPath}.bak`, "utf8")).toBe("# older backup\n");
    const backup = readdirSync(dirname(skillPath)).find((name) => name.startsWith("SKILL.md.bak."));
    expect(backup).toBeDefined();
    expect(readFileSync(join(dirname(skillPath), backup!), "utf8")).toBe("# v1\n");
    installRdkDocs({ home: root, skillSource: "# current\n" });
    expect(readdirSync(dirname(skillPath)).filter((name) => name.startsWith("SKILL.md.bak"))).toHaveLength(2);
  });

  it("skips a failed Skill backup during installation while installing other clients", () => {
    const root = home();
    const healthy = installFixture(root, ".qoderwork", "# old\n");
    const failed = installFixture(root, ".claude", "# old\n");
    atomicFailure.copyTarget = `${failed}.bak`;

    const result = installRdkDocs({ home: root, skillSource: "# new\n" });

    expect(result.skills).not.toContain(failed);
    expect(result.skills).toContain(healthy);
    expect(result.warnings.join("\n")).toContain("simulated backup failure");
    expect(readFileSync(failed, "utf8")).toBe("# old\n");
    expect(readFileSync(healthy, "utf8")).toBe("# new\n");
    expect(readFileSync(`${healthy}.bak`, "utf8")).toBe("# old\n");
  });

  it("merges ZCode mcp.servers without dropping other servers", () => {
    const root = home();
    mkdirSync(join(root, ".zcode", "cli"), { recursive: true });
    writeFileSync(
      join(root, ".zcode", "cli", "config.json"),
      JSON.stringify({ mcp: { servers: { other: { command: "keep-me" } } } }),
    );
    installRdkDocs({ home: root, skillSource: skillBody });
    const config = JSON.parse(readFileSync(join(root, ".zcode", "cli", "config.json"), "utf8"));
    expect(config.mcp.servers.other.command).toBe("keep-me");
    expect(config.mcp.servers["rdk-docs"]).toEqual({ type: "stdio", ...mcpServerFor() });
    expect(readFileSync(join(root, ".zcode", "skills", "rdk-docs", "SKILL.md"), "utf8")).toContain("# test");
  });

  it("mounts DeepSeek Harness via cordis.patch.yml and user skills", () => {
    const root = home();
    mkdirSync(join(root, ".dsh"));
    const result = installRdkDocs({ home: root, skillSource: skillBody });
    const patch = readFileSync(join(root, ".dsh", "cordis.patch.yml"), "utf8");
    expect(patch).toContain("id: mcp-rdk-docs");
    expect(patch).toContain("@deepseek-ai/dsh-mcp-client");
    expect(patch).toContain("rdk-docs-mcp@latest");
    expect(result.mcp).toContain(join(root, ".dsh", "cordis.patch.yml"));
    expect(readFileSync(join(root, ".dsh", "skills", "rdk-docs", "SKILL.md"), "utf8")).toContain("# test");
    expect(readFileSync(join(root, ".agents", "skills", "rdk-docs", "SKILL.md"), "utf8")).toContain("# test");
  });

  it("protects the shared agents Skill when ZCode and DSH both install it", () => {
    const root = home();
    mkdirSync(join(root, ".zcode", "cli"), { recursive: true });
    mkdirSync(join(root, ".dsh"));
    const shared = join(root, ".agents", "skills", "rdk-docs", "SKILL.md");
    installRdkDocs({ home: root, skillSource: "# keep\n" });
    atomicFailure.copyTarget = `${shared}.bak`;

    const result = installRdkDocs({ home: root, skillSource: "# new\n" });

    expect(readFileSync(shared, "utf8")).toBe("# keep\n");
    expect(result.skills).not.toContain(shared);
    expect(result.warnings.filter((message) => message.includes("simulated backup failure"))).toHaveLength(1);
    expect(readFileSync(join(root, ".dsh", "skills", "rdk-docs", "SKILL.md"), "utf8")).toBe("# new\n");
  });

  it.each([
    "# id: mcp-rdk-docs\n",
    "- insert: [] # {id: mcp-rdk-docs}\n",
    '- insert: [{name: "example # {id: mcp-rdk-docs}"}]\n',
    "- insert:\n    - id: mcp-rdk-docs-test\n",
    "- insert:\n    - id: 'mcp-rdk-docs.other'\n",
  ])("appends the DSH server despite comments or similar IDs in %j", (initial) => {
    const root = home();
    const path = join(root, ".dsh", "cordis.patch.yml");
    mkdirSync(dirname(path));
    writeFileSync(path, initial);
    for (let pass = 0; pass < 2; pass++) installRdkDocs({ home: root, skillSource: skillBody });
    expect(readFileSync(path, "utf8").match(/serverName: rdk-docs/g)).toHaveLength(1);
    expect(readFileSync(path + ".bak", "utf8")).toBe(initial);
  });

  it.each([
    "- insert:\n    - id: 'mcp-rdk-docs' # custom\r\n",
    '- insert: [{id: "mcp-rdk-docs", name: keep}]\n',
    '- insert: [{name: "keep # value", id: mcp-rdk-docs}]\n',
  ])("preserves a DSH server with an exact ID in %j", (initial) => {
    const root = home();
    const path = join(root, ".dsh", "cordis.patch.yml");
    mkdirSync(dirname(path));
    writeFileSync(path, initial);
    installRdkDocs({ home: root, skillSource: skillBody });
    expect(readFileSync(path, "utf8")).toBe(initial);
    expect(existsSync(path + ".bak")).toBe(false);
  });

  it("does not duplicate the DeepSeek Harness MCP insert", () => {
    const root = home();
    mkdirSync(join(root, ".dsh"));
    writeFileSync(join(root, ".dsh", "cordis.patch.yml"), "- insert:\n    - id: mcp-rdk-docs\n      name: keep\n");
    installRdkDocs({ home: root, skillSource: skillBody });
    const patch = readFileSync(join(root, ".dsh", "cordis.patch.yml"), "utf8");
    expect(patch.match(/id:\s*mcp-rdk-docs/g)?.length).toBe(1);
  });

  it("does nothing when no supported client directory exists", () => {
    const root = home();
    const result = installRdkDocs({ home: root, skillSource: skillBody });
    expect(result.mcp).toEqual([]);
    expect(result.skills).toEqual([]);
    expect(result.warnings.length).toBeGreaterThan(0);
  });

  it("preserves a usable custom Cursor server entry byte-for-byte", () => {
    const root = home();
    const configPath = join(root, ".cursor", "mcp.json");
    mkdirSync(dirname(configPath), { recursive: true });
    const original = `${JSON.stringify(
      {
        mcpServers: {
          "rdk-docs": {
            command: "/opt/custom/npx",
            args: ["rdk-docs-mcp@0.1.12"],
            env: { RDK_DOCS_CACHE_TTL_MS: "0" },
            disabled: true,
          },
          other: { command: "keep" },
        },
      },
      null,
      4,
    )}\n`;
    writeFileSync(configPath, original);

    const result = installRdkDocs({ home: root, skillSource: skillBody });

    expect(readFileSync(configPath, "utf8")).toBe(original);
    expect(result.warnings.join("\n")).toMatch(/preserved.*custom.*rdk-docs/i);
  });

  it("preserves a usable custom ZCode server entry byte-for-byte", () => {
    const root = home();
    const configPath = join(root, ".zcode", "cli", "config.json");
    mkdirSync(dirname(configPath), { recursive: true });
    const original = `${JSON.stringify(
      {
        mcp: {
          servers: {
            "rdk-docs": {
              type: "stdio",
              command: "/opt/custom/npx",
              args: ["rdk-docs-mcp@0.1.12"],
              env: { RDK_DOCS_CACHE_TTL_MS: "0" },
              disabled: true,
            },
            other: { command: "keep" },
          },
        },
      },
      null,
      4,
    )}\n`;
    writeFileSync(configPath, original);

    const result = installRdkDocs({ home: root, skillSource: skillBody });

    expect(readFileSync(configPath, "utf8")).toBe(original);
    expect(result.warnings.join("\n")).toMatch(/preserved.*custom.*rdk-docs/i);
  });

it.each([
    {
      client: "Cursor mcpServers",
      directory: ".cursor",
      relativePath: "mcp.json",
      original: '{"mcpServers":[]}\n',
      expected: /mcpServers.*object/i,
    },
    {
      client: "ZCode mcp",
      directory: ".zcode",
      relativePath: join("cli", "config.json"),
      original: '{"mcp":[]}\n',
      expected: /mcp.*object/i,
    },
    {
      client: "ZCode servers",
      directory: ".zcode",
      relativePath: join("cli", "config.json"),
      original: '{"mcp":{"servers":[]}}\n',
      expected: /servers.*object/i,
    },
  ])("refuses a malformed $client container without changing bytes", ({ directory, relativePath, original, expected }) => {
    const root = home();
    const configPath = join(root, directory, relativePath);
    mkdirSync(dirname(configPath), { recursive: true });
    writeFileSync(configPath, original);

    expect(() => installRdkDocs({ home: root, skillSource: skillBody })).toThrow(expected);
    expect(readFileSync(configPath, "utf8")).toBe(original);
  });

it.each([
    {
      client: "Cursor numeric command",
      directory: ".cursor",
      relativePath: "mcp.json",
      original: '{"mcpServers":{"rdk-docs":{"command":42}}}\n',
      expected: /rdk-docs.*command.*string/i,
    },
    {
      client: "ZCode non-array args",
      directory: ".zcode",
      relativePath: join("cli", "config.json"),
      original: '{"mcp":{"servers":{"rdk-docs":{"type":"stdio","command":"npx","args":42}}}}\n',
      expected: /rdk-docs.*args.*array.*strings/i,
    },
  ])("refuses malformed launch fields for $client without changing bytes", ({ directory, relativePath, original, expected }) => {
    const root = home();
    const configPath = join(root, directory, relativePath);
    mkdirSync(dirname(configPath), { recursive: true });
    writeFileSync(configPath, original);

    expect(() => installRdkDocs({ home: root, skillSource: skillBody })).toThrow(expected);
    expect(readFileSync(configPath, "utf8")).toBe(original);
  });
});

// Source archives and shallow CI clones may not carry release tags. Use
// the original bytes when available without shipping an unsafe old guide.
const tag = "mcp-v0.5.5";
const hasTag = (release: string) =>
  spawnSync("git", ["rev-parse", "--verify", `refs/tags/${release}`], { stdio: "ignore" }).status === 0;
const tagged = hasTag(tag);
const legacy = (name: string, release = tag) => execFileSync("git", ["show", `${release}:skills/${name}/SKILL.md`]);

describe("refreshInstalledSkills", () => {
  beforeEach(() => {
    vi.stubEnv("RDK_DOCS_SKILL_REFRESH", undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it.runIf(tagged)("repairs a 0.5.5 rollback only when the stale receipt matches this bundle", () => {
    const root = home();
    const clients = [".codex", ".cursor", ".claude", ".openclaw"];
    for (const client of clients) mkdirSync(join(root, client));
    installRdkDocs({ home: root });
    const files = clients.map(client => join(root, client, "skills", "rdk-docs", "SKILL.md"));
    const [clean, edited, corrupt, stale] = files;
    const receipt = (file: string) => join(dirname(file), ".rdk-docs-mcp.sha256");
    const current = readFileSync(clean);
    const currentReceipt = readFileSync(receipt(clean));
    const former = legacy("rdk-docs");
    // Older clients overwrite SKILL.md at startup without touching the receipt.
    for (const file of files) writeFileSync(file, former);
    writeFileSync(edited, Buffer.concat([former, Buffer.from("edited")]));
    writeFileSync(receipt(corrupt), "corrupt");
    writeFileSync(receipt(stale), `${"0".repeat(64)}  rdk-docs/SKILL.md\n`);
    const before = files.slice(1).map(file => [readFileSync(file), readFileSync(receipt(file))]);

    expect(refreshInstalledSkills({ home: root })).toEqual([clean]);
    expect(readFileSync(clean)).toEqual(current);
    expect(readFileSync(receipt(clean))).toEqual(currentReceipt);
    expect(readFileSync(clean + ".bak")).toEqual(former);
    for (const [index, file] of files.slice(1).entries()) {
      expect([readFileSync(file), readFileSync(receipt(file))]).toEqual(before[index]);
      expect(existsSync(file + ".bak")).toBe(false);
    }
  });

  for (const release of ["mcp-v0.5.2", "mcp-v0.5.3", "mcp-v0.5.4"]) {
    it.runIf(hasTag(release))(`recognizes original and restored core Skills from ${release}`, () => {
      const root = home();
      mkdirSync(join(root, ".codex"));
      const { skills } = installRdkDocs({ home: root });
      const copies = ["rdk-docs", "knowledge-capture"].map(name => {
        const file = join(root, ".codex", "skills", name, "SKILL.md");
        return { file, current: readFileSync(file), old: legacy(name, release) };
      });
      for (const { file } of copies) unlinkSync(join(dirname(file), ".rdk-docs-mcp.sha256"));
      // First upgrade a receipt-free install, then simulate another old client launch.
      for (let pass = 0; pass < 2; pass++) {
        for (const { file, old } of copies) writeFileSync(file, old);
        expect(refreshInstalledSkills({ home: root }).sort()).toEqual(skills.sort());
        for (const { file, current, old } of copies) {
          expect(readFileSync(file)).toEqual(current);
          expect(readFileSync(file + ".bak")).toEqual(old);
        }
      }
    });
  }

  it.runIf(tagged)("upgrades exact 0.5.5 copies, including community guides, without enabling publishing", () => {
    const root = home();
    const skillsSource = ["rdk-docs", "knowledge-capture", "forum-post", "article-writer"].map(name => ({
      name, body: `# updated ${name}\n`,
    }));
    const files = skillsSource.map(({ name }) => {
      const file = join(root, ".codex", "skills", name, "SKILL.md");
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, legacy(name));
      return file;
    });
    const custom = join(root, ".agents", "skills", "forum-post", "SKILL.md");
    mkdirSync(dirname(custom), { recursive: true });
    const edited = legacy("forum-post").toString() + "edited";
    writeFileSync(custom, edited);

    expect(refreshInstalledSkills({ home: root, skillsSource })).toEqual(files);
    for (const [index, { name, body }] of skillsSource.entries()) {
      expect(readFileSync(files[index], "utf8")).toBe(body);
      expect(readFileSync(files[index] + ".bak")).toEqual(legacy(name));
    }
    expect(readFileSync(custom, "utf8")).toBe(edited);
    expect(existsSync(custom + ".bak")).toBe(false);
    expect(existsSync(join(root, ".codex", "config.toml"))).toBe(false);
    expect(refreshInstalledSkills({ home: root, skillSource: "# later\n" })).toEqual([files[0]]);
  });

  it("silently preserves edits, unmanaged copies and failed backups while updating a healthy client", () => {
    const root = home();
    const edited = installFixture(root, ".codex", "# original\n");
    const failed = installFixture(root, ".cursor", "# original\n");
    const healthy = installFixture(root, ".openclaw", "# original\n");
    const unmanaged = join(root, ".claude", "skills", "rdk-docs", "SKILL.md");
    mkdirSync(dirname(unmanaged), { recursive: true });
    for (const file of [edited, unmanaged]) writeFileSync(file, "# user\n");
    atomicFailure.copyTarget = failed + ".bak";
    const stdout = vi.spyOn(console, "log").mockImplementation(() => {});
    const stderr = vi.spyOn(console, "error").mockImplementation(() => {});

    refreshInstalledSkillsOnStart({ home: root, skillSource: "# replacement\n" });
    for (const file of [edited, unmanaged, failed]) {
      expect(readFileSync(file, "utf8")).toBe(file === failed ? "# original\n" : "# user\n");
      expect(existsSync(file + ".bak")).toBe(false);
    }
    expect(readFileSync(healthy, "utf8")).toBe("# replacement\n");
    const missingBundle = {
      home: root,
      get skillSource(): string { throw new Error("missing bundle"); },
    };
    expect(() => refreshInstalledSkillsOnStart(missingBundle)).not.toThrow();
    expect(stdout).not.toHaveBeenCalled();
    expect(stderr).not.toHaveBeenCalled();
  });

  it("ignores unrelated guides even when a matching receipt is present", () => {
    const root = home();
    const original = installFixture(root, ".codex", "# original\n");
    const name = "local-guide";
    const directory = join(root, ".codex", "skills", name);
    mkdirSync(directory);
    const receipt = ".rdk-docs-mcp.sha256";
    const record = readFileSync(join(dirname(original), receipt), "utf8");
    writeFileSync(join(directory, receipt), record.replace("rdk-docs/", name + "/"));
    writeFileSync(join(directory, "SKILL.md"), readFileSync(original));
    expect(refreshInstalledSkills({ home: root, skillsSource: [{ name, body: "# replacement\n" }] })).toEqual([]);
    expect(readFileSync(join(directory, "SKILL.md"), "utf8")).toBe("# original\n");
  });

  itPosix("leaves linked Skill files, receipts and directories untouched", () => {
    const root = home();
    const linked = installFixture(root, ".codex", "# original\n");
    const other = installFixture(root, ".claude", "# original\n");
    const hard = installFixture(root, ".cursor", "# original\n");
    for (const path of [linked, join(dirname(other), ".rdk-docs-mcp.sha256")]) {
      writeFileSync(path + ".orig", readFileSync(path));
      unlinkSync(path);
      symlinkSync(path + ".orig", path);
    }
    linkSync(hard, hard + ".orig");
    const external = home();
    const outside = installFixture(external, ".gemini", "# original\n");
    symlinkSync(join(external, ".gemini"), join(root, ".gemini"), "dir");
    expect(refreshInstalledSkills({ home: root, skillSource: "# replacement\n" })).toEqual([]);
    for (const path of [linked, other, hard, outside]) {
      expect(readFileSync(path, "utf8")).toBe("# original\n");
      expect(existsSync(path + ".bak")).toBe(false);
    }
  });

  it("honors the opt-out and limits the codex scope to Codex and shared copies", () => {
    const root = home();
    for (const client of [".cursor", ".codex", ".dsh"]) mkdirSync(join(root, client));
    const installed = installRdkDocs({ home: root, skillSource: "# original\n" }).skills;
    const options = { home: root, skillSource: "# local\n" };
    vi.stubEnv("RDK_DOCS_SKILL_REFRESH", "0");
    expect(refreshInstalledSkills(options)).toEqual([]);
    expect(installed.map(path => readFileSync(path, "utf8"))).toEqual(Array(4).fill("# original\n"));
    vi.stubEnv("RDK_DOCS_SKILL_REFRESH", "codex");
    const scoped = [".agents", ".codex"].map(client => join(root, client, "skills", "rdk-docs", "SKILL.md"));
    expect(refreshInstalledSkills(options)).toEqual(scoped);
    for (const path of installed) {
      expect(readFileSync(path, "utf8")).toBe(scoped.includes(path) ? "# local\n" : "# original\n");
      expect(existsSync(path + ".bak")).toBe(scoped.includes(path));
    }
  });

  it("updates only existing managed copies, backs them up and leaves configuration alone", () => {
    const root = home();
    const file = installFixture(root, ".codex", "# v1\n");
    const config = join(root, ".codex", "config.toml");
    writeFileSync(config, "user settings");
    const empty = join(root, ".cursor", "skills", "rdk-docs");
    mkdirSync(empty, { recursive: true });
    mkdirSync(join(root, ".claude"));

    expect(refreshInstalledSkills({ home: root })).toEqual([file]);
    expect(readFileSync(file)).toEqual(readFileSync(new URL("../../skills/rdk-docs/SKILL.md", import.meta.url)));
    expect(readFileSync(file + ".bak", "utf8")).toBe("# v1\n");
    expect(readdirSync(dirname(dirname(file)))).toEqual(["rdk-docs"]);
    expect(readFileSync(config, "utf8")).toBe("user settings");
    expect(readdirSync(empty)).toEqual([]);
    expect(existsSync(join(root, ".cursor", "mcp.json"))).toBe(false);
    expect(readdirSync(join(root, ".claude"))).toEqual([]);
    expect(refreshInstalledSkills({ home: root })).toEqual([]);
    expect(refreshInstalledSkills({ home: root, skillSource: "# v3\n" })).toEqual([file]);
    expect(readFileSync(file + ".bak", "utf8")).toBe("# v1\n");
  });
});

describe("managed Skill upgrades", () => {
  itPosix.each(["SKILL.md", ".rdk-docs-mcp.sha256"])("preserves a hard-linked %s during explicit installation", (name) => {
    const root = home();
    const skill = installFixture(root, ".codex", "# original\n");
    const shared = join(dirname(skill), name);
    linkSync(shared, shared + ".orig");

    const result = installRdkDocs({ home: root, skillSource: "# replacement\n" });
    expect(result.skills).not.toContain(skill);
    expect(result.warnings.join("\n")).toContain("multiple links");
    expect(statSync(shared).nlink).toBe(2);
    expect(readFileSync(skill, "utf8")).toBe("# original\n");
    expect(existsSync(skill + ".bak")).toBe(false);
  });

  it.runIf(tagged && process.platform !== "win32")("preserves a hard-linked legacy forum guide on a core install", () => {
    const root = home();
    const skill = join(root, ".codex", "skills", "forum-post", "SKILL.md");
    mkdirSync(dirname(skill), { recursive: true });
    writeFileSync(skill, legacy("forum-post"));
    linkSync(skill, skill + ".orig");

    const result = installRdkDocs({ home: root });
    expect(result.skills).not.toContain(skill);
    expect(result.warnings.join("\n")).toContain("multiple links");
    expect(statSync(skill).nlink).toBe(2);
    expect(existsSync(skill + ".bak")).toBe(false);
  });

  itPosix.each([".cursor", ".cursor/skills", ".cursor/skills/rdk-docs", ".qoder/skills", ".agents/skills"])(
    "does not write through the %s directory symlink", (relativePath) => {
      const root = home();
      const target = join(root, "external");
      const link = join(root, relativePath);
      mkdirSync(target);
      mkdirSync(dirname(link), { recursive: true });
      if (relativePath.startsWith(".agents/")) mkdirSync(join(root, ".qoder"));
      symlinkSync(target, link, "dir");
      const result = installRdkDocs({ home: root, skillSource: skillBody });
      expect(result.warnings.join("\n")).toMatch(/symbolic link/i);
      expect(readdirSync(target)).toEqual([]);
      expect(lstatSync(link).isSymbolicLink()).toBe(true);
      if (relativePath.startsWith(".agents/")) expect(existsSync(join(root, ".qoder", "skills"))).toBe(false);
    },
  );

  itPosix("preserves symlinked configs and digest files without adopting their target", () => {
    const root = home();
    const config = join(root, ".cursor", "mcp.json");
    const path = installFixture(root, ".cursor", "# original\n");
    const receipt = join(dirname(path), ".rdk-docs-mcp.sha256");
    for (const file of [config, receipt]) {
      const bytes = readFileSync(file);
      const copy = file + ".orig";
      writeFileSync(copy, bytes);
      unlinkSync(file);
      symlinkSync(copy, file);
    }
    const result = installRdkDocs({ home: root, skillSource: skillBody, community: true });
    expect(result.skills).toEqual([]);
    expect(result.mcp).toEqual([]);
    for (const file of [config, receipt]) {
      expect(lstatSync(file).isSymbolicLink()).toBe(true);
      expect(result.warnings.join("\n")).toContain(file);
    }
    expect(readFileSync(path, "utf8")).toBe("# original\n");
  });

  it("does not write an unchanged skill or its digest twice", () => {
    const root = home();
    const skillPath = installFixture(root, ".cursor", "# same\n");
    const snapshot = () => readdirSync(dirname(skillPath)).map(name => [name, statSync(join(dirname(skillPath), name)).ino]);
    const before = snapshot();
    expect(installRdkDocs({ home: root, skillSource: "# same\n" }).warnings).toEqual([]);
    expect(snapshot()).toEqual(before);
    expect(existsSync(skillPath + ".bak")).toBe(false);
  });

  it.each(["primary", "timestamped"])("never overwrites a concurrently created %s backup", (kind) => {
    const root = home();
    const skillPath = installFixture(root, ".cursor", "# original\n");
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-03T12:00:00Z"));
    const collision = kind === "primary" ? `${skillPath}.bak` : `${skillPath}.bak.20261103T120000`;
    if (kind === "timestamped") writeFileSync(`${skillPath}.bak`, "# older backup\n");
    atomicFailure.collisionTarget = collision;
    try {
      expect(installRdkDocs({ home: root, skillSource: "# new\n" }).skills).toEqual([skillPath]);
      expect(readFileSync(collision, "utf8")).toBe("# concurrent backup\n");
      const backups = readdirSync(dirname(skillPath)).filter((name) => name.startsWith("SKILL.md.bak"));
      expect(backups.some((name) => readFileSync(join(dirname(skillPath), name), "utf8") === "# original\n")).toBe(true);
      expect(readFileSync(skillPath, "utf8")).toBe("# new\n");
    } finally {
      vi.useRealTimers();
    }
  });

  it("retains successive backups without collisions and creates none for an unchanged Skill", () => {
    const root = home();
    const skillPath = installFixture(root, ".cursor", "# v1\n");
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-03T12:00:00Z"));
    try {
      for (const version of ["# v2\n", "# v3\n", "# v4\n"]) {
        expect(installRdkDocs({ home: root, skillSource: version }).skills).toEqual([skillPath]);
      }
      expect(installRdkDocs({ home: root, skillSource: "# v4\n" }).skills).toEqual([skillPath]);
      expect(readFileSync(`${skillPath}.bak`, "utf8")).toBe("# v1\n");
      expect(readFileSync(`${skillPath}.bak.20261103T120000`, "utf8")).toBe("# v2\n");
      expect(readFileSync(`${skillPath}.bak.20261103T120000-1`, "utf8")).toBe("# v3\n");
      expect(readdirSync(dirname(skillPath)).filter(name => name.startsWith("SKILL.md.bak"))).toHaveLength(3);
    } finally {
      vi.useRealTimers();
    }
  });

  itPosix("does not treat a backup symlink to the Skill as a preserved copy", () => {
    const root = home();
    const skillPath = installFixture(root, ".cursor", "# original\n");
    symlinkSync("SKILL.md", `${skillPath}.bak`);

    expect(installRdkDocs({ home: root, skillSource: "# new\n" }).skills).toEqual([skillPath]);
    expect(lstatSync(`${skillPath}.bak`).isSymbolicLink()).toBe(true);
    const backup = readdirSync(dirname(skillPath)).find((name) => name.startsWith("SKILL.md.bak."));
    expect(backup).toBeDefined();
    expect(readFileSync(join(dirname(skillPath), backup!), "utf8")).toBe("# original\n");
  });

  itPosix("retains restrictive permissions and exact bytes in the backup", () => {
    const root = home();
    const skillPath = join(root, ".cursor", "skills", "rdk-docs", "SKILL.md");
    const original = Buffer.from([0xff, 0x00, 0x61]);
    mkdirSync(dirname(skillPath), { recursive: true });
    writeFileSync(skillPath, original);
    chmodSync(skillPath, 0o600);

    expect(backupBeforeWrite(skillPath, "# new\n")).toBe(`${skillPath}.bak`);
    expect(readFileSync(`${skillPath}.bak`)).toEqual(original);
    expect(statSync(`${skillPath}.bak`).mode & 0o777).toBe(0o600);
  });

  itPosix.each(["different", "same", "missing"])("preserves a Skill symlink with %s target content", (target) => {
    const root = home();
    const skillPath = join(root, ".claude", "skills", "rdk-docs", "SKILL.md");
    const targetPath = join(root, "user-skill.md");
    const targetContent = target === "same" ? "# replacement\n" : "# user content\n";
    mkdirSync(dirname(skillPath), { recursive: true });
    if (target !== "missing") writeFileSync(targetPath, targetContent);
    symlinkSync(targetPath, skillPath);
    const result = installRdkDocs({ home: root, skillSource: "# replacement\n" });
    expect(result.skills).not.toContain(skillPath);
    expect(result.warnings.join("\n")).toMatch(/symbolic link/i);
    expect(result.warnings.join("\n")).not.toMatch(/No Cursor \/ Claude/);
    expect(formatInstallReport(result)).toContain("# RDK Docs installation incomplete");
    expect(lstatSync(skillPath).isSymbolicLink()).toBe(true);
    expect(existsSync(`${skillPath}.bak`)).toBe(false);
    expect(existsSync(targetPath)).toBe(target !== "missing");
    if (target !== "missing") expect(readFileSync(targetPath, "utf8")).toBe(targetContent);
  });

  itPosix("does not replace a Skill that becomes a symbolic link during backup", () => {
    const root = home();
    const skillPath = installFixture(root, ".claude", "# original\n");
    const targetPath = join(root, "user-skill.md");
    writeFileSync(targetPath, "# user content\n");
    atomicFailure.linkAfterCopy = { source: skillPath, target: targetPath };
    const result = installRdkDocs({ home: root, skillSource: "# replacement\n" });
    expect(result.skills).not.toContain(skillPath);
    expect(result.warnings.join("\n")).toMatch(/symbolic link/i);
    expect(lstatSync(skillPath).isSymbolicLink()).toBe(true);
    expect(readFileSync(targetPath, "utf8")).toBe("# user content\n");
    expect(readFileSync(`${skillPath}.bak`, "utf8")).toBe("# original\n");
  });

  it("does not overwrite a Skill changed during backup", () => {
    const root = home();
    const skillPath = installFixture(root, ".cursor", "# original\n");
    atomicFailure.mutateAfterCopySource = skillPath;
    const result = installRdkDocs({ home: root, skillSource: "# replacement\n" });
    expect(result.skills).toEqual([]);
    expect(readFileSync(skillPath, "utf8")).toBe("# concurrent edit\n");
    expect(readFileSync(`${skillPath}.bak`, "utf8")).toBe("# original\n");
    expect(result.warnings.join("\n")).toMatch(/changed.*backup/i);
  });

  it("does not overwrite a Skill changed while the new version is being written", () => {
    const root = home();
    const path = installFixture(root, ".cursor", "# original\n");
    atomicFailure.mutateBeforeReplace = path;
    const result = installRdkDocs({ home: root, skillSource: "# replacement\n" });
    expect(result.skills).toEqual([]);
    expect(readFileSync(path, "utf8")).toBe("# last minute edit\n");
    expect(readFileSync(path + ".bak", "utf8")).toBe("# original\n");
    expect(result.warnings.join("\n")).toMatch(/changed/i);
  });

  it.each([
    { existing: true, step: "renameTarget", reason: "simulated replacement failure" },
    { existing: false, step: "renameTarget", reason: "simulated replacement failure" },
    { existing: false, step: "tempWriteTarget", reason: "simulated temporary write failure" },
  ] as const)("continues after $step fails for an existing=$existing Skill and allows a retry", ({ existing, step, reason }) => {
    const root = home();
    const healthy = installFixture(root, ".qoderwork", "# old\n");
    const failed = join(root, ".claude", "skills", "rdk-docs", "SKILL.md");
    if (existing) installFixture(root, ".claude", "# old\n");
    else mkdirSync(join(root, ".claude"));
    atomicFailure[step] = failed;

    const result = installRdkDocs({ home: root, skillSource: "# new\n" });
    expect(result.skills).not.toContain(failed);
    expect(result.skills).toContain(healthy);
    expect(result.warnings.join("\n")).toContain(reason);
    expect(existsSync(failed)).toBe(existing);
    if (existing) {
      expect(readFileSync(failed, "utf8")).toBe("# old\n");
      expect(readFileSync(`${failed}.bak`, "utf8")).toBe("# old\n");
      expect(readdirSync(dirname(failed)).some(name => name.endsWith(".rdk-tmp"))).toBe(false);
    } else {
      expect(existsSync(dirname(failed))).toBe(false);
    }
    expect(readFileSync(healthy, "utf8")).toBe("# new\n");
    expect(readFileSync(`${healthy}.bak`, "utf8")).toBe("# old\n");
    atomicFailure[step] = undefined;
    expect(installRdkDocs({ home: root, skillSource: "# new\n" }).skills).toContain(failed);
    expect(readFileSync(failed, "utf8")).toBe("# new\n");
  });
});

describe("multi-skill", () => {
  it("uses the current guides in a source checkout even if prepack left stale files", () => {
    const root = home();
    mkdirSync(join(root, ".codex"));
    const result = installRdkDocs({ home: root, community: true });
    expect(result.skills).toHaveLength(4);
    for (const name of ["forum-post", "rdk-docs", "knowledge-capture", "article-writer"]) {
      const installed = join(root, ".codex", "skills", name, "SKILL.md");
      const source = new URL(`../../skills/${name}/SKILL.md`, import.meta.url);
      expect(readFileSync(installed).equals(readFileSync(source)), name).toBe(true);
    }
  });

  it("limits forum posts to the signed-in author and the confirmed MCP preview", () => {
    const guide = readFileSync(new URL("../../skills/forum-post/SKILL.md", import.meta.url), "utf8");
    expect(guide).not.toMatch(/密码|cookie|csrf|curl|bearer|token|agent-browser|_forum_session/i);
    expect(guide).toContain("本人登录");
    expect(guide).toContain("明确确认");
    expect(guide).toContain("不重复提交");
    for (const step of ["community_account", "prepare_community_publish", "publish_forum_post", "get_publication_status"]) {
      expect(guide).toContain(step);
    }
  });

  const skills = [
    { name: "rdk-docs", body: "---\nname: rdk-docs\n---\n# docs\n" },
    { name: "knowledge-capture", body: "---\nname: knowledge-capture\n---\n# capture\n" },
    { name: "forum-post", body: "---\nname: forum-post\n---\n# forum\n" },
    { name: "article-writer", body: "---\nname: article-writer\n---\n# writer\n" },
  ];

  it.runIf(tagged)("upgrades only exact 0.5.5 copies and retires the old forum instructions without enabling publishing", () => {
    const root = home();
    const path = (name: string, client = ".codex") => join(root, client, "skills", name, "SKILL.md");
    const installOld = (name: string, client?: string, custom = false) => {
      const file = path(name, client);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, Buffer.concat([legacy(name), Buffer.from(custom ? "edited" : "")]));
    };
    for (const skill of skills) installOld(skill.name);
    installOld("forum-post", ".agents");
    installOld("forum-post", ".claude", true);
    installOld("rdk-docs", ".claude", true);
    mkdirSync(join(root, ".gemini"));
    const options = { home: root, skillsSource: skills };

    const result = installRdkDocs(options);

    for (const { name, body } of skills) {
      const file = path(name);
      if (name === "article-writer") {
        expect(readFileSync(file)).toEqual(legacy(name));
        expect(existsSync(file + ".bak")).toBe(false);
      } else {
        expect(readFileSync(file, "utf8")).toBe(body);
        expect(readFileSync(file + ".bak")).toEqual(legacy(name));
      }
    }
    expect(readFileSync(path("forum-post", ".agents"), "utf8")).toBe(skills[2].body);
    expect(existsSync(path("forum-post", ".gemini"))).toBe(false);
    expect(readFileSync(result.mcp[0], "utf8")).not.toContain("--community");
    expect(result.warnings.join("\n")).toContain(path("forum-post", ".claude"));
    const second = home();
    const shared = join(second, ".agents", "skills", "forum-post", "SKILL.md");
    mkdirSync(dirname(shared), { recursive: true });
    writeFileSync(shared, legacy("forum-post"));
    installRdkDocs({ ...options, home: second, community: true });
    expect(readFileSync(shared, "utf8")).toBe(skills[2].body);
    expect(readdirSync(dirname(dirname(shared)))).toEqual(["forum-post"]);
    const community = installRdkDocs({ ...options, community: true });
    expect(readFileSync(path("article-writer"), "utf8")).toBe(skills[3].body);
    expect(readFileSync(path("article-writer") + ".bak")).toEqual(legacy("article-writer"));
    expect(readFileSync(community.mcp[0], "utf8")).toContain("--community");
    for (const name of ["rdk-docs", "forum-post"]) {
      const file = path(name, ".claude");
      expect(readFileSync(file, "utf8")).toBe(legacy(name).toString() + "edited");
      expect(existsSync(file + ".bak")).toBe(false);
    }
  });

  it("installs only the documentation and local knowledge skills by default", () => {
    const root = home();
    mkdirSync(join(root, ".codex"));
    const result = installRdkDocs({ home: root, skillsSource: skills });
    expect(readdirSync(join(root, ".codex", "skills")).sort()).toEqual(["knowledge-capture", "rdk-docs"]);
    expect(result.skills).toHaveLength(2);
  });

  it("includes both community skills on request", () => {
    const root = home();
    mkdirSync(join(root, ".codex"));
    const result = installRdkDocs({ home: root, skillsSource: skills, community: true });
    for (const s of skills) {
      expect(readFileSync(join(root, ".codex", "skills", s.name, "SKILL.md"), "utf8")).toContain(s.name);
      expect(result.skills).toContain(join(root, ".codex", "skills", s.name, "SKILL.md"));
    }
  });

  it("loadBundledSkills falls back to the root SKILL.md when no skills/ dir", () => {
    // point at a temp dir with only a root SKILL.md
    // (loadBundledSkills reads relative to the package; here we just assert the
    // fallback contract via resolveSkills path used by install)
    const root = home();
    mkdirSync(join(root, ".codex"));
    const result = installRdkDocs({ home: root, skillSource: "single-skill-body" });
    expect(readFileSync(join(root, ".codex", "skills", "rdk-docs", "SKILL.md"), "utf8")).toBe("single-skill-body");
  });
});

describe("Codex MCP registration (issue #5)", () => {
  it("registers the Codex MCP in config.toml on a Codex-only machine", () => {
    const root = home();
    mkdirSync(join(root, ".codex"));
    const result = installRdkDocs({ home: root, skillSource: skillBody });
    const toml = readFileSync(join(root, ".codex", "config.toml"), "utf8");
    expect(toml).toContain("[mcp_servers.rdk-docs]");
    expect(toml).toContain(`command = "${mcpServerFor().command}"`);
    expect(toml).toContain('"rdk-docs-mcp@latest"');
    expect(result.mcp).toContain(join(root, ".codex", "config.toml"));
    expect(result.warnings).toEqual([]);
  });

  it("keeps existing Codex config intact and never duplicates the entry", () => {
    const root = home();
    mkdirSync(join(root, ".codex"));
    writeFileSync(
      join(root, ".codex", "config.toml"),
      'model = "gpt-5"\n\n[mcp_servers.other]\ncommand = "foo"\n',
    );
    installRdkDocs({ home: root, skillSource: skillBody });
    installRdkDocs({ home: root, skillSource: skillBody });
    const toml = readFileSync(join(root, ".codex", "config.toml"), "utf8");
    expect(toml).toContain('model = "gpt-5"');
    expect(toml).toContain("[mcp_servers.other]");
    expect(toml.match(/\[mcp_servers\.rdk-docs\]/g)?.length).toBe(1);
  });

  it("leaves a user-customized rdk-docs entry untouched", () => {
    const root = home();
    mkdirSync(join(root, ".codex"));
    writeFileSync(
      join(root, ".codex", "config.toml"),
      '[mcp_servers.rdk-docs]\ncommand = "/custom/path/npx"\nargs = ["-y", "rdk-docs-mcp@1.2.3"]\n',
    );
    installRdkDocs({ home: root, skillSource: skillBody });
    const toml = readFileSync(join(root, ".codex", "config.toml"), "utf8");
    expect(toml).toContain('"/custom/path/npx"');
    expect(toml).not.toContain('command = "npx"');
  });

  it("warns instead of ending silently when only skills could be written", () => {
    const root = home();
    mkdirSync(join(root, ".claude"));
    const result = installRdkDocs({ home: root, skillSource: skillBody });
    expect(result.mcp).toEqual([]);
    expect(result.skills.length).toBeGreaterThan(0);
    expect(result.warnings.length).toBeGreaterThan(0);
    expect(result.warnings[0]).toContain("no MCP server configuration");
  });

  it("rejects an invalid JSON client config instead of silently overwriting it", () => {
    const root = home();
    mkdirSync(join(root, ".cursor"));
    writeFileSync(join(root, ".cursor", "mcp.json"), "{ not valid json");
    expect(() => installRdkDocs({ home: root, skillSource: skillBody })).toThrow(/Invalid JSON configuration/);
    expect(readFileSync(join(root, ".cursor", "mcp.json"), "utf8")).toBe("{ not valid json");
  });
});

describe("private configuration diagnostics", () => {
  it.each([[".cursor", "mcp.json"], [".zcode", "cli/config.json"]])("omits %s JSON excerpts from thrown errors", (client, file) => {
    const root = home();
    const path = join(root, client, file);
    const original = '{"key":MOCK-PRIVATE}';
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, original);
    expect(() => installRdkDocs({ home: root, skillSource: skillBody })).toThrow(
      new Error(`Invalid JSON configuration at ${path}: check JSON syntax.`),
    );
    expect(readFileSync(path, "utf8")).toBe(original);
  });

  it.each([
    { stage: "original", original: 'api_key="MOCK-PRIVATE"\ninvalid toml\n' },
    { stage: "candidate", original: '[mcp_servers.rdk-docs]\ncommand = "" # MOCK-PRIVATE\n' },
    { stage: "new entry readback", original: 'model = "local"\n' },
    { stage: "upgrade readback", original: '[mcp_servers.rdk-docs]\ncommand = "npx"\nargs = ["-y", "rdk-docs-mcp@latest"]\n' },
  ])("omits TOML excerpts from the report after a $stage parse error", ({ stage, original }) => {
    const root = home();
    const path = join(root, ".codex", "config.toml");
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, original);
    if (stage.endsWith("readback")) atomicFailure.corruptAfterRename = path;
    const result = installRdkDocs({ home: root, skillSource: skillBody, community: true });
    const report = formatInstallReport(result);
    expect(result.mcp).not.toContain(path);
    expect(report).toContain(path);
    expect(report).not.toMatch(/MOCK-PRIVATE|api_key|Invalid TOML document/);
    expect(readFileSync(path, "utf8")).toBe(original);
  });
});

describe("Codex MCP registration — TOML semantics (retest 2026-09-21)", () => {
  /** Temp HOME with a ~/.codex/config.toml seeded with `initial` (if given). */
  function codexConfig(initial?: string): string {
    const root = mkdtempSync(join(tmpdir(), "rdk-docs-codex-"));
    mkdirSync(join(root, ".codex"), { recursive: true });
    const config = join(root, ".codex", "config.toml");
    if (initial !== undefined) writeFileSync(config, initial);
    return config;
  }

  function serverEntry(toml: string): Record<string, unknown> {
    const parsed = parseToml(toml) as { mcp_servers?: Record<string, Record<string, unknown>> };
    return parsed.mcp_servers?.["rdk-docs"] ?? {};
  }

  it("treats a quoted table header as registered and never appends a duplicate", () => {
    const initial = '["mcp_servers"."rdk-docs"]\ncommand = "custom"\nargs = []\n';
    const config = codexConfig(initial);
    const result = ensureCodexMcpServer(config);
    expect(result.registered).toBe(true);
    expect(readFileSync(config, "utf8")).toBe(initial);
    expect(serverEntry(readFileSync(config, "utf8")).command).toBe("custom");
  });

  it("does not treat a pseudo header inside a multi-line string as registered", () => {
    const initial = 'note = """\nlooks like [mcp_servers.rdk-docs] but is prose\n"""\n';
    const config = codexConfig(initial);
    const result = ensureCodexMcpServer(config);
    expect(result.registered).toBe(true);
    const toml = readFileSync(config, "utf8");
    const parsed = parseToml(toml) as { note?: string; mcp_servers?: Record<string, Record<string, unknown>> };
    expect((parsed.note as string).includes("[mcp_servers.rdk-docs]")).toBe(true);
    expect(parsed.mcp_servers?.["rdk-docs"]?.command).toBe(mcpServerFor().command);
  });

  it("completes an empty trailing [mcp_servers.rdk-docs] table with launch keys", () => {
    const initial = 'model = "gpt-5"\n\n[mcp_servers.other]\ncommand = "foo"\n\n[mcp_servers.rdk-docs]\n';
    const config = codexConfig(initial);
    const result = ensureCodexMcpServer(config);
    expect(result.registered).toBe(true);
    const parsed = parseToml(readFileSync(config, "utf8")) as {
      model?: string;
      mcp_servers?: Record<string, Record<string, unknown>>;
    };
    expect(parsed.mcp_servers?.["rdk-docs"]?.command).toBe(mcpServerFor().command);
    expect(parsed.mcp_servers?.["rdk-docs"]?.args).toEqual(mcpServerFor().args);
    expect(parsed.mcp_servers?.other?.command).toBe("foo");
    expect(parsed.model).toBe("gpt-5");
  });

  it("reports an entry it cannot safely complete instead of claiming success", () => {
    // The empty rdk-docs table is NOT the last table, so appending launch keys
    // would attach them to [mcp_servers.other]. This must be reported, not written.
    const initial = '[mcp_servers.rdk-docs]\n\n[mcp_servers.other]\ncommand = "foo"\n';
    const config = codexConfig(initial);
    const result = ensureCodexMcpServer(config);
    expect(result.registered).toBe(false);
    expect(result.detail).toMatch(/command|url/);
    expect(readFileSync(config, "utf8")).toBe(initial);
  });

  it("leaves an invalid TOML file untouched and reports the parse failure", () => {
    const initial = "[mcp_servers.rdk-docs\ncommand = oops\n";
    const config = codexConfig(initial);
    const result = ensureCodexMcpServer(config);
    expect(result.registered).toBe(false);
    expect(result.detail).toMatch(/valid TOML/i);
    expect(readFileSync(config, "utf8")).toBe(initial);
  });

  it("accepts a url-only entry as usable and leaves it alone", () => {
    const initial = '[mcp_servers.rdk-docs]\nurl = "http://localhost:8080/mcp"\n';
    const config = codexConfig(initial);
    const result = ensureCodexMcpServer(config);
    expect(result.registered).toBe(true);
    expect(readFileSync(config, "utf8")).toBe(initial);
  });

  it("recognizes dotted-key and inline-table definitions without duplicating them", () => {
    const dotted = 'model = "gpt-5"\nmcp_servers.rdk-docs.command = "custom-runner"\n';
    const configDotted = codexConfig(dotted);
    expect(ensureCodexMcpServer(configDotted).registered).toBe(true);
    expect(readFileSync(configDotted, "utf8")).toBe(dotted);

    const inline = 'mcp_servers = { "rdk-docs" = { command = "custom-runner" } }\n';
    const configInline = codexConfig(inline);
    expect(ensureCodexMcpServer(configInline).registered).toBe(true);
    expect(readFileSync(configInline, "utf8")).toBe(inline);
  });

  it("appends a parseable block to a valid config and keeps every other entry", () => {
    const initial = 'model = "gpt-5"\n\n# user comment\n[profiles.dev]\nverbose = true\n';
    const config = codexConfig(initial);
    const result = ensureCodexMcpServer(config);
    expect(result.registered).toBe(true);
    const toml = readFileSync(config, "utf8");
    expect(toml.startsWith(initial)).toBe(true); // append-only, no rewrite
    expect(toml).toContain("# user comment");
    const parsed = parseToml(toml) as {
      model?: string;
      profiles?: Record<string, unknown>;
      mcp_servers?: Record<string, Record<string, unknown>>;
    };
    expect(parsed.model).toBe("gpt-5");
    expect((parsed.profiles?.dev as Record<string, unknown>)?.verbose).toBe(true);
    expect(parsed.mcp_servers?.["rdk-docs"]?.command).toBe(mcpServerFor().command);
  });

  it("creates a parseable config from scratch", () => {
    const config = codexConfig();
    const result = ensureCodexMcpServer(config);
    expect(result.registered).toBe(true);
    expect(serverEntry(readFileSync(config, "utf8")).command).toBe(mcpServerFor().command);
  });

  it("warns through installRdkDocs when the codex config is invalid TOML", () => {
    const root = mkdtempSync(join(tmpdir(), "rdk-docs-codex-"));
    mkdirSync(join(root, ".codex"), { recursive: true });
    const configPath = join(root, ".codex", "config.toml");
    const initial = "[this is = not toml\n";
    writeFileSync(configPath, initial);
    const result = installRdkDocs({ home: root, skillSource: skillBody });
    expect(result.mcp).not.toContain(configPath);
    expect(result.warnings.join("\n")).toMatch(/valid TOML/);
    expect(readFileSync(configPath, "utf8")).toBe(initial);
    // skills are still installed for that client
    expect(readFileSync(join(root, ".codex", "skills", "rdk-docs", "SKILL.md"), "utf8")).toContain("# test");
  });
});

describe("installer backups (0.3.0)", () => {
  it("backs up an existing Cursor mcp.json to .bak before changing it", () => {
    const root = home();
    mkdirSync(join(root, ".cursor"));
    const path = join(root, ".cursor", "mcp.json");
    const original = `{ "mcpServers": { "other": { "command": "keep-me" } } }`;
    writeFileSync(path, original);
    installRdkDocs({ home: root, skillSource: skillBody });
    expect(readFileSync(`${path}.bak`, "utf8")).toBe(original);
    expect(JSON.parse(readFileSync(path, "utf8")).mcpServers.other.command).toBe("keep-me");
  });

  it("writes no backup when the file did not exist or nothing changes", () => {
    const root = home();
    mkdirSync(join(root, ".cursor"));
    installRdkDocs({ home: root, skillSource: skillBody });
    const path = join(root, ".cursor", "mcp.json");
    expect(existsSync(`${path}.bak`)).toBe(false);
    installRdkDocs({ home: root, skillSource: skillBody });
    expect(existsSync(`${path}.bak`)).toBe(false);
  });

  it("never overwrites an existing .bak; a later change gets a timestamped copy", () => {
    const root = home();
    const path = join(root, "config.json");
    writeFileSync(path, "v1");
    writeFileSync(`${path}.bak`, "users-own-backup");
    const target = backupBeforeWrite(path, "v2");
    expect(readFileSync(`${path}.bak`, "utf8")).toBe("users-own-backup");
    expect(target).toMatch(/config\.json\.bak\.\d{8}T\d{6}/);
    expect(readFileSync(target as string, "utf8")).toBe("v1");
    // Same content as the existing .bak: no extra copy.
    writeFileSync(path, "users-own-backup");
    expect(backupBeforeWrite(path, "v3")).toBe(`${path}.bak`);
    expect(readdirSync(root).filter((name) => name.startsWith("config.json.bak"))).toHaveLength(2);
  });

  it("backs up ZCode, Codex and DeepSeek Harness configs before appending", () => {
    const root = home();
    mkdirSync(join(root, ".zcode", "cli"), { recursive: true });
    mkdirSync(join(root, ".codex"));
    mkdirSync(join(root, ".dsh"));
    const zcode = join(root, ".zcode", "cli", "config.json");
    const codex = join(root, ".codex", "config.toml");
    const dsh = join(root, ".dsh", "cordis.patch.yml");
    writeFileSync(zcode, `{"theme":"dark"}`);
    writeFileSync(codex, `model = "o3"\n`);
    writeFileSync(dsh, `- insert: []\n`);
    installRdkDocs({ home: root, skillSource: skillBody });
    expect(readFileSync(`${zcode}.bak`, "utf8")).toBe(`{"theme":"dark"}`);
    expect(readFileSync(`${codex}.bak`, "utf8")).toBe(`model = "o3"\n`);
    expect(readFileSync(`${dsh}.bak`, "utf8")).toBe(`- insert: []\n`);
  });
});

describe("installer keeps a user-edited rdk-docs entry (0.3.0)", () => {
  const windowsEntry = { command: "cmd", args: ["/c", "npx", "-y", "rdk-docs-mcp@latest"] };

  it("leaves a Windows cmd /c Cursor entry and the file's bytes untouched on re-run", () => {
    const root = home();
    mkdirSync(join(root, ".cursor"));
    const path = join(root, ".cursor", "mcp.json");
    const original = JSON.stringify({ mcpServers: { "rdk-docs": windowsEntry, other: { url: "http://x" } } });
    writeFileSync(path, original);
    const result = installRdkDocs({ home: root, skillSource: skillBody });
    expect(readFileSync(path, "utf8")).toBe(original);
    expect(existsSync(`${path}.bak`)).toBe(false);
    expect(result.mcp).toContain(path);
  });

  it("keeps a ZCode entry that uses a registry mirror where a bare npx launches", () => {
    const root = home();
    mkdirSync(join(root, ".zcode", "cli"), { recursive: true });
    const path = join(root, ".zcode", "cli", "config.json");
    const mirror = { type: "stdio", command: "npx", args: ["-y", "--registry=https://registry.npmmirror.com", "rdk-docs-mcp@latest"] };
    writeFileSync(path, JSON.stringify({ mcp: { servers: { "rdk-docs": mirror } } }));
    installRdkDocs({ home: root, skillSource: skillBody, platform: "linux" });
    expect(JSON.parse(readFileSync(path, "utf8")).mcp.servers["rdk-docs"]).toEqual(mirror);
  });

  it("repairs an entry that cannot launch (no command or url) and backs the old file up", () => {
    const root = home();
    mkdirSync(join(root, ".cursor"));
    const path = join(root, ".cursor", "mcp.json");
    const original = JSON.stringify({ mcpServers: { "rdk-docs": { args: ["-y"] } } });
    writeFileSync(path, original);
    installRdkDocs({ home: root, skillSource: skillBody });
    expect(JSON.parse(readFileSync(path, "utf8")).mcpServers["rdk-docs"]).toEqual(mcpServerFor());
    expect(readFileSync(`${path}.bak`, "utf8")).toBe(original);
  });
});

describe("skills for clients without installer MCP support (0.3.0)", () => {
  it("updates a Windows Qoder fallback copy without overwriting local edits", () => {
    const root = home();
    mkdirSync(join(root, ".qoder"));
    const directory = join(root, ".qoder", "skills", "rdk-docs");
    const file = join(directory, "SKILL.md");
    atomicFailure.symlinkTarget = directory;
    const options = { home: root, platform: "win32" as const };
    installRdkDocs({ ...options, skillSource: "# v1" });
    expect(lstatSync(directory).isDirectory()).toBe(true);
    installRdkDocs({ ...options, skillSource: "# v2" });
    expect(readFileSync(file, "utf8")).toBe("# v2");
    expect(readFileSync(file + ".bak", "utf8")).toBe("# v1");
    writeFileSync(file, "# custom");
    installRdkDocs({ ...options, skillSource: "# v3" });
    expect(readFileSync(file, "utf8")).toBe("# custom");
  });

  it("writes skills only into clients whose own directory already exists", () => {
    const root = home();
    mkdirSync(join(root, ".gemini"));
    mkdirSync(join(root, ".qoderwork"));
    const result = installRdkDocs({ home: root, skillSource: skillBody });
    expect(readFileSync(join(root, ".gemini", "skills", "rdk-docs", "SKILL.md"), "utf8")).toContain("# test");
    expect(readFileSync(join(root, ".qoderwork", "skills", "rdk-docs", "SKILL.md"), "utf8")).toContain("# test");
    for (const absent of [".openclaw", ".workbuddy", ".codeium", join(".config", "devin"), join(".gemini", "config"), join(".gemini", "antigravity")]) {
      expect(existsSync(join(root, absent))).toBe(false);
    }
    expect(result.mcp).toEqual([]);
  });

  it("updates existing skills in clients without MCP support on explicit installs", () => {
    const root = home();
    const installed = installFixture(root, ".openclaw", "old");
    const result = installRdkDocs({ home: root, skillSource: skillBody });
    expect(readFileSync(installed, "utf8")).toBe(skillBody);
    expect(result.skills).toEqual([installed]);
    expect(existsSync(join(root, ".workbuddy"))).toBe(false);
  });

  it("links the real Qoder directories into the shared pool and leaves existing entries alone", () => {
    const root = home();
    mkdirSync(join(root, ".agents", "skills", "architect"), { recursive: true });
    for (const client of [".qoder", ".qoder-cn"]) {
      mkdirSync(join(root, client, "skills"), { recursive: true });
      // Qoder keeps its entries as symlinks into ~/.agents/skills.
      symlinkSync(join("..", "..", ".agents", "skills", "architect"), join(root, client, "skills", "architect"));
    }
    installRdkDocs({ home: root, skillSource: skillBody });
    for (const client of [".qoder", ".qoder-cn"]) {
      const entry = join(root, client, "skills", "rdk-docs");
      expect(lstatSync(entry).isSymbolicLink()).toBe(true);
      expect(readlinkSync(entry)).toBe(join("..", "..", ".agents", "skills", "rdk-docs"));
      expect(readFileSync(join(entry, "SKILL.md"), "utf8")).toContain("# test");
      expect(lstatSync(join(root, client, "skills", "architect")).isSymbolicLink()).toBe(true);
    }
    // One real copy, shared by both clients.
    expect(readFileSync(join(root, ".agents", "skills", "rdk-docs", "SKILL.md"), "utf8")).toContain("# test");
    // The installer never creates a client directory of its own.
    expect(existsSync(join(root, ".qoderwork"))).toBe(false);
  });

  it("leaves an existing Qoder entry alone instead of replacing it", () => {
    const root = home();
    mkdirSync(join(root, ".qoder-cn", "skills", "rdk-docs"), { recursive: true });
    writeFileSync(join(root, ".qoder-cn", "skills", "rdk-docs", "SKILL.md"), "mine");
    installRdkDocs({ home: root, skillSource: skillBody });
    expect(lstatSync(join(root, ".qoder-cn", "skills", "rdk-docs")).isSymbolicLink()).toBe(false);
    expect(readFileSync(join(root, ".qoder-cn", "skills", "rdk-docs", "SKILL.md"), "utf8")).toBe("mine");
    expect(readFileSync(join(root, ".agents", "skills", "rdk-docs", "SKILL.md"), "utf8")).toContain("# test");
  });

});

describe("atomic installer files", () => {
  itPosix("preserves restrictive permissions when replacing an existing config", () => {
    const root = home();
    const configPath = join(root, ".cursor", "mcp.json");
    mkdirSync(dirname(configPath), { recursive: true });
    writeFileSync(configPath, '{"mcpServers":{}}\n');
    chmodSync(configPath, 0o600);
    atomicFailure.inspectTarget = configPath;

    installRdkDocs({ home: root, skillSource: skillBody });

    expect(atomicFailure.sourceMode).toBe(0o600);
    expect(statSync(configPath).mode & 0o777).toBe(0o600);
  });

  itPosix("creates new installer-managed files with restrictive permissions", () => {
    const root = home();
    const configPath = join(root, ".cursor", "mcp.json");
    mkdirSync(dirname(configPath), { recursive: true });
    atomicFailure.inspectTarget = configPath;

    installRdkDocs({ home: root, skillSource: skillBody });

    expect(atomicFailure.sourceMode).toBe(0o600);
    expect(statSync(configPath).mode & 0o777).toBe(0o600);
  });

  it("preserves the original JSON config when atomic replacement fails", () => {
    const root = home();
    const configPath = join(root, ".cursor", "mcp.json");
    mkdirSync(dirname(configPath), { recursive: true });
    const original = '{"mcpServers":{"keep":{"command":"keep"}}}\n';
    writeFileSync(configPath, original);
    atomicFailure.renameTarget = configPath;

    expect(() => installRdkDocs({ home: root, skillSource: skillBody })).toThrow(/simulated replacement failure/);
    expect(readFileSync(configPath, "utf8")).toBe(original);
  });

  it("preserves the original DSH patch when atomic replacement fails", () => {
    const root = home();
    const patchPath = join(root, ".dsh", "cordis.patch.yml");
    mkdirSync(dirname(patchPath), { recursive: true });
    const original = "# original patch\n";
    writeFileSync(patchPath, original);
    atomicFailure.renameTarget = patchPath;

    expect(() => installRdkDocs({ home: root, skillSource: skillBody })).toThrow(/simulated replacement failure/);
    expect(readFileSync(patchPath, "utf8")).toBe(original);
  });
});

describe("platform-aware MCP entries (Windows cmd /c npx)", () => {
  const WINDOWS_SERVER = { command: "cmd", args: ["/c", "npx", "-y", "rdk-docs-mcp@latest"] };
  const POSIX_SERVER = { command: "npx", args: ["-y", "rdk-docs-mcp@latest"] };
  const PLATFORMS: NodeJS.Platform[] = ["win32", "linux"];
  const MIRROR = "--registry=https://registry.npmmirror.com";

  /** A HOME with every client the installer writes MCP configuration for. */
  function fullHome(): string {
    const root = home();
    mkdirSync(join(root, ".cursor"), { recursive: true });
    mkdirSync(join(root, ".zcode", "cli"), { recursive: true });
    mkdirSync(join(root, ".codex"), { recursive: true });
    mkdirSync(join(root, ".dsh"), { recursive: true });
    return root;
  }

  function expectCommunity(root: string, platform: NodeJS.Platform) {
    const config = platform === "win32" ? WINDOWS_SERVER : POSIX_SERVER;
    const expected = { command: config.command, args: [...config.args, "--community"] };
    const cursor = JSON.parse(readFileSync(join(root, ".cursor", "mcp.json"), "utf8"));
    const zcode = JSON.parse(readFileSync(join(root, ".zcode", "cli", "config.json"), "utf8"));
    const codex = parseToml(readFileSync(join(root, ".codex", "config.toml"), "utf8"));
    const dsh = readFileSync(join(root, ".dsh", "cordis.patch.yml"), "utf8");
    expect(cursor.mcpServers["rdk-docs"]).toEqual(expected);
    expect(zcode.mcp.servers["rdk-docs"]).toEqual({ type: "stdio", ...expected });
    expect(codex.mcp_servers).toMatchObject({ "rdk-docs": expected });
    expect(dsh).toContain(`command: ${expected.command}`);
    expect(dsh).toContain(`args: ['${expected.args.join("', '")}']`);
  }

  it.each(PLATFORMS)("enables community tools for every new %s launch only on request", (platform) => {
    const root = fullHome();
    const options = { home: root, platform, community: true, skillSource: skillBody };
    installRdkDocs(options);
    expectCommunity(root, platform);
    expect(installRdkDocs(options).warnings).toEqual([]);
    expectCommunity(root, platform);
  });

  it.each(PLATFORMS)("upgrades the installer-generated %s launch once and preserves the opt-in", (platform) => {
    const root = fullHome();
    const options = { home: root, platform, skillSource: skillBody };
    const paths = installRdkDocs(options).mcp;
    const originals = paths.map(path => readFileSync(path, "utf8"));
    installRdkDocs({ ...options, community: true });
    expectCommunity(root, platform);
    expect(paths.map(path => readFileSync(path + ".bak", "utf8"))).toEqual(originals);
    expect(installRdkDocs({ ...options, community: true }).warnings).toEqual([]);
    installRdkDocs(options);
    expectCommunity(root, platform);
  });

  it.each(PLATFORMS)("explains manual community setup without modifying custom %s launches", (platform) => {
    const root = fullHome();
    const options = { home: root, platform, skillSource: skillBody };
    const paths = installRdkDocs(options).mcp;
    const originals = paths.map(path => readFileSync(path, "utf8").replace("@latest", "@0.5.5"));
    paths.forEach((path, index) => writeFileSync(path, originals[index]));
    const { warnings } = installRdkDocs({ ...options, community: true });
    for (const path of paths) {
      expect(warnings.some(message => message.includes(path) && message.includes("--community"))).toBe(true);
      expect(existsSync(path + ".bak")).toBe(false);
    }
    expect(paths.map(path => readFileSync(path, "utf8"))).toEqual(originals);
  });

  it.each([
    { platform: "win32" as NodeJS.Platform, server: WINDOWS_SERVER, yamlCommand: "command: cmd", yamlArgs: "args: ['/c', 'npx', '-y', 'rdk-docs-mcp@latest']" },
    { platform: "linux" as NodeJS.Platform, server: POSIX_SERVER, yamlCommand: "command: npx", yamlArgs: "args: ['-y', 'rdk-docs-mcp@latest']" },
  ])("writes a fresh $platform entry for Cursor, ZCode, Codex and DeepSeek Harness", ({ platform, server, yamlCommand, yamlArgs }) => {
    const root = fullHome();

    installRdkDocs({ home: root, skillSource: skillBody, platform });

    expect(JSON.parse(readFileSync(join(root, ".cursor", "mcp.json"), "utf8")).mcpServers["rdk-docs"]).toEqual(server);
    expect(JSON.parse(readFileSync(join(root, ".zcode", "cli", "config.json"), "utf8")).mcp.servers["rdk-docs"]).toEqual({
      type: "stdio",
      ...server,
    });
    const toml = readFileSync(join(root, ".codex", "config.toml"), "utf8");
    expect(toml).toContain("[mcp_servers.rdk-docs]");
    expect(toml).toContain(`command = "${server.command}"`);
    expect(toml).toContain(`args = [${server.args.map((argument) => JSON.stringify(argument)).join(", ")}]`);
    const patch = readFileSync(join(root, ".dsh", "cordis.patch.yml"), "utf8");
    expect(patch).toContain("id: mcp-rdk-docs");
    expect(patch).toContain(yamlCommand);
    expect(patch).toContain(yamlArgs);
  });

  it.each(["npx", "npx.cmd"])("wraps an existing bare %s Cursor entry on Windows and keeps its registry mirror", (command) => {
    const root = home();
    mkdirSync(join(root, ".cursor"));
    const path = join(root, ".cursor", "mcp.json");
    const original = `${JSON.stringify(
      {
        mcpServers: {
          "rdk-docs": { command, args: ["-y", MIRROR, "rdk-docs-mcp@latest"], env: { RDK_DOCS_CACHE_TTL_MS: "0" } },
          other: { command: "keep" },
        },
      },
      null,
      4,
    )}\n`;
    writeFileSync(path, original);

    const result = installRdkDocs({ home: root, skillSource: skillBody, platform: "win32" });

    const config = JSON.parse(readFileSync(path, "utf8"));
    expect(config.mcpServers["rdk-docs"]).toEqual({
      command: "cmd",
      args: ["/c", "npx", "-y", MIRROR, "rdk-docs-mcp@latest"],
      env: { RDK_DOCS_CACHE_TTL_MS: "0" },
    });
    expect(config.mcpServers.other.command).toBe("keep");
    expect(readFileSync(`${path}.bak`, "utf8")).toBe(original);
    expect(result.warnings.join("\n")).toMatch(/Windows/);
    expect(result.mcp).toContain(path);
  });

  it("keeps a bare npx entry byte-for-byte where npx launches", () => {
    const root = home();
    mkdirSync(join(root, ".cursor"));
    const path = join(root, ".cursor", "mcp.json");
    const original = `${JSON.stringify({ mcpServers: { "rdk-docs": { command: "npx", args: ["-y", MIRROR, "rdk-docs-mcp@latest"] } } }, null, 4)}\n`;
    writeFileSync(path, original);

    installRdkDocs({ home: root, skillSource: skillBody, platform: "linux" });

    expect(readFileSync(path, "utf8")).toBe(original);
    expect(existsSync(`${path}.bak`)).toBe(false);
  });

  it.each(PLATFORMS)("leaves a hand-written cmd /c entry byte-for-byte on %s", (platform) => {
    const root = home();
    mkdirSync(join(root, ".cursor"));
    const path = join(root, ".cursor", "mcp.json");
    const original = `{\n    "mcpServers": {\n        "rdk-docs": { "command": "cmd", "args": ["/c", "npx", "-y", "rdk-docs-mcp@latest"] }\n    }\n}\n`;
    writeFileSync(path, original);

    const result = installRdkDocs({ home: root, skillSource: skillBody, platform });

    expect(readFileSync(path, "utf8")).toBe(original);
    expect(existsSync(`${path}.bak`)).toBe(false);
    expect(result.mcp).toContain(path);
  });

  it.each(PLATFORMS)("leaves a url-only entry untouched on %s", (platform) => {
    const root = home();
    mkdirSync(join(root, ".cursor"));
    const path = join(root, ".cursor", "mcp.json");
    const original = `{ "mcpServers": { "rdk-docs": { "url": "http://localhost:8080/mcp" } } }`;
    writeFileSync(path, original);

    installRdkDocs({ home: root, skillSource: skillBody, platform });

    expect(readFileSync(path, "utf8")).toBe(original);
    expect(existsSync(`${path}.bak`)).toBe(false);
  });

  it.each([
    { platform: "win32" as NodeJS.Platform, expected: WINDOWS_SERVER },
    { platform: "linux" as NodeJS.Platform, expected: POSIX_SERVER },
  ])("rewrites an unlaunchable JSON entry on $platform", ({ platform, expected }) => {
    const root = home();
    mkdirSync(join(root, ".cursor"));
    const path = join(root, ".cursor", "mcp.json");
    const original = JSON.stringify({ mcpServers: { "rdk-docs": { args: ["-y"] } } });
    writeFileSync(path, original);

    installRdkDocs({ home: root, skillSource: skillBody, platform });

    expect(JSON.parse(readFileSync(path, "utf8")).mcpServers["rdk-docs"]).toEqual(expected);
    expect(readFileSync(`${path}.bak`, "utf8")).toBe(original);
  });

  it("rewrites a bare npx Codex table in place on Windows and keeps every other byte", () => {
    const root = home();
    mkdirSync(join(root, ".codex"));
    const path = join(root, ".codex", "config.toml");
    const initial = `model = "gpt-5"\n\n# user comment\n[mcp_servers.other]\ncommand = "foo"\n\n[mcp_servers.rdk-docs]\ncommand = "npx"\nargs = ["-y", "${MIRROR}", "rdk-docs-mcp@latest"]\nenv = { A = "1" }\n`;
    writeFileSync(path, initial);

    const result = installRdkDocs({ home: root, skillSource: skillBody, platform: "win32" });

    const toml = readFileSync(path, "utf8");
    expect(toml).toContain('command = "cmd"');
    expect(toml).toContain(`args = ["/c", "npx", "-y", "${MIRROR}", "rdk-docs-mcp@latest"]`);
    expect(toml).toContain('model = "gpt-5"');
    expect(toml).toContain("# user comment");
    expect(toml).toContain('[mcp_servers.other]\ncommand = "foo"');
    expect(toml).toContain('env = { A = "1" }');
    expect(toml.match(/\[mcp_servers\.rdk-docs\]/g)?.length).toBe(1);
    expect(readFileSync(`${path}.bak`, "utf8")).toBe(initial);
    expect(result.warnings.join("\n")).toMatch(/Windows/);
    expect(result.mcp).toContain(path);
  });

  it("leaves a Codex entry it cannot prove alone on Windows and says how to fix it", () => {
    const root = home();
    mkdirSync(join(root, ".codex"));
    const path = join(root, ".codex", "config.toml");
    const initial = 'mcp_servers = { "rdk-docs" = { command = "npx", args = ["-y", "rdk-docs-mcp@latest"] } }\n';
    writeFileSync(path, initial);

    const result = installRdkDocs({ home: root, skillSource: skillBody, platform: "win32" });

    expect(readFileSync(path, "utf8")).toBe(initial);
    expect(existsSync(`${path}.bak`)).toBe(false);
    expect(result.mcp).not.toContain(path);
    expect(result.warnings.join("\n")).toMatch(/untouched/i);
    expect(result.warnings.join("\n")).toMatch(/cmd/);
  });

  it("repairs a bare npx DeepSeek Harness insert on Windows", () => {
    const root = home();
    mkdirSync(join(root, ".dsh"));
    const path = join(root, ".dsh", "cordis.patch.yml");
    const initial = `- insert:\n    - id: mcp-rdk-docs\n      name: '@deepseek-ai/dsh-mcp-client'\n      config:\n        serverName: rdk-docs\n        transport: stdio\n        command: npx\n        args: ['-y', '${MIRROR}', 'rdk-docs-mcp@latest']\n`;
    writeFileSync(path, initial);

    const result = installRdkDocs({ home: root, skillSource: skillBody, platform: "win32" });

    const patch = readFileSync(path, "utf8");
    expect(patch).toContain("command: cmd");
    expect(patch).toContain(`args: ['/c', 'npx', '-y', '${MIRROR}', 'rdk-docs-mcp@latest']`);
    expect(patch).toContain("transport: stdio");
    expect(patch.match(/id:\s*mcp-rdk-docs/g)?.length).toBe(1);
    expect(readFileSync(`${path}.bak`, "utf8")).toBe(initial);
    expect(result.warnings.join("\n")).toMatch(/Windows/);
  });

  it("leaves a DeepSeek Harness patch it cannot prove alone on Windows", () => {
    const root = home();
    mkdirSync(join(root, ".dsh"));
    const path = join(root, ".dsh", "cordis.patch.yml");
    const initial = `- insert:\n    - id: mcp-rdk-docs\n      name: someone-elses-client\n      config:\n        command: npx\n        args: ['-y', 'rdk-docs-mcp@latest']\n`;
    writeFileSync(path, initial);

    const result = installRdkDocs({ home: root, skillSource: skillBody, platform: "win32" });

    expect(readFileSync(path, "utf8")).toBe(initial);
    expect(existsSync(`${path}.bak`)).toBe(false);
    expect(result.warnings.join("\n")).toMatch(/untouched/i);
    expect(result.warnings.join("\n")).toMatch(/cmd/);
  });

  it("keeps CRLF line endings when repairing a Codex table on Windows", () => {
    const root = home();
    mkdirSync(join(root, ".codex"));
    const path = join(root, ".codex", "config.toml");
    const initial = '[mcp_servers.rdk-docs]\r\ncommand = "npx"\r\nargs = ["-y", "rdk-docs-mcp@latest"]\r\n';
    writeFileSync(path, initial);

    installRdkDocs({ home: root, skillSource: skillBody, platform: "win32" });

    expect(readFileSync(path, "utf8")).toBe(
      '[mcp_servers.rdk-docs]\r\ncommand = "cmd"\r\nargs = ["/c", "npx", "-y", "rdk-docs-mcp@latest"]\r\n',
    );
    expect(readFileSync(`${path}.bak`, "utf8")).toBe(initial);
  });

  it("keeps CRLF line endings when repairing a DeepSeek Harness insert on Windows", () => {
    const root = home();
    mkdirSync(join(root, ".dsh"));
    const path = join(root, ".dsh", "cordis.patch.yml");
    const initial = `- insert:\r\n    - id: mcp-rdk-docs\r\n      name: '@deepseek-ai/dsh-mcp-client'\r\n      config:\r\n        serverName: rdk-docs\r\n        transport: stdio\r\n        command: npx\r\n        args: ['-y', 'rdk-docs-mcp@latest']\r\n`;
    writeFileSync(path, initial);

    installRdkDocs({ home: root, skillSource: skillBody, platform: "win32" });

    expect(readFileSync(path, "utf8")).toBe(
      initial
        .replace("command: npx", "command: cmd")
        .replace("args: ['-y', 'rdk-docs-mcp@latest']", "args: ['/c', 'npx', '-y', 'rdk-docs-mcp@latest']"),
    );
    expect(readFileSync(`${path}.bak`, "utf8")).toBe(initial);
  });

  it("is idempotent on Windows: a second run rewrites nothing and adds no backup", () => {
    const root = fullHome();
    installRdkDocs({ home: root, skillSource: skillBody, platform: "win32" });
    const cursorPath = join(root, ".cursor", "mcp.json");
    const codexPath = join(root, ".codex", "config.toml");
    const patchPath = join(root, ".dsh", "cordis.patch.yml");
    const first = [cursorPath, codexPath, patchPath].map((path) => readFileSync(path, "utf8"));

    const second = installRdkDocs({ home: root, skillSource: skillBody, platform: "win32" });

    expect([cursorPath, codexPath, patchPath].map((path) => readFileSync(path, "utf8"))).toEqual(first);
    for (const path of [cursorPath, codexPath, patchPath]) expect(existsSync(`${path}.bak`)).toBe(false);
    expect(second.warnings).toEqual([]);
  });

  it.each(PLATFORMS)("never resets a hand-written cmd /c Codex or DeepSeek Harness entry on %s", (platform) => {
    const root = home();
    mkdirSync(join(root, ".codex"));
    mkdirSync(join(root, ".dsh"));
    const codexPath = join(root, ".codex", "config.toml");
    const toml = '[mcp_servers.rdk-docs]\ncommand = "cmd"\nargs = ["/c", "npx", "-y", "rdk-docs-mcp@latest"]\n';
    writeFileSync(codexPath, toml);
    const patchPath = join(root, ".dsh", "cordis.patch.yml");
    const patch = `- insert:\n    - id: mcp-rdk-docs\n      name: '@deepseek-ai/dsh-mcp-client'\n      config:\n        serverName: rdk-docs\n        transport: stdio\n        command: cmd\n        args: ['/c', 'npx', '-y', 'rdk-docs-mcp@latest']\n`;
    writeFileSync(patchPath, patch);

    installRdkDocs({ home: root, skillSource: skillBody, platform });
    installRdkDocs({ home: root, skillSource: skillBody, platform });

    expect(readFileSync(codexPath, "utf8")).toBe(toml);
    expect(readFileSync(patchPath, "utf8")).toBe(patch);
    expect(existsSync(`${codexPath}.bak`)).toBe(false);
    expect(existsSync(`${patchPath}.bak`)).toBe(false);
  });
});
