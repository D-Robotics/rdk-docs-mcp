import type { ExactBoard } from "./products.js";
import { SkillError } from "./skill-error.js";
import {
  getMarketplaceSkillDetail,
  loadMarketplaceSkills,
  marketplaceConflict,
  marketplaceSkillDownloadUrl,
  marketplaceSkillPageUrl,
  readMarketplaceSkillContent,
  searchMarketplaceSkills,
  type MarketplaceContentInput,
  type MarketplaceHttp,
  type MarketplaceSearchOutcome,
  type MarketplaceSkillDetail,
} from "./skill-marketplace.js";

export type SkillServiceDeps = {
  marketplaceHttp?: MarketplaceHttp;
  now?: () => number;
};

export type SkillSearchInput = {
  source?: "marketplace";
  query: string;
  board?: ExactBoard;
  limit?: number;
};

export type SearchSkillsOutput = {
  source: "marketplace";
  marketplace_matches: MarketplaceSearchOutcome["matches"];
  marketplace_total?: number;
  marketplace_fetched_at?: string;
  guidance: string;
  guidance_kind: MarketplaceSearchOutcome["guidance_kind"];
};

export type GetSkillInput = MarketplaceContentInput & {
  source?: "marketplace";
  name?: string;
  skill_id?: number;
  include_content?: boolean;
};

export type GetSkillOutput = {
  source: "marketplace";
  skill_id: number;
  name: string;
  display_name: string;
  description: string;
  source_url: string;
  fetched_at: string;
  warnings: string[];
  installation: ReturnType<typeof marketplaceInstallation>;
  category: string;
  developer_signature: string;
  download_count: number;
  updated_at?: string;
  version: string;
  risk_notice?: string;
  author?: string;
  content?: Awaited<ReturnType<typeof readMarketplaceSkillContent>>;
};

function requireMarketplace(source: string | undefined): void {
  if (source !== undefined && source !== "marketplace") {
    throw new SkillError("invalid_input", "source must be 'marketplace'");
  }
}

export async function searchSkills(input: SkillSearchInput, deps: SkillServiceDeps = {}): Promise<SearchSkillsOutput> {
  const { source, query: rawQuery, board, limit, ...unknown } = input;
  requireMarketplace(source);
  if (Object.keys(unknown).length) throw new SkillError("invalid_input", "Only query, board, limit and source are supported");
  const query = rawQuery.trim();
  if (!query || query.length > 500) throw new SkillError("invalid_input", "query must contain 1 to 500 characters");
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 20)) {
    throw new SkillError("invalid_input", "limit must be an integer between 1 and 20");
  }

  const conflict = marketplaceConflict(query, board);
  if (conflict) {
    return {
      source: "marketplace", marketplace_matches: [],
      guidance: conflict.guidance, guidance_kind: conflict.guidance_kind,
    };
  }
  const listing = await loadMarketplaceSkills(deps.marketplaceHttp, deps.now);
  const outcome = searchMarketplaceSkills(listing.items, query, limit, board);
  return {
    source: "marketplace",
    marketplace_matches: outcome.matches,
    marketplace_total: listing.total,
    marketplace_fetched_at: listing.fetched_at,
    guidance: outcome.guidance,
    guidance_kind: outcome.guidance_kind,
  };
}

function marketplaceInstallation(detail: MarketplaceSkillDetail) {
  return {
    type: "marketplace_zip" as const,
    skill_id: detail.skillId,
    version: detail.version,
    page_url: marketplaceSkillPageUrl(detail.skillId),
    download_url: marketplaceSkillDownloadUrl(detail.skillId, detail.version),
    requires_user_request: true as const,
    note:
      "Inspect the versioned SKILL.md and any pack prerequisites first. " +
      "For a workspace-pack member, follow the documented pack installation. " +
      "Install only when explicitly requested. Marketplace review does not establish safety or compatibility.",
  };
}

async function resolveSkillId(input: GetSkillInput, deps: SkillServiceDeps): Promise<number> {
  if (input.skill_id !== undefined) {
    if (!Number.isSafeInteger(input.skill_id) || input.skill_id < 1 || input.name !== undefined) {
      throw new SkillError("invalid_input", "Pass either a positive integer skill_id or a marketplace name, not both");
    }
    return input.skill_id;
  }
  const name = input.name?.trim();
  if (!name) throw new SkillError("invalid_input", "Pass a skill_id or a non-empty marketplace name");
  const listing = await loadMarketplaceSkills(deps.marketplaceHttp, deps.now);
  const records = listing.items.filter(candidate => candidate.displayName === name);
  if (records.length > 1) throw new SkillError("invalid_input", "Ambiguous marketplace name; use the selected skill_id from search_skills");
  if (!records[0]) throw new SkillError("unknown_skill", `Unknown marketplace skill ${JSON.stringify(name)}; find its skill_id with search_skills`);
  return records[0].skillId;
}

export async function getSkillDetail(input: GetSkillInput, deps: SkillServiceDeps = {}): Promise<GetSkillOutput> {
  requireMarketplace(input.source);
  if (!input.include_content && (input.offset !== undefined || input.max_chars !== undefined || input.expected_content_hash !== undefined)) {
    throw new SkillError("invalid_input", "Content parameters require include_content=true");
  }
  const id = await resolveSkillId(input, deps);
  const detail = await getMarketplaceSkillDetail(id, deps.marketplaceHttp);
  const content = input.include_content ? await readMarketplaceSkillContent(detail, input, deps.marketplaceHttp) : undefined;
  return {
    source: "marketplace",
    ...(content ? { content } : {}),
    name: detail.displayName,
    display_name: detail.displayName,
    description: detail.description,
    source_url: marketplaceSkillPageUrl(detail.skillId),
    fetched_at: new Date((deps.now ?? Date.now)()).toISOString(),
    warnings:
      content?.status === "unavailable"
        ? ["content_unavailable: marketplace summary is available but SKILL.md source was not verified"]
        : [],
    installation: marketplaceInstallation(detail),
    skill_id: detail.skillId,
    category: detail.category,
    developer_signature: detail.developerSignature,
    download_count: detail.downloadCount,
    ...(detail.updatedAt ? { updated_at: detail.updatedAt } : {}),
    version: detail.version,
    ...(detail.riskNotice ? { risk_notice: detail.riskNotice } : {}),
    ...(detail.author?.username ? { author: detail.author.username } : {}),
  };
}
