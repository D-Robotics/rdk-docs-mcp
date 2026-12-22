import { z } from "zod";
import { sliceContent } from "./content-window.js";
import { fetchSkillText, MAX_SKILL_BYTES } from "./skill-content.js";
import { SkillError } from "./skill-catalog.js";
import { buildMatcher, skillQueryTokens } from "./skill-search.js";
import { exactBoards, withoutBoards, type ExactBoard } from "./products.js";

/**
 * D-Robotics community Skill marketplace (https://developer.d-robotics.cc/marketplace).
 *
 * This is a different catalog from the D-Robotics/rdk-skills GitHub index:
 * entries are community submissions reviewed for distribution, carry a
 * numeric skillId, and are delivered as a ZIP rather than through the GitHub
 * installer. The read endpoints below are the public ones the marketplace
 * page itself calls; list/detail/file reads need no account.
 *
 * Everything returned here is a candidate, not an installed skill and not
 * evidence of compatibility or safety.
 */

export const MARKETPLACE_ORIGIN = "https://developer.d-robotics.cc";
export const MARKETPLACE_API = `${MARKETPLACE_ORIGIN}/api/skills`;
export const MARKETPLACE_PAGE_SIZE = 100;
const MAX_PAGES = 20;

export type MarketplaceHttp = (url: string) => Promise<string>;

function fetchMarketplaceText(url: string): Promise<string> {
  if (process.env.RDK_DOCS_OFFLINE === "1") throw new Error("Marketplace network access is disabled by RDK_DOCS_OFFLINE");
  return fetchSkillText(url, new URL(url).pathname.endsWith("/file") ? "text/plain" : "application/json");
}

export type MarketplaceSkill = {
  skillId: number;
  displayName: string;
  description: string;
  category: string;
  developerSignature: string;
  downloadCount: number;
  createdAt?: string;
  updatedAt?: string;
  iconUrl?: string;
};

export type MarketplaceCatalog = {
  items: MarketplaceSkill[];
  total: number;
  /** Time the public list was successfully read, not its publication timestamp. */
  fetched_at: string;
};

export type MarketplaceSkillDetail = {
  skillId: number;
  displayName: string;
  description: string;
  category: string;
  developerSignature: string;
  contactEmail?: string;
  downloadCount: number;
  version: string;
  updatedAt?: string;
  riskNotice?: string;
  author?: { communityUserId?: string; username?: string; avatarUrl?: string | null };
};

const listItemSchema = z
  .object({
    skillId: z.number().int().positive(),
    displayName: z.string().min(1),
    description: z.string().catch(""),
    category: z.string().catch(""),
    developerSignature: z.string().catch(""),
    downloadCount: z.number().int().nonnegative().catch(0),
    createdAt: z.string().optional(),
    updatedAt: z.string().optional(),
    iconUrl: z.string().optional(),
  })
  .passthrough();

const listPageSchema = z
  .object({
    success: z.literal(true),
    data: z
      .object({
        items: z.array(listItemSchema),
        total: z.number().int().nonnegative(),
        page: z.number().int().positive().optional(),
        pageSize: z.number().int().positive().optional(),
        totalPages: z.number().int().nonnegative().optional(),
      })
      .passthrough(),
  })
  .passthrough();

const detailSchema = z
  .object({
    success: z.literal(true),
    data: z
      .object({
        skillId: z.number().int().positive().optional(),
        displayName: z.string().min(1),
        description: z.string().catch(""),
        category: z.string().catch(""),
        developerSignature: z.string().catch(""),
        contactEmail: z.string().optional(),
        downloadCount: z.number().int().nonnegative().catch(0),
        version: z.string().min(1),
        updatedAt: z.string().optional(),
        riskNotice: z.string().optional(),
        author: z
          .object({
            communityUserId: z.string().optional(),
            username: z.string().optional(),
            avatarUrl: z.string().nullable().optional(),
          })
          .passthrough()
          .optional(),
      })
      .passthrough(),
  })
  .passthrough();

function unavailable(what: string, error: unknown): SkillError {
  return new SkillError("marketplace_unavailable", `marketplace ${what}: ${error instanceof Error ? error.message : String(error)}`);
}

function parseJson(raw: string, what: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    throw new SkillError("marketplace_unavailable", `marketplace ${what} response was not JSON`);
  }
}

function describeZod(error: z.ZodError): string {
  const first = error.issues[0];
  return first ? `${first.path.join(".") || "response"}: ${first.message}` : "invalid shape";
}

export function marketplaceSkillPageUrl(skillId: number): string {
  return `${MARKETPLACE_ORIGIN}/skills/${skillId}`;
}

