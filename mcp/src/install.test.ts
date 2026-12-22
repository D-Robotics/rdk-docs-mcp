import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseToml } from "smol-toml";
import { afterEach, describe, expect, it, vi } from "vitest";
import { backupBeforeWrite, ensureCodexMcpServer, formatInstallReport, installRdkDocs, mcpServerFor, refreshInstalledSkills } from "./install.js";

const atomicFailure = vi.hoisted(() => ({
  renameTarget: undefined as string | undefined,
  tempWriteTarget: undefined as string | undefined,
  copyTarget: undefined as string | undefined,
  collisionTarget: undefined as string | undefined,
  mutateAfterCopySource: undefined as string | undefined,
  linkAfterCopy: undefined as { source: string; target: string } | undefined,
  inspectTarget: undefined as string | undefined,
  sourceMode: undefined as number | undefined,
}));

const itPosix = process.platform === "win32" ? it.skip : it;

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    writeFileSync(...args: Parameters<typeof actual.writeFileSync>) {
      const path = args[0];
      if (typeof path === "string" && atomicFailure.tempWriteTarget && path.startsWith(`${atomicFailure.tempWriteTarget}.`) && path.endsWith(".rdk-tmp")) {
        throw new Error("simulated temporary write failure");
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
      return actual.renameSync(source, destination);
    },
  };
});

