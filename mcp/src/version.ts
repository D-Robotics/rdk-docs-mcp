import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const DISPLAY_NAME = "RDK Docs";
export const PACKAGE_NAME = "rdk-docs-mcp";
export const SERVER_ID = "rdk-docs";
export const CAPABILITY_SCHEMA_VERSION = 1;

/** Read the installed manifest, so source, packed artifact and diagnostics agree. */
export const PACKAGE_VERSION: string = (() => {
  const manifest = JSON.parse(readFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), "utf8"));
  if (typeof manifest.version !== "string") throw new Error("Package version is missing");
  return manifest.version;
})();

// Snapshot at startup so an older process cannot start reporting an updated
// build after the installation directory is replaced. Never inspect the user's Git repository.
export const BUILD_ID = (() => {
  const root = new URL(".", import.meta.url);
  const ext = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
  const digest = createHash("sha256").update(PACKAGE_VERSION);
  for (const file of readdirSync(root).sort()) {
    if (file.endsWith(ext) && !file.endsWith(".test.ts") && !file.endsWith(".d.ts")) {
      digest.update(file).update("\0").update(readFileSync(new URL(file, root))).update("\0");
    }
  }
  return digest.digest("hex").slice(0,16);
})();

export const SOURCE_REVISION = (() => {
  try {
    const value = readFileSync(new URL("./source-revision.txt", import.meta.url), "utf8").trim();
    if (/^[a-f0-9]{40}$/.test(value)) return value;
  } catch { /* Local builds can have unpublished changes. */ }
  return null;
})();