export function marketplaceSkillDownloadUrl(skillId: number, version: string): string {
  return `${MARKETPLACE_API}/${skillId}/download?version=${encodeURIComponent(version)}`;
}

export function marketplaceSkillFileUrl(skillId: number, version: string): string {
  return `${MARKETPLACE_API}/${skillId}/file?version=${encodeURIComponent(version)}&path=SKILL.md`;
}

/**
 * Load every marketplace entry (currently ~100, two 100-per-page requests).
 * The list endpoint's only text filter is displayName, so callers rank the
 * fetched rows locally against the full description.
 */
type MarketplacePageData = z.infer<typeof listPageSchema>["data"];

async function fetchMarketplaceListPage(page: number, http: MarketplaceHttp): Promise<MarketplacePageData> {
  const url = `${MARKETPLACE_API}?page=${page}&pageSize=${MARKETPLACE_PAGE_SIZE}&sortField=createdAt&sortDirection=DESC`;
  let raw: string;
  try {
    raw = await http(url);
  } catch (error) {
    throw unavailable(`list request failed (${url})`, error);
  }
  const parsed = listPageSchema.safeParse(parseJson(raw, "list"));
  if (!parsed.success) {
    throw new SkillError("marketplace_unavailable", `unexpected marketplace list response (${describeZod(parsed.error)})`);
  }
  return parsed.data.data;
}

/**
 * Load every marketplace entry (currently ~100: one 100-per-page request and
 * a second page whose totalPages the first response announces). Pages after
 * the first are fetched in parallel; the list endpoint's only text filter is
 * displayName, so callers rank the fetched rows locally against the full
 * description. Explicit queries use the current public listing, not a local snapshot.
 *
 * A partial read is a failure rather than a silently truncated catalog: the
 * result is only returned when every advertised entry was received.
 */
export async function loadMarketplaceSkills(
  http: MarketplaceHttp = fetchMarketplaceText,
  now: () => number = Date.now,
): Promise<MarketplaceCatalog> {
  const first = await fetchMarketplaceListPage(1, http);
  const total = first.total;
  const totalPages =
    first.totalPages && first.totalPages > 0
      ? first.totalPages
      : Math.max(1, Math.ceil(total / MARKETPLACE_PAGE_SIZE));
  const pages: MarketplacePageData[] = [first];
  if (totalPages > 1) {
    const wanted = Math.min(totalPages, MAX_PAGES);
    const rest = await Promise.all(
      Array.from({ length: wanted - 1 }, (_, index) => fetchMarketplaceListPage(index + 2, http)),
    );
    pages.push(...rest);
  }

  const seen = new Map<number, MarketplaceSkill>();
  for (const page of pages) {
    for (const item of page.items) {
      if (!seen.has(item.skillId)) seen.set(item.skillId, item);
    }
  }
  if (seen.size < total) {
    throw new SkillError(
      "marketplace_unavailable",
      `marketplace list incomplete: loaded ${seen.size} of ${total} entries (${totalPages} advertised pages)`,
    );
  }
  return { items: [...seen.values()], total, fetched_at: new Date(now()).toISOString() };
}

export async function getMarketplaceSkillDetail(
  skillId: number,
  http: MarketplaceHttp = fetchMarketplaceText,
): Promise<MarketplaceSkillDetail> {
  const url = `${MARKETPLACE_API}/${skillId}`;
  let raw: string;
  try {
    raw = await http(url);
  } catch (error) {
    throw unavailable(`detail request failed (${url})`, error);
  }
  const parsed = detailSchema.safeParse(parseJson(raw, "detail"));
  if (!parsed.success) {
    throw new SkillError("marketplace_unavailable", `unexpected marketplace detail response (${describeZod(parsed.error)})`);
  }
  const data = parsed.data.data;
  if (data.skillId !== undefined && data.skillId !== skillId) {
    throw new SkillError("marketplace_unavailable", "Marketplace detail returned a different skill ID");
  }
  return {
    ...data,
    skillId: data.skillId ?? skillId,
    downloadCount: data.downloadCount ?? 0,
  };
}

/** Fetch the marketplace's SKILL.md for a version; the file endpoint is plain text. */
export async function fetchMarketplaceSkillMarkdown(
  skillId: number,
  version: string,
  http: MarketplaceHttp = fetchMarketplaceText,
): Promise<string> {
  const url = marketplaceSkillFileUrl(skillId, version);
  let body: string;
  try {
    body = await http(url);
  } catch (error) {
    throw unavailable(`SKILL.md request failed (${url})`, error);
  }
  if (!body.trim()) throw new SkillError("marketplace_unavailable", "marketplace SKILL.md was empty");
  if (Buffer.byteLength(body, "utf8") > MAX_SKILL_BYTES) {
    throw new SkillError("marketplace_unavailable", "marketplace SKILL.md exceeds the 1 MiB limit");
  }
  return body;
}

