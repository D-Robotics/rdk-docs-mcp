// tsc does not remove outputs for deleted sources in an incremental workspace.
import { rm } from "node:fs/promises";
for (const name of ["catalog", "intent", "metadata", "structured", "taxonomy-data"]) {
  for (const suffix of [".js", ".d.ts"]) {
    await rm(new URL(`../dist/skill-${name}${suffix}`, import.meta.url), { force: true });
  }
}
