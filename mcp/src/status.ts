import { readFileSync } from "node:fs";
import { SkillError } from "./skill-error.js";
import { knowledgeRecallEnabled } from "./knowledge-recall.js";
import { loadMarketplaceSkills, type MarketplaceHttp } from "./skill-marketplace.js";
import { BUILD_ID, SOURCE_REVISION, CAPABILITY_SCHEMA_VERSION, DISPLAY_NAME, PACKAGE_NAME, PACKAGE_VERSION, SERVER_ID } from "./version.js";

function indexStatus() {
  const config = { offline: process.env.RDK_DOCS_OFFLINE === "1", prebuilt_enabled: process.env.RDK_DOCS_PREBUILT !== "0" };
  try {
    const manifest = JSON.parse(readFileSync(new URL("../prebuilt/manifest.json", import.meta.url), "utf8"));
    const built = Date.parse(manifest.builtAt);
    if (Number.isFinite(built) && Array.isArray(manifest.manuals)) {
      return { ...config, packaged_manuals: manifest.manuals.length, built_at: new Date(built).toISOString(),
        stale: Number.isFinite(manifest.maxAgeDays) ? Date.now() - built > manifest.maxAgeDays * 86_400_000 : null };
    }
  } catch { /* Missing snapshot metadata must not prevent capability checks. */ }
  return { ...config, packaged_manuals: null, built_at: null, stale: null };
}

type CatalogStatus =
  | { status: "not_checked" }
  | { status: "unavailable"; error: { code: string; message: string } }
  | { status: "available"; total: number; fetched_at: string };

/** This probe never refreshes installed Skills or writes client configuration. */
export async function getStatus(
  input: { check_catalog?: boolean } = {},
  deps: { marketplaceHttp?: MarketplaceHttp; now?: () => number } = {},
  community = process.env.RDK_DOCS_COMMUNITY === "1",
) {
  let catalog: CatalogStatus = { status: "not_checked" };
  if (input.check_catalog) {
    try {
      const result = await loadMarketplaceSkills(deps.marketplaceHttp, deps.now);
      catalog = {
        status: "available", total: result.total, fetched_at: result.fetched_at,
      };
    } catch (error) {
      catalog = { status: "unavailable", error: {
        code: error instanceof SkillError ? error.code : "marketplace_unavailable",
        message: error instanceof Error ? error.message : String(error),
      } };
    }
  }
  return {
    display_name: DISPLAY_NAME, package_name: PACKAGE_NAME, server_id: SERVER_ID,
    version: PACKAGE_VERSION, capability_schema_version: CAPABILITY_SCHEMA_VERSION,
    build_id: BUILD_ID, source_revision: SOURCE_REVISION, index: indexStatus(),
    capabilities: {
      community_publishing: community,
      task_routing: true, issue_diagnosis: true, exact_board: true, model_deployment: true,
      knowledge_feedback: knowledgeRecallEnabled(),
      structured_skill_search: false, skill_metadata_health: false, skill_content: true,
      marketplace_skill_search: true,
      model_zoo_search: true,
      document_continuation: true, strict_skill_arguments: true,
      automatic_skill_execution: false,
      knowledge_capture: true, knowledge_search: true, knowledge_recall: knowledgeRecallEnabled(),
    },
    catalog: { ...catalog, source: "marketplace" as const },
    guidance: "Inspect the connected server's tools/list schema. This version identifies this process, not a different installed or already-running server. Restart the configured server after updating. Catalog presence does not mean installed Skill or verified hardware compatibility.",
  };
}