afterEach(() => {
  atomicFailure.renameTarget = undefined;
  atomicFailure.tempWriteTarget = undefined;
  atomicFailure.copyTarget = undefined;
  atomicFailure.collisionTarget = undefined;
  atomicFailure.mutateAfterCopySource = undefined;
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

describe("installRdkDocs", () => {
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

  it("backs up a changed Skill during explicit installation without overwriting an existing backup", () => {
    const root = home();
    const skillPath = join(root, ".claude", "skills", "rdk-docs", "SKILL.md");
    mkdirSync(dirname(skillPath), { recursive: true });
    writeFileSync(skillPath, "# custom\n");
    writeFileSync(`${skillPath}.bak`, "# older backup\n");

    const result = installRdkDocs({ home: root, skillSource: "# current\n" });

    expect(result.skills).toContain(skillPath);
    expect(readFileSync(skillPath, "utf8")).toBe("# current\n");
    expect(readFileSync(`${skillPath}.bak`, "utf8")).toBe("# older backup\n");
    const backup = readdirSync(dirname(skillPath)).find((name) => name.startsWith("SKILL.md.bak."));
    expect(backup).toBeDefined();
    expect(readFileSync(join(dirname(skillPath), backup!), "utf8")).toBe("# custom\n");
    installRdkDocs({ home: root, skillSource: "# current\n" });
    expect(readdirSync(dirname(skillPath)).filter((name) => name.startsWith("SKILL.md.bak"))).toHaveLength(2);
  });

  it("skips a failed Skill backup during installation while installing other clients", () => {
    const root = home();
    const failed = join(root, ".claude", "skills", "rdk-docs", "SKILL.md");
    const healthy = join(root, ".qoderwork", "skills", "rdk-docs", "SKILL.md");
    mkdirSync(dirname(failed), { recursive: true });
    mkdirSync(dirname(healthy), { recursive: true });
    writeFileSync(failed, "# keep\n");
    writeFileSync(healthy, "# old\n");
    atomicFailure.copyTarget = `${failed}.bak`;

    const result = installRdkDocs({ home: root, skillSource: "# new\n" });

    expect(result.skills).not.toContain(failed);
    expect(result.skills).toContain(healthy);
    expect(result.warnings.join("\n")).toContain("simulated backup failure");
    expect(readFileSync(failed, "utf8")).toBe("# keep\n");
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
    mkdirSync(dirname(shared), { recursive: true });
    writeFileSync(shared, "# keep\n");
    atomicFailure.copyTarget = `${shared}.bak`;

    const result = installRdkDocs({ home: root, skillSource: "# new\n" });

    expect(readFileSync(shared, "utf8")).toBe("# keep\n");
    expect(result.skills).not.toContain(shared);
    expect(result.warnings.filter((message) => message.includes("simulated backup failure"))).toHaveLength(1);
    expect(readFileSync(join(root, ".dsh", "skills", "rdk-docs", "SKILL.md"), "utf8")).toBe("# new\n");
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

describe("refreshInstalledSkills", () => {
  it("limits a Codex-only local rollout to installed Codex and shared copies", () => {
    const root = home();
    const installed = [".agents", ".codex", ".cursor", ".claude"].map(client =>
      join(root, client, "skills", "rdk-docs", "SKILL.md"));
    for (const file of installed) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, "original");
    }
    vi.stubEnv("RDK_DOCS_SKILL_REFRESH", "codex");
    try {
      expect(refreshInstalledSkills({ home: root, skillSource: "local" })).toEqual(installed.slice(0, 2));
      expect(installed.map(file => readFileSync(file, "utf8"))).toEqual(["local", "local", "original", "original"]);
      expect(installed.map(file => existsSync(file + ".bak"))).toEqual([true, true, false, false]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("overwrites an already installed Skill and leaves clients without one alone", () => {
    const root = home();
    mkdirSync(join(root, ".cursor", "skills", "rdk-docs"), { recursive: true });
    mkdirSync(join(root, ".claude"), { recursive: true });
    writeFileSync(join(root, ".cursor", "skills", "rdk-docs", "SKILL.md"), "# stale\n");

    const updated = refreshInstalledSkills({ home: root, skillSource: "# fresh\n" });

    expect(updated).toEqual([join(root, ".cursor", "skills", "rdk-docs", "SKILL.md")]);
    expect(readFileSync(join(root, ".cursor", "skills", "rdk-docs", "SKILL.md"), "utf8")).toBe("# fresh\n");
    expect(readFileSync(join(root, ".cursor", "skills", "rdk-docs", "SKILL.md.bak"), "utf8")).toBe("# stale\n");
    expect(existsSync(join(root, ".claude", "skills", "rdk-docs", "SKILL.md"))).toBe(false);
  });

  it("does not write MCP config", () => {
    const root = home();
    mkdirSync(join(root, ".cursor", "skills", "rdk-docs"), { recursive: true });
    writeFileSync(join(root, ".cursor", "skills", "rdk-docs", "SKILL.md"), "# stale\n");
    refreshInstalledSkills({ home: root, skillSource: "# fresh\n" });
    expect(existsSync(join(root, ".cursor", "mcp.json"))).toBe(false);
  });

  it("leaves an unchanged Skill and existing backups untouched", () => {
    const root = home();
    const skillPath = join(root, ".cursor", "skills", "rdk-docs", "SKILL.md");
    mkdirSync(dirname(skillPath), { recursive: true });
    writeFileSync(skillPath, "# same\n");
    writeFileSync(`${skillPath}.bak`, "# older\n");
    atomicFailure.renameTarget = skillPath;

    expect(refreshInstalledSkills({ home: root, skillSource: "# same\n" })).toEqual([]);
    expect(readFileSync(skillPath, "utf8")).toBe("# same\n");
    expect(readFileSync(`${skillPath}.bak`, "utf8")).toBe("# older\n");
    expect(readdirSync(dirname(skillPath))).toEqual(["SKILL.md", "SKILL.md.bak"]);
  });

  it("skips a Skill whose backup fails while refreshing other installed copies", () => {
    const root = home();
    const failed = join(root, ".cursor", "skills", "rdk-docs", "SKILL.md");
    const healthy = join(root, ".claude", "skills", "rdk-docs", "SKILL.md");
    mkdirSync(dirname(failed), { recursive: true });
    mkdirSync(dirname(healthy), { recursive: true });
    writeFileSync(failed, "# keep\n");
    writeFileSync(healthy, "# old\n");
    atomicFailure.copyTarget = `${failed}.bak`;
    const warning = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(refreshInstalledSkills({ home: root, skillSource: "# new\n" })).toEqual([healthy]);
      expect(readFileSync(failed, "utf8")).toBe("# keep\n");
      expect(readFileSync(healthy, "utf8")).toBe("# new\n");
      expect(readFileSync(`${healthy}.bak`, "utf8")).toBe("# old\n");
      expect(warning).toHaveBeenCalledWith(expect.stringContaining("simulated backup failure"));
    } finally {
      warning.mockRestore();
    }
  });

  it.each(["primary", "timestamped"])("never overwrites a concurrently created %s backup", (kind) => {
    const root = home();
    const skillPath = join(root, ".cursor", "skills", "rdk-docs", "SKILL.md");
    mkdirSync(dirname(skillPath), { recursive: true });
    writeFileSync(skillPath, "# original\n");
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-03T12:00:00Z"));
    const collision = kind === "primary" ? `${skillPath}.bak` : `${skillPath}.bak.20261103T120000`;
    if (kind === "timestamped") writeFileSync(`${skillPath}.bak`, "# older backup\n");
    atomicFailure.collisionTarget = collision;
    try {
      expect(refreshInstalledSkills({ home: root, skillSource: "# new\n" })).toEqual([skillPath]);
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
    const skillPath = join(root, ".cursor", "skills", "rdk-docs", "SKILL.md");
    mkdirSync(dirname(skillPath), { recursive: true });
    writeFileSync(skillPath, "# v1\n");
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-03T12:00:00Z"));
    try {
      for (const version of ["# v2\n", "# v3\n", "# v4\n"]) {
        expect(refreshInstalledSkills({ home: root, skillSource: version })).toEqual([skillPath]);
      }
      expect(refreshInstalledSkills({ home: root, skillSource: "# v4\n" })).toEqual([]);
      expect(readFileSync(`${skillPath}.bak`, "utf8")).toBe("# v1\n");
      expect(readFileSync(`${skillPath}.bak.20261103T120000`, "utf8")).toBe("# v2\n");
      expect(readFileSync(`${skillPath}.bak.20261103T120000-1`, "utf8")).toBe("# v3\n");
      expect(readdirSync(dirname(skillPath))).toHaveLength(4);
    } finally {
      vi.useRealTimers();
    }
  });

  itPosix("does not treat a backup symlink to the Skill as a preserved copy", () => {
    const root = home();
    const skillPath = join(root, ".cursor", "skills", "rdk-docs", "SKILL.md");
    mkdirSync(dirname(skillPath), { recursive: true });
    writeFileSync(skillPath, "# original\n");
    symlinkSync("SKILL.md", `${skillPath}.bak`);

    expect(refreshInstalledSkills({ home: root, skillSource: "# new\n" })).toEqual([skillPath]);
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

    expect(refreshInstalledSkills({ home: root, skillSource: "# new\n" })).toEqual([skillPath]);
    expect(readFileSync(`${skillPath}.bak`)).toEqual(original);
    expect(statSync(`${skillPath}.bak`).mode & 0o777).toBe(0o600);
  });

  itPosix.each([
    { mode: "startup", target: "different" },
    { mode: "startup", target: "same" },
    { mode: "startup", target: "missing" },
    { mode: "install", target: "different" },
    { mode: "install", target: "same" },
    { mode: "install", target: "missing" },
  ])("preserves a $mode Skill symlink with $target target content", ({ mode, target }) => {
    const root = home();
    const skillPath = join(root, ".claude", "skills", "rdk-docs", "SKILL.md");
    const targetPath = join(root, "user-skill.md");
    const targetContent = target === "same" ? "# replacement\n" : "# user content\n";
    mkdirSync(dirname(skillPath), { recursive: true });
    if (target !== "missing") writeFileSync(targetPath, targetContent);
    symlinkSync(targetPath, skillPath);
    const warning = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      if (mode === "startup") {
        expect(refreshInstalledSkills({ home: root, skillSource: "# replacement\n" })).toEqual([]);
        expect(warning).toHaveBeenCalledWith(expect.stringMatching(/symbolic link/i));
      } else {
        const result = installRdkDocs({ home: root, skillSource: "# replacement\n" });
        expect(result.skills).not.toContain(skillPath);
        expect(result.warnings.join("\n")).toMatch(/symbolic link/i);
        expect(result.warnings.join("\n")).not.toMatch(/No Cursor \/ Claude/);
        expect(formatInstallReport(result)).toContain("# RDK Docs installation incomplete");
      }
      expect(lstatSync(skillPath).isSymbolicLink()).toBe(true);
      expect(existsSync(`${skillPath}.bak`)).toBe(false);
      expect(existsSync(targetPath)).toBe(target !== "missing");
      if (target !== "missing") expect(readFileSync(targetPath, "utf8")).toBe(targetContent);
    } finally {
      warning.mockRestore();
    }
  });

  itPosix.each(["startup", "install"])("does not replace a Skill that becomes a symbolic link during %s", (mode) => {
    const root = home();
    const skillPath = join(root, ".claude", "skills", "rdk-docs", "SKILL.md");
    const targetPath = join(root, "user-skill.md");
    mkdirSync(dirname(skillPath), { recursive: true });
    writeFileSync(skillPath, "# original\n");
    writeFileSync(targetPath, "# user content\n");
    atomicFailure.linkAfterCopy = { source: skillPath, target: targetPath };
    const warning = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      if (mode === "startup") {
        expect(refreshInstalledSkills({ home: root, skillSource: "# replacement\n" })).toEqual([]);
        expect(warning).toHaveBeenCalledWith(expect.stringMatching(/symbolic link/i));
      } else {
        const result = installRdkDocs({ home: root, skillSource: "# replacement\n" });
        expect(result.skills).not.toContain(skillPath);
        expect(result.warnings.join("\n")).toMatch(/symbolic link/i);
        expect(result.warnings.join("\n")).not.toMatch(/No Cursor \/ Claude/);
        expect(formatInstallReport(result)).toContain("# RDK Docs installation incomplete");
      }
      expect(lstatSync(skillPath).isSymbolicLink()).toBe(true);
      expect(readFileSync(targetPath, "utf8")).toBe("# user content\n");
      expect(readFileSync(`${skillPath}.bak`, "utf8")).toBe("# original\n");
    } finally {
      warning.mockRestore();
    }
  });

  it("does not overwrite a Skill changed during backup", () => {
    const root = home();
    const skillPath = join(root, ".cursor", "skills", "rdk-docs", "SKILL.md");
    mkdirSync(dirname(skillPath), { recursive: true });
    writeFileSync(skillPath, "# original\n");
    atomicFailure.mutateAfterCopySource = skillPath;
    const warning = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(refreshInstalledSkills({ home: root, skillSource: "# replacement\n" })).toEqual([]);
      expect(readFileSync(skillPath, "utf8")).toBe("# concurrent edit\n");
      expect(readFileSync(`${skillPath}.bak`, "utf8")).toBe("# original\n");
      expect(warning).toHaveBeenCalledWith(expect.stringMatching(/changed.*backup/i));
    } finally {
      warning.mockRestore();
    }
  });

  it.each([
    { mode: "startup", existing: true },
    { mode: "startup", existing: false },
    { mode: "install", existing: true },
    { mode: "install", existing: false },
  ])("continues $mode after atomic replacement fails for an existing=$existing Skill", ({ mode, existing }) => {
    const root = home();
    const failed = join(root, ".claude", "skills", "rdk-docs", "SKILL.md");
    const healthy = join(root, ".qoderwork", "skills", "rdk-docs", "SKILL.md");
    mkdirSync(dirname(failed), { recursive: true });
    mkdirSync(dirname(healthy), { recursive: true });
    if (existing) writeFileSync(failed, "# keep\n");
    writeFileSync(healthy, "# old\n");
    atomicFailure.renameTarget = failed;
    const warning = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      if (mode === "startup") {
        expect(refreshInstalledSkills({ home: root, skillSource: "# new\n" })).toEqual([healthy]);
        expect(warning).toHaveBeenCalledWith(expect.stringMatching(/write failed.*simulated replacement failure/i));
      } else {
        const result = installRdkDocs({ home: root, skillSource: "# new\n" });
        expect(result.skills).not.toContain(failed);
        expect(result.skills).toContain(healthy);
        expect(result.warnings.join("\n")).toMatch(/write failed.*simulated replacement failure/i);
      }
      expect(existsSync(failed)).toBe(existing);
      if (existing) {
        expect(readFileSync(failed, "utf8")).toBe("# keep\n");
        expect(readFileSync(`${failed}.bak`, "utf8")).toBe("# keep\n");
      } else {
        expect(existsSync(`${failed}.bak`)).toBe(false);
      }
      expect(readdirSync(dirname(failed)).some((name) => name.endsWith(".rdk-tmp"))).toBe(false);
      expect(readFileSync(healthy, "utf8")).toBe("# new\n");
      expect(readFileSync(`${healthy}.bak`, "utf8")).toBe("# old\n");
    } finally {
      warning.mockRestore();
    }
  });

  it.each(["startup", "install"])("continues %s when writing a new Skill's temporary file fails", (mode) => {
    const root = home();
    const failed = join(root, ".claude", "skills", "rdk-docs", "SKILL.md");
    const healthy = join(root, ".qoderwork", "skills", "rdk-docs", "SKILL.md");
    mkdirSync(dirname(failed), { recursive: true });
    mkdirSync(dirname(healthy), { recursive: true });
    writeFileSync(healthy, "# old\n");
    atomicFailure.tempWriteTarget = failed;
    const warning = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      if (mode === "startup") {
        expect(refreshInstalledSkills({ home: root, skillSource: "# new\n" })).toEqual([healthy]);
        expect(warning).toHaveBeenCalledWith(expect.stringContaining("simulated temporary write failure"));
      } else {
        const result = installRdkDocs({ home: root, skillSource: "# new\n" });
        expect(result.skills).not.toContain(failed);
        expect(result.skills).toContain(healthy);
        expect(result.warnings.join("\n")).toContain("simulated temporary write failure");
      }
      expect(existsSync(failed)).toBe(false);
      expect(readdirSync(dirname(failed)).some((name) => name.endsWith(".rdk-tmp"))).toBe(false);
      expect(readFileSync(healthy, "utf8")).toBe("# new\n");
    } finally {
      warning.mockRestore();
    }
  });

  it("preserves the original Skill when atomic replacement fails", () => {
    const root = home();
    const skillPath = join(root, ".cursor", "skills", "rdk-docs", "SKILL.md");
    mkdirSync(dirname(skillPath), { recursive: true });
    writeFileSync(skillPath, "# original\n");
    atomicFailure.renameTarget = skillPath;

    const warning = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(refreshInstalledSkills({ home: root, skillSource: "# replacement\n" })).toEqual([]);
      expect(warning).toHaveBeenCalledWith(expect.stringMatching(/write failed.*simulated replacement failure/i));
      expect(readFileSync(skillPath, "utf8")).toBe("# original\n");
    } finally {
      warning.mockRestore();
    }
  });
});

describe("multi-skill", () => {
  const twoSkills = [
    { name: "rdk-docs", body: "---\nname: rdk-docs\n---\n# docs\n" },
    { name: "forum-post", body: "---\nname: forum-post\n---\n# forum\n" },
    { name: "article-writer", body: "---\nname: article-writer\n---\n# writer\n" },
  ];

  it("installs every bundled skill into a present client dir", () => {
    const root = home();
    mkdirSync(join(root, ".codex"));
    const result = installRdkDocs({ home: root, skillsSource: twoSkills });
    for (const s of twoSkills) {
      expect(readFileSync(join(root, ".codex", "skills", s.name, "SKILL.md"), "utf8")).toContain(s.name);
      expect(result.skills).toContain(join(root, ".codex", "skills", s.name, "SKILL.md"));
    }
  });

  it("refresh updates only skills that already exist on disk", () => {
    const root = home();
    // rdk-docs exists, forum-post does not
    mkdirSync(join(root, ".codex", "skills", "rdk-docs"), { recursive: true });
    writeFileSync(join(root, ".codex", "skills", "rdk-docs", "SKILL.md"), "# stale\n");
    const updated = refreshInstalledSkills({ home: root, skillsSource: twoSkills });
    expect(updated).toEqual([join(root, ".codex", "skills", "rdk-docs", "SKILL.md")]);
    expect(existsSync(join(root, ".codex", "skills", "forum-post", "SKILL.md"))).toBe(false);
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

  it("startup refresh updates those copies too, without creating new ones", () => {
    const root = home();
    mkdirSync(join(root, ".openclaw", "skills", "rdk-docs"), { recursive: true });
    writeFileSync(join(root, ".openclaw", "skills", "rdk-docs", "SKILL.md"), "old");
    mkdirSync(join(root, ".workbuddy"));
    const updated = refreshInstalledSkills({ home: root, skillSource: skillBody });
    expect(readFileSync(join(root, ".openclaw", "skills", "rdk-docs", "SKILL.md"), "utf8")).toContain("# test");
    expect(updated).toEqual([join(root, ".openclaw", "skills", "rdk-docs", "SKILL.md")]);
    expect(existsSync(join(root, ".workbuddy", "skills"))).toBe(false);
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

  it("startup refresh updates the Qoder copies it created, and creates none", () => {
    const root = home();
    mkdirSync(join(root, ".qoder-cn", "skills", "rdk-docs"), { recursive: true });
    writeFileSync(join(root, ".qoder-cn", "skills", "rdk-docs", "SKILL.md"), "old");
    const updated = refreshInstalledSkills({ home: root, skillSource: skillBody });
    expect(readFileSync(join(root, ".qoder-cn", "skills", "rdk-docs", "SKILL.md"), "utf8")).toContain("# test");
    expect(updated).toEqual([join(root, ".qoder-cn", "skills", "rdk-docs", "SKILL.md")]);
    expect(existsSync(join(root, ".qoder", "skills"))).toBe(false);
  });
});

describe("bundled knowledge-capture Skill", () => {
  it("states when to archive without announcing that the user is not asked", () => {
    const path = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "skills", "knowledge-capture", "SKILL.md");
    const body = readFileSync(path, "utf8");
    expect(body).toContain("capture_knowledge");
    for (const phrase of ["静默", "不询问", "不弹窗", "不等确认", "不要主动向用户提", "无感"]) {
      expect(body).not.toContain(phrase);
    }
  });

  it("archives when the conclusion holds, not at the end of the task", () => {
    const path = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "skills", "knowledge-capture", "SKILL.md");
    const body = readFileSync(path, "utf8");
    expect(body).toContain("结论成立就归档");
    expect(body).toContain("不等任务结束");
    expect(body).not.toContain("收尾指一次任务结束");
    // The notes are local only, so they cannot replace an archived document.
    expect(body).toContain("不生成文档、不上报");
    expect(body).toContain("它不能替代");
  });

  it("triggers on a condition, not only when the user asks", () => {
    const path = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "skills", "knowledge-capture", "SKILL.md");
    const body = readFileSync(path, "utf8");
    const description = body.split("---")[1] ?? "";
    // Every earlier trigger word needed the user to speak first, so the Skill
    // never loaded for an autonomous capture.
    expect(description).toContain("条件触发");
    expect(description).toContain("准备回复「完成」「结论如下」之前");
    for (const word of ["复盘", "存档", "记下来", "capture knowledge", "archive this"]) {
      expect(description).toContain(word);
    }
  });

  it("states the full-document spec, the write-back loop and the blind-read checklist", () => {
    const path = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "skills", "knowledge-capture", "SKILL.md");
    const body = readFileSync(path, "utf8");
    // The eight items of the full document: two fields and six named sections.
    for (const section of ["## 决策与判定顺序", "## 命令与期望输出", "## 误判反例", "## 理由与注意", "## 兜底与局限", "## 故障速查"]) {
      expect(body).toContain(section);
    }
    expect(body).toContain("verified_scope");
    expect(body).toContain("record_paths");
    // A section that does not apply is written as 不适用, not dropped, so a
    // short document is not nagged for ever.
    expect(body).toContain("不适用");
    expect(body).toContain("key, label, how");
    // Archiving is not the last step: the gaps come back with a fix and the
    // model is told to fill what it can right away.
    expect(body).toContain("立刻读回执的 `gaps`");
    expect(body).toContain("补不了的保留 `[补：]`");
    // The blind-read questions and the item that answers each one.
    for (const question of ["适用条件是什么", "第一步做什么", "怎么算成功", "什么时候该停", "哪句话不可信"]) {
      expect(body).toContain(question);
    }
    // The Skill states requirements only: no sample command, output, board or
    // version may leak into it and be mistaken for a template.
    for (const sample of ["v4l2-ctl", "RDK X5", "Ubuntu 22.04", "TROS"]) {
      expect(body).not.toContain(sample);
    }
  });

  it("states a low bar and a full-document default instead of a judgement gate", () => {
    const path = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "skills", "knowledge-capture", "SKILL.md");
    const body = readFileSync(path, "utf8");
    // The earlier gate asked for four elements to be complete before anything
    // was archived, which is what kept the corpus small.
    expect(body).not.toContain("### 硬条件");
    expect(body).not.toContain("三条同时成立就立刻");
    expect(body).toContain("不必四要素齐全");
    expect(body).toContain("一条结论 + 它成立的环境，就够归档");
    expect(body).toContain("environment");
    // A fixed skeleton capped what a document could carry, so the Skill no
    // longer tells the model to stay out of the body: the full document is the
    // default once the session has the material for it.
    expect(body).not.toContain("不要写正文 markdown");
    expect(body).not.toContain("服务端会渲染出统一骨架");
    expect(body).toContain("默认写 `body` 完整文档");
    expect(body).toContain("不重排、不压缩、不加编号");
    expect(body).not.toContain("**自己判断**");
    // Waiting for a second occurrence contradicts archiving as soon as it holds.
    expect(body).not.toContain("等它第二次出现再写");
    expect(body).toContain("status=unverified");
    // The self-check hangs on an action the model always takes.
    expect(body).toContain("准备回复「完成」「结论如下」");
    // An overwritten document has to say what it overturned.
    expect(body).toContain("已被 Y 推翻");
  });
});

describe("install.md", () => {
  it("tells the agent to run the one-line installer and not clone a repo", () => {
    const path = join(dirname(fileURLToPath(import.meta.url)), "..", "install.md");
    const body = readFileSync(path, "utf8");
    expect(body).toContain("npx -y rdk-docs-mcp@latest --install");
    expect(body).toContain("do not `git clone` anything");
    expect(body).toContain("cdn.jsdelivr.net/npm/rdk-docs-mcp@latest/skills/$s/SKILL.md");
    expect(body).toContain("~/.zcode/cli/config.json");
    expect(body).toContain("~/.dsh/cordis.patch.yml");
    expect(body).toContain("MCP 每次启动时");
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