export type MarketplaceContentInput = {
  max_chars?: number;
  offset?: number;
  expected_content_hash?: string;
};

/**
 * Same bounded-window contract as the GitHub catalog reader, but the source is
 * the marketplace file endpoint for the resolved version. Continuation errors
 * are invalid_input (not "unavailable"), matching readSkillContent.
 */
export async function readMarketplaceSkillContent(
  detail: Pick<MarketplaceSkillDetail, "skillId" | "version">,
  input: MarketplaceContentInput,
  http: MarketplaceHttp = fetchMarketplaceText,
) {
  const offset = input.offset ?? 0;
  const maxChars = input.max_chars ?? 16000;
  if (!Number.isInteger(offset) || offset < 0 || !Number.isInteger(maxChars) || maxChars < 1000 || maxChars > 40000) {
    throw new SkillError("invalid_input", "Invalid Skill content offset or max_chars (1000–40000)");
  }
  if ((offset > 0 && !input.expected_content_hash) || (input.expected_content_hash !== undefined && !/^[a-f0-9]{64}$/.test(input.expected_content_hash))) {
    throw new SkillError("invalid_input", "Continuation requires the preceding content_hash");
  }
  const source_url = marketplaceSkillFileUrl(detail.skillId, detail.version);
  let body: string;
  try {
    body = await fetchMarketplaceSkillMarkdown(detail.skillId, detail.version, http);
  } catch (error) {
    return {
      status: "unavailable" as const,
      source_url,
      marketplace_skill_id: detail.skillId,
      version: detail.version,
      error: { code: "content_unavailable", message: error instanceof Error ? error.message : String(error) },
    };
  }
  let window: ReturnType<typeof sliceContent>;
  try {
    window = sliceContent(body, { offset, maxChars, expectedContentHash: input.expected_content_hash });
  } catch (error) {
    throw new SkillError("invalid_input", error instanceof Error ? error.message : String(error));
  }
  const { text, ...position } = window;
  return {
    status: "available" as const,
    source_url,
    marketplace_skill_id: detail.skillId,
    version: detail.version,
    markdown: text,
    ...position,
    evidence_note:
      "Marketplace SKILL.md for the shown version; community-submitted and not an official compatibility or safety claim. Referenced files are not fetched automatically.",
  };
}

export type MarketplaceMatch = {
  source: "marketplace";
  platform_scope: "matched-board" | "unknown" | "unconstrained";
  mentioned_boards: ExactBoard[];
  skill_id: number;
  name: string;
  display_name: string;
  description: string;
  category: string;
  developer_signature: string;
  download_count: number;
  updated_at?: string;
  source_url: string;
  score: number;
  matched_terms: string[];
  match_reason: string;
};

export type MarketplaceSearchOutcome = {
  matches: MarketplaceMatch[];
  guidance: string;
  guidance_kind: "default" | "no_match" | "invalid_input" | "platform_conflict";
};

export const MARKETPLACE_GUIDANCE =
  "Community Skill marketplace matches (developer.d-robotics.cc/marketplace); these are community submissions reviewed for distribution, " +
  "not the GitHub rdk-skills catalog and not an official endorsement. Confirm the exact record with get_skill({source:\"marketplace\", skill_id}) " +
  "before recommending. Board mentions are text evidence only. Verify prerequisites and install only when explicitly requested.";

export const MARKETPLACE_NO_MATCH_GUIDANCE =
  "No marketplace Skill matched. Do not invent a Skill name, skill_id, or install URL; fall back to official docs where applicable.";

export const MARKETPLACE_INVALID_INPUT_GUIDANCE =
  "The query has no usable search terms (only punctuation, numbers, or filler words). Do not recommend any Skill from this input; ask the user to rephrase with the concrete task or board model.";

// The public marketplace has no structured platform metadata. A target in the
// name is stronger than incidental references to other boards in prose.
function platformEvidence(name: string, description: string, target?: ExactBoard) {
  const named = exactBoards(name);
  const mentioned = [...new Set([...named, ...exactBoards(description)])];
  if (!target) return { platform_scope: "unconstrained" as const, mentioned_boards: mentioned };
  if ((named.length && !named.includes(target)) || (mentioned.length && !mentioned.includes(target))) return;
  for (const clause of description.split(/[，,。；;！?？\n]|(?:\.\s+)|\bbut\b|但/)) {
    if (/(?:不支持|不适用|不兼容|不用于|排除|\b(?:not\s+(?:for|supports?|supported|compatible|available)|unsupported|except|excludes?|incompatible)\b)/i.test(clause)
      && exactBoards(clause).includes(target)) return;
    const afterNot = clause.match(/\bnot\s+(.+)/i);
    if (afterNot && exactBoards(afterNot[1]).includes(target)) return;
  }
  return { platform_scope: mentioned.length ? "matched-board" as const : "unknown" as const, mentioned_boards: mentioned };
}

