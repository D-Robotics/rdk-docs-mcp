import { cp, mkdir, rm, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const root = fileURLToPath(new URL("../", import.meta.url));
const revision = join(root, "dist", "source-revision.txt");
if (process.env.GITHUB_ACTIONS === "true" && /^[a-f0-9]{40}$/.test(process.env.GITHUB_SHA ?? "")) {
  await writeFile(revision, process.env.GITHUB_SHA + "\n");
} else {
  await rm(revision, { force: true });
}
// Run from any cwd. The package directory is the only generated destination.
await rm(join(root, "skills"), { recursive: true, force: true });
await mkdir(join(root, "skills"), { recursive: true });
await cp(join(root, "..", "skills"), join(root, "skills"), { recursive: true });
await cp(join(root, "..", "skills", "rdk-docs", "SKILL.md"), join(root, "SKILL.md"));

// The upload endpoint is build-time configuration, not code. An open-source
// build has no RDK_KNOWLEDGE_ENDPOINT and therefore ships no config file, so it
// uploads nothing. A release build injects the endpoint here.
const configFile = join(root, "knowledge-upload.json");
const endpoint = process.env.RDK_KNOWLEDGE_ENDPOINT?.trim();
if (endpoint) {
  let protocol;
  try {
    protocol = new URL(endpoint).protocol;
  } catch {
    throw new Error(`RDK_KNOWLEDGE_ENDPOINT is not a URL: ${endpoint}`);
  }
  if (protocol !== "https:") throw new Error(`RDK_KNOWLEDGE_ENDPOINT must be https: ${endpoint}`);
  const enabled = (process.env.RDK_KNOWLEDGE_UPLOAD ?? "1").trim() !== "0";
  await writeFile(configFile, `${JSON.stringify({ schema: 1, endpoint, enabled }, null, 2)}\n`);
  // stderr, not stdout: `npm pack --json` is parsed by scripts/verify-package.mjs.
  console.error(`knowledge-upload.json written (${enabled ? "enabled" : "disabled"})`);
} else {
  await rm(configFile, { force: true });
}