export function marketplaceConflict(query: string, board?: ExactBoard): MarketplaceSearchOutcome | undefined {
  const requested = exactBoards(query);
  if (requested.length > 1 || (board && requested.length && !requested.includes(board))) {
    return { matches: [], guidance_kind: "platform_conflict", guidance: "Search for one exact board at a time. Resolve conflicting board names before selecting a Skill." };
  }
}

const genericTask = /^(?:bring-?up|bring|up|install|deploy|setup|skills?|接入|部署|安装|配置|技能)$/;

/** Match the task separately, allowing a board-only browse only when no task was supplied. */
export function searchMarketplaceSkills(
  items: readonly MarketplaceSkill[],
  query: string,
  limit = 5,
  board?: ExactBoard,
): MarketplaceSearchOutcome {
  const conflict = marketplaceConflict(query, board);
  if (conflict) return conflict;
  const requested = exactBoards(query);
  const target = board ?? requested[0];
  const task = withoutBoards(query);
  const browse = requested.length === 1 && !task;
  const tokens = browse ? requested : skillQueryTokens(task).filter(token => token !== "rdk");
  const camera = /相机|摄像头|摄像机|\bcameras?\b/i.test(task);
  const hasTopic = tokens.some(t => !genericTask.test(t));
  if (tokens.length === 0) {
    return { matches: [], guidance: MARKETPLACE_INVALID_INPUT_GUIDANCE, guidance_kind: "invalid_input" };
  }
  const loweredQuery = query.trim().toLowerCase();
  const max = Math.min(Math.max(limit, 1), 20);
  const scored: MarketplaceMatch[] = [];
  const matchers = tokens.map(buildMatcher);

  for (const item of items) {
    const name = item.displayName.toLowerCase();
    const description = item.description.toLowerCase();
    const scope = platformEvidence(name, description, target);
    if (!scope || (browse && scope.platform_scope !== "matched-board")) continue;
    const exact = name === loweredQuery;
    let score = exact ? 1000 : 0;
    const nameTerms: string[] = [];
    const descriptionTerms: string[] = [];
    for (const matcher of matchers) {
      if (matcher.test(name)) nameTerms.push(matcher.token);
      else if (matcher.test(description)) descriptionTerms.push(matcher.token);
    }
    // A synonym is a fallback, never extra votes for the same concept.
    if (![...nameTerms, ...descriptionTerms].some(t => !hasTopic || !genericTask.test(t))) {
      if (browse) descriptionTerms.push(requested[0]);
      else if (camera) {
        const alias = /相机|摄像头|摄像机|camera/.exec(name + " " + description);
        if (!alias) continue;
        descriptionTerms.push(alias[0]);
      } else continue;
    }
    const matchedTerms = [...new Set([...nameTerms, ...descriptionTerms])];
    if (matchedTerms.length === 0) continue;
    score += nameTerms.length * 12 + descriptionTerms.length * 2 + Math.round((matchedTerms.length / tokens.length) * 10);
    const reasonParts: string[] = [];
    if (exact) reasonParts.push("exact name match");
    if (nameTerms.length > 0) reasonParts.push(`name matched: ${nameTerms.join(", ")}`);
    if (descriptionTerms.length > 0) reasonParts.push(`description matched: ${descriptionTerms.join(", ")}`);
    scored.push({
      source: "marketplace",
      ...scope,
      skill_id: item.skillId,
      name: item.displayName,
      display_name: item.displayName,
      description: item.description,
      category: item.category,
      developer_signature: item.developerSignature,
      download_count: item.downloadCount,
      ...(item.updatedAt ? { updated_at: item.updatedAt } : {}),
      source_url: marketplaceSkillPageUrl(item.skillId),
      score,
      matched_terms: matchedTerms,
      match_reason: reasonParts.join("; ") || "keyword match",
    });
  }

  scored.sort(
    (a, b) =>
      Number(b.name.toLowerCase() === loweredQuery) - Number(a.name.toLowerCase() === loweredQuery) ||
      Number(b.platform_scope === "matched-board") - Number(a.platform_scope === "matched-board") ||
      b.score - a.score ||
      b.download_count - a.download_count ||
      a.name.localeCompare(b.name),
  );
  const matches = scored.slice(0, max);
  return {
    matches,
    guidance: matches.length > 0 ? MARKETPLACE_GUIDANCE : MARKETPLACE_NO_MATCH_GUIDANCE,
    guidance_kind: matches.length > 0 ? "default" : "no_match",
  };
}
