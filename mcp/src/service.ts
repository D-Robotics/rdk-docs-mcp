import { docInManual, listManuals, origin, resolveManual, type Manual } from "./catalog.js";
import { exactBoards, mentionedBoards, urlLooksLikeBoard, withoutBoards, type BoardId } from "./products.js";
import { compactDocusaurusIndex } from "./docusaurus.js";
import { dedupeMirrorPages, fillPageBodies } from "./mirror-pages.js";
import { canonicalizeDocUrl } from "./doc-urls.js";
import { htmlToMarkdown, isDocusaurusShell, resolveDocUrl } from "./fetch-page.js";
import { FORUM_ID, getForumTopic, isForumRef, listForumTopics, searchForum } from "./forum.js";
import { fetchText, type HttpGet } from "./http.js";
import { pageUrl } from "./link-check.js";
import { findRspressPage, isRspressShell, loadRspressDocs, normalizeDocPath } from "./rspress.js";
import { contextBoards, manualMatchesBoards, markPackagedIndex, primeIndex } from "./bm25.js";
import { applyOfficialPath, matchOfficialPath, searchGuidance } from "./routes.js";
import { focusQuery } from "./query-focus.js";
import { fusePageHits, groupHits, matchQuality, normalizeAltQueries, searchManuals } from "./search.js";
import { formatOmittedSections, imageNotes, packRelevantSections, RELEVANT_SECTION_CAP, selectSection } from "./sections.js";

/** Best-matching section(s) when the caller names a query, section, or anchor. */
const FOCUSED_SECTION_CAP = 2_000;
import { compactSphinxIndex } from "./sphinx.js";
import {
  indexNotes,
  noteIndex,
  prebuiltEnabled,
  readPrebuiltSnapshot,
  recallIndex,
  rememberIndex,
  snapshotBuiltAtText,
} from "./index-store.js";
import { sliceContent } from "./content-window.js";
import type { PageResult, PageContentSource, BoardGroup, IndexedDoc, SearchHit } from "./types.js";

export type SearchSource = "docs" | "forum" | "all";

export type SearchInput = {
  query: string;
  manual?: string;
  source?: SearchSource;
  limit?: number;
  /** Board the agent is on. Used when the query itself does not name one. */
  board?: BoardId;
  /**
   * Up to 3 extra queries in documentation wording. Merged with `query` by page.
   * Ignored when empty, so a caller that omits them gets the single-query result.
   */
  altQueries?: string[];
  /** Optional interactive budget per manual. Background refresh continues independently. */
  indexTimeoutMs?: number;
};

export type TocInput = {
  manual: string;
  query?: string;
};

export type PageInput = {
  url: string;
  maxChars?: number;
  /** Heading text to return instead of the start of the page. */
  section?: string;
  /** Find the sections that answer this query, even when they sit past the default cap. */
  query?: string;
  /**
   * Return the whole page. Omit to receive relevant sections.
   * The section cap is about 6000 characters unless maxChars is set.
   */
  full?: boolean;
  /** Explicit 0 starts an exact full-page window; omit for section selection. */
  offset?: number;
  expected_content_hash?: string;
};

/** Explicit maxChars is honored up to this. The tool schema uses the same ceiling. */
const PAGE_CHAR_LIMIT = 40_000;

function honoredChars(input: PageInput, fallback: number): number {
  const requested = input.maxChars ?? fallback;
  if (!Number.isFinite(requested) || requested <= 0) return fallback;
  return Math.min(requested, PAGE_CHAR_LIMIT);
}

/** Explicit maxChars and full win. A query or anchor otherwise stays near 2000 characters. */
function sectionBudget(input: PageInput, explicit: boolean): number {
  if (input.full) return honoredChars(input, 16_000);
  if (input.maxChars != null) return honoredChars(input, input.maxChars);
  if (explicit || input.query?.trim()) return FOCUSED_SECTION_CAP;
  return RELEVANT_SECTION_CAP;
}

function headingOffsets(markdown: string): Array<{ start: number; title: string }> {
  const found: Array<{ start: number; title: string }> = [];
  for (const match of markdown.matchAll(/^(#{1,6})\s+(.+)$/gm)) {
    const title = (match[2] ?? "").replace(/\[\]\([^)]+\)\s*$/, "").trim();
    if (title) found.push({ start: match.index ?? 0, title });
  }
  return found;
}

/** Keep maxChars of body. The omitted-section list is appended and capped, not subtracted. */
function clipMarkdown(markdown: string, maxChars: number): { markdown: string; truncated: boolean } {
  if (markdown.length <= maxChars) return { markdown, truncated: false };
  const cut = markdown.slice(0, maxChars).replace(/\s+$/, "");
  const omitted = headingOffsets(markdown)
    .filter((heading) => heading.start >= cut.length)
    .map((heading) => heading.title);
  const marker = omitted.length > 0 ? formatOmittedSections(omitted) : "…[truncated]";
  return { markdown: cut ? `${cut}\n\n${marker}` : marker, truncated: true };
}

function requireManual(idOrAlias: string): Manual {
  const manual = resolveManual(idOrAlias);
  if (!manual) {
    throw new Error(`Unknown manual: ${idOrAlias}. Call list_manuals to see valid ids.`);
  }
  return manual;
}

function resolveSource(manual?: string, source?: SearchSource): SearchSource {
  if (source === "docs" || source === "forum" || source === "all") return source;
  if (manual && isForumRef(manual)) return "forum";
  if (manual) return "docs";
  return "docs";
}

function mergeHits(docs: SearchHit[], forum: SearchHit[], limit: number): SearchHit[] {
  const picked: SearchHit[] = [];
  const seen = new Set<string>();
  const take = (hits: SearchHit[], cap: number) => {
    for (const hit of hits) {
      if (picked.length >= cap) break;
      if (seen.has(hit.url)) continue;
      seen.add(hit.url);
      picked.push(hit);
    }
  };

  if (docs.length === 0) {
    take(forum, limit);
    return picked;
  }

  const forumCap =
    forum.length === 0 ? 0 : Math.min(forum.length, Math.max(1, Math.floor(limit * 0.25)));
  take(docs, limit - forumCap);
  take(forum, picked.length + forumCap);
  take(docs, limit);
  return picked;
}

const NAMED_BOARDS = ["x3", "x5", "s100", "s600"] as const satisfies readonly BoardId[];

/**
 * When the question names one board, pages that name a different board go
 * behind pages for this board and pages that name no board. An explicit
 * board parameter is a constraint, so remove those other-board pages.
 */
function preferQueryBoard(hits: SearchHit[], query: string, constraint?: BoardId): SearchHit[] {
  const named = mentionedBoards(query);
  const board = constraint ?? (named.length === 1 ? named[0] : undefined);
  if (!board) return hits;
  const fits = (hit: SearchHit) => {
    const on = NAMED_BOARDS.filter((id) => urlLooksLikeBoard(hit.url, id) || urlLooksLikeBoard(hit.title, id));
    return on.length === 0 || on.includes(board);
  };
  const compatible = hits.filter(fits);
  if (constraint || compatible.length === 0 || compatible.length === hits.length) return compatible;
  return [...compatible, ...hits.filter((hit) => !fits(hit))];
}

function hasProse(markdown: string): boolean {
  return markdown
    .replace(/^\s*#{1,6}\s+.*$/gm, "")
    .replace(/!?\[[^\]]*\]\([^)]*\)/g, "")
    .trim().length > 0;
}

/** Promote a reviewed page only when the loaded index already contains it. */
function indexedOfficialPath(query: string, manual: string | undefined, corpora: IndexedDoc[][]) {
  const path = matchOfficialPath(query, manual);
  if (!path) return undefined;
  const wanted = pageUrl(path.url);
  return corpora.some((docs) => docs.some((doc) => pageUrl(doc.url) === wanted)) ? path : undefined;
}

/** Hardware comparisons need an independent source for each board. Leave
 * topic-specific comparisons to ranking (e.g. X3 vs X5 camera drivers). */
function comparisonStarts(query: string, boards: BoardId[], manual: string | undefined, corpora: IndexedDoc[][]): SearchHit[] {
  if (boards.length < 2) return [];
  const topic = withoutBoards(query)
    .replace(/\b(?:compare|versus|vs|with|and|difference[s]?|between|hardware|specs?)\b/gi, "")
    .replace(/请问|帮我|一下|对比|比较|区别|不同|差异|差很多|差多少|怎么选|选哪个|硬件|参数|规格|算力|性能|什么|哪些|这两款|[和跟与的有何吗呢]/g, "");
  if (/[a-z0-9\u4e00-\u9fff]/i.test(topic)) return [];
  return boards.flatMap(board => {
    const path = indexedOfficialPath(`${board} 硬件简介`, manual, corpora);
    return path ? applyOfficialPath([], path, 1).map(hit => ({ ...hit, board })) : [];
  });
}

function extraManualsForQuery(manual: Manual, query: string): Manual[] {
  if (!/烧录|镜像|xburn/i.test(query)) return [];
  if (manual.id !== "rdk-s") return [];
  return ["xburn", "rdk-studio"]
    .map((id) => resolveManual(id))
    .filter((item): item is Manual => Boolean(item));
}

function manualsForSearch(manual?: string, query = ""): { targets: Manual[]; warnings: string[] } {
  if (manual && isForumRef(manual)) {
    return { targets: [], warnings: [] };
  }
  if (!manual) {
    const searchable = listManuals().filter((item) => item.searchable);
    const missing = listManuals().filter((item) => !item.searchable).map((item) => item.id);
    const warnings =
      missing.length > 0
        ? [`No public search index for: ${missing.join(", ")}. Use list_toc + get_page on their homeUrl.`]
        : [];
    return { targets: searchable, warnings };
  }
  const target = requireManual(manual);
  if (!target.searchable) {
    return {
      targets: [],
      warnings: [
        `${target.id} has no public search index. Open ${target.homeUrl} with get_page, or list_toc if a sidebar can be extracted later.`,
      ],
    };
  }
  const extras = extraManualsForQuery(target, query);
  return { targets: [target, ...extras], warnings: [] };
}

const inFlight = new WeakMap<HttpGet, Map<string, Promise<IndexedDoc[]>>>();

async function loadIndex(manual: Manual, http: HttpGet): Promise<IndexedDoc[]> {
  const cached = recallIndex(http, manual.id);
  if (cached) return cached;
  // Share each pending load with warm-up, without waiting for other manuals.
  const pending = inFlight.get(http) ?? new Map<string, Promise<IndexedDoc[]>>();
  inFlight.set(http, pending);
  const current = pending.get(manual.id);
  if (current) return current;
  const read = readIndex(manual, http).finally(() => pending.delete(manual.id));
  pending.set(manual.id, read);
  return read;
}

async function readIndex(manual: Manual, http: HttpGet): Promise<IndexedDoc[]> {
  // 线上索引是唯一真源：包内快照只在线上取不到时兜底，否则站点更新要等下一次发包才看得到。
  // 例外是 expandBodies 的手册——正文是构建期逐页抓的，实时索引里没有，只能继续用快照。
  const offline = http === fetchText && process.env.RDK_DOCS_OFFLINE === "1";
  if (prebuiltEnabled(http) && (offline || manual.expandBodies)) {
    const snapshot = readPrebuiltSnapshot(manual.id);
    if (snapshot) {
      if (offline) noteIndex(snapshot.docs, `Offline: using packaged snapshot (${snapshotBuiltAtText(snapshot.builtAt)}).`);
      markPackagedIndex(snapshot.docs);
      rememberIndex(http, manual.id, snapshot.docs);
      return snapshot.docs;
    }
    if (offline) throw new Error("Offline: missing or invalid packaged snapshot");
  }

  try {
    const live = await loadIndexFromOrigin(manual, http);
    rememberIndex(http, manual.id, live);
    return live;
  } catch (error) {
    const snapshot = prebuiltEnabled(http) ? readPrebuiltSnapshot(manual.id) : undefined;
    if (!snapshot) throw error;
    markPackagedIndex(snapshot.docs);
    rememberIndex(http, manual.id, snapshot.docs);
    const message = error instanceof Error ? error.message : String(error);
    noteIndex(
      snapshot.docs,
      `Live index for ${manual.id} failed; used the packaged snapshot (${snapshotBuiltAtText(snapshot.builtAt)}): ${message}`,
    );
    return snapshot.docs;
  }
}

export function interactiveTimeoutMs(http: HttpGet = fetchText): number | undefined {
  return prebuiltEnabled(http) && process.env.RDK_DOCS_FAIL_ON_STALE !== "1" ? 1800 : undefined;
}

async function withinBudget<T>(pending: Promise<T>, budgetMs?: number): Promise<T | undefined> {
  if (budgetMs === undefined) return pending;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      pending,
      new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), budgetMs); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function searchIndex(manual: Manual, http: HttpGet, budgetMs?: number): Promise<IndexedDoc[]> {
  const docs = await withinBudget(loadIndex(manual, http), budgetMs);
  if (docs) return docs;
  // Never cache a deadline fallback over a current or upcoming live result.
  const snapshot = prebuiltEnabled(http) ? readPrebuiltSnapshot(manual.id) : undefined;
  const reason = `timed out after ${budgetMs}ms`;
  if (!snapshot) throw new Error(reason);
  markPackagedIndex(snapshot.docs);
  noteIndex(snapshot.docs, `Live index for ${manual.id} failed; used the packaged snapshot (${snapshotBuiltAtText(snapshot.builtAt)}): ${reason}`);
  return snapshot.docs;
}

export async function loadIndexFromOrigin(
  manual: Manual,
  http: HttpGet,
  opts?: { fillBodies?: boolean },
): Promise<IndexedDoc[]> {
  if (manual.indexKind === "rspress") {
    return loadRspressDocs(manual, http);
  }
  if (!manual.indexPath) return [];
  const url = `${origin()}${manual.indexPath}`;
  const body = await http(url);
  if (manual.indexKind === "docusaurus") {
    const docs = compactDocusaurusIndex(JSON.parse(body), manual.id).filter((doc) => docInManual(manual, doc.url));
    if (!manual.expandBodies) return docs;
    const deduped = dedupeMirrorPages(docs);
    if (!opts?.fillBodies) return deduped;
    return fillPageBodies(deduped, http);
  }
  if (manual.indexKind === "sphinx") {
    return compactSphinxIndex(body, manual.id, manual.basePath);
  }
  return [];
}

let indexWarm: Promise<void> | undefined;

/** Load packaged manuals and their posting tables before the first query. */
export function warmSearchIndex(http: HttpGet = fetchText): Promise<void> {
  if (!indexWarm) indexWarm = warmSearchIndexNow(http);
  return indexWarm;
}

async function warmSearchIndexNow(http: HttpGet): Promise<void> {
  const manuals = listManuals().filter((manual) => manual.searchable);
  await Promise.all(
    manuals.map(async (manual) => {
      try {
        const docs = await loadIndex(manual, http);
        primeIndex(docs);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error(`Warm index for ${manual.id} failed: ${message}`);
      }
    }),
  );
}

export async function searchDocs(
  input: SearchInput,
  http: HttpGet,
): Promise<{
  hits: SearchHit[];
  groups: BoardGroup[];
  ambiguousBoard: boolean;
  warnings: string[];
  guidance: string;
  noGoodMatch: boolean;
  matchQuality: "good" | "weak" | "none";
  confidence: number;
}> {
  const rawQuery = input.query.trim();
  const query = focusQuery(rawQuery);
  const boardConstraint = resolveBoardConstraint(query, input.manual, input.board);
  if (!query) {
    throw new Error("query is required");
  }
  const normalizedAlts = normalizeAltQueries(query, input.altQueries);
  const altQueries = normalizedAlts.queries;
  const limit = Math.min(Math.max(input.limit ?? 8, 1), 20);
  const source = resolveSource(input.manual, input.source);
  const includeDocs = source === "docs" || source === "all";
  const includeForum = source === "forum" || source === "all";
  const warnings: string[] = [...normalizedAlts.warnings];
  const mentioned = mentionedBoards(query);
  const exact = exactBoards(query);
  if (includeDocs && exact.length > 1 && exact.length !== mentioned.length) {
    warnings.push("Comparison incomplete. Shared family pages cannot establish exact variant support. Check each board separately.");
  }
  const needsBoard = /升级|烧录|镜像|驱动|安装|系统|GPIO|PoE|WiFi|摄像头/i.test(query);
  if (needsBoard && mentioned.length === 0 && !input.manual && !boardConstraint)
    warnings.push("Board model is missing; version- or hardware-specific instructions require clarification before execution.");
  if (mentioned.length > 1 && input.manual === "rdk-x")
    warnings.push("Comparison evidence must be checked per board; do not infer a missing model's facts from another model.");

  let docHits: SearchHit[] = [];
  let searched: IndexedDoc[][] = [];
  if (includeDocs) {
    const { targets, warnings: catalogWarnings } = manualsForSearch(input.manual, query);
    warnings.push(...catalogWarnings);
    const boards = contextBoards(query, { board: boardConstraint });
    const filtered = targets.filter((manual) => manualMatchesBoards(manual.id, boards));
    const loaded = await Promise.all(
      filtered.map(async (manual) => {
        try {
          return { docs: await searchIndex(manual, http, input.indexTimeoutMs), warning: undefined };
        } catch (error) {
          return {
            docs: [] as IndexedDoc[],
            warning: `Failed to load index for ${manual.id}: ${error instanceof Error ? error.message : String(error)}`,
          };
        }
      }),
    );
    warnings.push(...loaded.map((item) => item.warning).filter((item): item is string => Boolean(item)));
    searched = loaded.map((item) => item.docs);
    warnings.push(...indexNotes(searched));
    const tagDocs = (hits: SearchHit[]): SearchHit[] => hits.map((hit) => ({ ...hit, source: "docs" as const }));
    const candidates = boards.length === 1 ? Math.max(limit, 20) : limit;
    // S100P already constrains the manual family. Its rare spelling would
    // otherwise outrank the actual subject on generic S100/S100P landing pages.
    const rankQuery = exact.length === 1 && exact[0] === "s100p" ? withoutBoards(query) || query : query;
    const rankBoard = boardConstraint ?? (boards.length === 1 ? boards[0] : undefined);
    if (altQueries.length === 0) {
      docHits = tagDocs(searchManuals(searched, rankQuery, candidates, { board: rankBoard }));
    } else {
      // Each query is ranked on its own, then fused by page (weight 1, k=10).
      const pool = Math.max(limit, 20);
      const lists = [rankQuery, ...altQueries].map((text) =>
        tagDocs(searchManuals(searched, text, pool, { board: rankBoard })),
      );
      docHits = fusePageHits(lists, candidates);
    }
    docHits = preferQueryBoard(docHits, query, boardConstraint).slice(0, limit);
    const starts = comparisonStarts(query, mentioned, input.manual, searched);
    if (starts.length) {
      const promoted = new Set(starts.map(hit => pageUrl(hit.url)));
      docHits = [...starts, ...docHits.filter(hit => !promoted.has(pageUrl(hit.url)))].slice(0, limit);
    }
  }

  let forumHits: SearchHit[] = [];
  if (includeForum) {
    try {
      forumHits = await searchForum(rawQuery, http, limit);
    } catch (error) {
      warnings.push(`Failed to search forum: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const merged = mergeHits(docHits, forumHits, limit).map((hit) =>
    hit.source === "forum" ? { ...hit, role: "forum-supplement" as const } : hit,
  );
  const routeQuery = boardConstraint && !mentioned.length ? `${boardConstraint} ${query}` : query;
  const official = includeDocs && exact.length <= 1 ? indexedOfficialPath(routeQuery, input.manual, searched) : undefined;
  const hits = official ? applyOfficialPath(merged, official, limit) : merged;
  if (mentioned.length > 1 && includeDocs) {
    const missing = mentioned.filter(board => !hits.some(hit => hit.source === "docs" &&
      (urlLooksLikeBoard(hit.url, board) || urlLooksLikeBoard(hit.title, board))));
    if (missing.length > 0)
      warnings.push(`No retrieved hit is explicitly scoped to: ${missing.join(", ")}. Treat the comparison as incomplete.`);
  }
  const groups = groupHits(hits);
  const boardGroups = groups.filter((group) => group.board !== "agnostic" && group.board !== "multiple");
  const ambiguousBoard = mentioned.length === 0 && !boardConstraint && boardGroups.length > 1;
  const quality = matchQuality(hits, searched, query);
  if (quality.noGoodMatch) {
    warnings.push(
      "No reliable topic or identifier match. Do not invent a command.",
    );
  } else if (quality.matchQuality === "weak" && (hits[0]?.coverage ?? 1) < 0.5) {
    warnings.push("The top page matches less than half the query concepts. Verify the topic before using it.");
  }
  if (ambiguousBoard) {
    warnings.push(
      "Multiple boards matched. Pass board=x3|x5|s100|s600 if known.",
    );
  }
  return {
    hits,
    groups,
    ambiguousBoard,
    warnings,
    guidance: quality.noGoodMatch
      ? "No reliable match. Check the exact identifier and reformulate with the board if known. Do not invent missing commands."
      : `${searchGuidance(official)} Read the top snippets and decide whether they answer the question. noGoodMatch=false is not proof of relevance. confidence is advisory. Prefer a short query (error text, command, or a few keywords) and pass board when you know it. If the snippets do not answer, reformulate and search again; try 2 reformulations before concluding nothing is documented, or set source=forum.`,
    noGoodMatch: quality.noGoodMatch,
    matchQuality: quality.matchQuality,
    confidence: quality.confidence,
  };
}

export async function listToc(
  input: TocInput,
  http: HttpGet,
): Promise<{ manual: string; pages: Array<{ title: string; url: string; breadcrumbs?: string[] }> }> {
  if (isForumRef(input.manual)) {
    return {
      manual: FORUM_ID,
      pages: await listForumTopics(http, input.query),
    };
  }
  const manual = requireManual(input.manual);
  if (!manual.searchable) {
    return {
      manual: manual.id,
      pages: [{ title: manual.title, url: manual.homeUrl }],
    };
  }

  const docs = await loadIndex(manual, http);
  const source = docs.filter((doc) => doc.kind === "page");
  const filtered = input.query
    ? source.filter((doc) => doc.title.toLowerCase().includes(input.query!.toLowerCase()))
    : source;

  return {
    manual: manual.id,
    pages: filtered.map((doc) => ({
      title: doc.title,
      url: doc.url.split("#")[0] ?? doc.url,
      breadcrumbs: doc.breadcrumbs,
    })),
  };
}

export async function getPage(input: PageInput, http: HttpGet): Promise<PageResult & ReturnType<typeof finishPage>> {
  const requested = resolveDocUrl(input.url);
  const url = canonicalizeDocUrl(requested);
  if (new URL(url).hostname === "forum.d-robotics.cc") {
    return evidencePage(await getForumTopic(url, http), "forum", input);
  }
  const offline = http === fetchText && process.env.RDK_DOCS_OFFLINE === "1";
  if (offline) {
    return packagedPage(requested, input, http) ?? evidencePage({
      title: url, url, markdown: "离线索引没有收录这一页的正文。请换用同一手册中的其他命中，或联网后查看原文。",
    }, "unavailable", input);
  }
  let html: string;
  try {
    const pending = http(url);
    const exact = input.full || input.offset !== undefined || input.expected_content_hash !== undefined;
    const live = await withinBudget(pending, exact ? undefined : interactiveTimeoutMs(http));
    if (live === undefined) {
      const fallback = packagedPage(requested, input, http);
      if (fallback) return fallback;
    }
    html = live ?? await pending;
  } catch (error) {
    // Do not mask a missing or access-restricted page, or a strict live check.
    if (process.env.RDK_DOCS_FAIL_ON_STALE === "1" || (error instanceof Error && /^HTTP 4\d\d\b/.test(error.message))) throw error;
    const fallback = packagedPage(requested, input, http);
    if (!fallback) throw error;
    return fallback;
  }
  let page = htmlToMarkdown(html, url);
  let source: PageContentSource = "html";
  if (isRspressShell(html, page.markdown)) {
    const recovered = await rspressPageFromIndex(url, http);
    source = recovered ? "search_index" : "unavailable";
    page = recovered ?? { ...page, markdown: emptyShellNotice(url) };
  }
  if (isDocusaurusShell(html, page.markdown)) {
    const recovered = await docusaurusPageFromIndex(url, http);
    source = recovered ? "search_index" : "unavailable";
    page = recovered ?? { ...page, title: page.title || url, markdown: emptyShellNotice(url) };
  }
  if (!page.markdown.trim()) {
    source = "unavailable";
    page = { ...page, title: page.title || url, markdown: emptyShellNotice(url) };
  }
  return evidencePage(page, source, input);
}

/** Read only the exact page from the official manual. Never treat a title as page evidence. */
function packagedPage(requested: string, input: PageInput, http: HttpGet) {
  if (!prebuiltEnabled(http)) return;
  // Some snapshots still use their original path before a redirect.
  for (const url of new Set([requested, canonicalizeDocUrl(requested)])) {
    const path = normalizeDocPath(url);
    const manual = listManuals().find((m) => path === m.basePath || path.startsWith(m.basePath + "/"));
    // Sphinx stores an inverted list of identifiers, not readable prose.
    if (!manual || manual.indexKind === "sphinx") continue;
    const snapshot = readPrebuiltSnapshot(manual.id);
    if (!snapshot) continue;
    const recovered = recoverIndexedMarkdown(snapshot.docs, path);
    if (!recovered) continue;
    const result = evidencePage({ ...recovered, url }, "search_index", input);
    result.evidence_notes.unshift(`Using the packaged snapshot (${snapshotBuiltAtText(snapshot.builtAt)}). Verify current details online.`);
    return result;
  }
}

function evidencePage(page: {title: string; url: string; markdown: string}, source: PageContentSource, input: PageInput): PageResult & ReturnType<typeof finishPage> {
  const linear = input.offset !== undefined || input.expected_content_hash !== undefined;
  const window = sliceContent(page.markdown, {
    offset: input.offset,
    expectedContentHash: input.expected_content_hash,
    maxChars: linear ? honoredChars(input, 16_000) : Math.max(1, page.markdown.length),
  });
  const {text, truncated, ...position} = window;
  if (linear) {
    const notes = imageNotes(page.markdown);
    return {title: page.title, url: page.url, markdown: text, truncated, ...position,
      imageOnly: notes.imageOnly, contentNotes: notes.contentNotes.length ? notes.contentNotes : undefined,
      content_source: source, evidence_notes: evidenceNotes(source, truncated)};
  }
  // Section selection is not a contiguous prefix; it has no linear next_offset.
  return {...finishPage(page, input), ...position, content_source: source, evidence_notes: evidenceNotes(source, false)};
}


function finishPage(
  page: { title: string; url: string; markdown: string },
  input: PageInput,
): {
  title: string;
  url: string;
  markdown: string;
  truncated: boolean;
  section?: string;
  anchor?: string;
  sectionMatched?: boolean;
  imageOnly?: boolean;
  contentNotes?: string[];
} {
  let hash = "";
  try {
    hash = new URL(input.url, "https://developer.d-robotics.cc").hash.replace(/^#/, "");
  } catch {
    hash = "";
  }
  const explicit = Boolean(hash || input.section?.trim());
  const fullPage = () => {
    const maxChars = honoredChars(input, 16_000);
    const notes = imageNotes(page.markdown);
    const body = notes.imageOnly ? `${notes.contentNotes[0]}\n\n${page.markdown}` : page.markdown;
    const clipped = clipMarkdown(body, maxChars);
    return {
      title: page.title,
      url: page.url,
      markdown: clipped.markdown,
      truncated: clipped.truncated,
      imageOnly: notes.imageOnly,
      contentNotes: notes.contentNotes.length > 0 ? notes.contentNotes : undefined,
    };
  };
  if (input.full && !explicit) return fullPage();

  if (explicit) {
    const picked = selectSection(page.markdown, {
      section: input.section,
      query: input.query,
      anchor: hash || undefined,
    });
    // full=true asked for the page. An anchor whose section is only a heading
    // would hide the body the caller needs.
    if (!(input.full && !hasProse(picked.markdown))) {
      const maxChars = sectionBudget(input, true);
      const clipped = clipMarkdown(picked.markdown, maxChars);
      return {
        title: page.title,
        url: page.url,
        markdown: clipped.markdown,
        truncated: clipped.truncated,
        section: picked.section,
        anchor: picked.anchor,
        sectionMatched: picked.matched,
        imageOnly: picked.imageOnly,
        contentNotes: picked.contentNotes.length > 0 ? picked.contentNotes : undefined,
      };
    }
    return fullPage();
  }

  const packed = packRelevantSections(page.markdown, {
    query: input.query,
    pageUrl: page.url,
    maxChars: sectionBudget(input, false),
  });
  return {
    title: page.title,
    url: page.url,
    markdown: packed.markdown,
    truncated: packed.truncated,
    section: packed.section,
    anchor: packed.anchor,
    sectionMatched: packed.matched,
    imageOnly: packed.imageOnly,
    contentNotes: packed.contentNotes.length > 0 ? packed.contentNotes : undefined,
  };
}

function emptyShellNotice(url: string): string {
  return [
    `这是现网空壳页：${url}`,
    "",
    "现网该页没有正文。请改开 search_docs 返回的下一条 related 命中，或打开对应手册首页。",
  ].join("\n");
}

async function docusaurusPageFromIndex(
  url: string,
  http: HttpGet,
): Promise<{ title: string; url: string; markdown: string } | undefined> {
  const path = normalizeDocPath(url);
  const manuals = listManuals().filter(
    (item) => item.indexKind === "docusaurus" && (item.id === "rdk-x" || item.id === "rdk-s"),
  );
  const matching = manuals.filter((item) =>
    path.startsWith(normalizeDocPath(`${origin()}${item.basePath}`)),
  );
  const targets = matching.length > 0 ? matching : manuals;

  for (const manual of targets) {
    try {
      const recovered = recoverIndexedMarkdown(await loadIndex(manual, http), path);
      if (recovered) {
        return { title: recovered.title, url, markdown: recovered.markdown };
      }
    } catch {
      continue;
    }
  }
  return undefined;
}

function recoverIndexedMarkdown(
  docs: IndexedDoc[],
  path: string,
): { title: string; markdown: string } | undefined {
  const matches = docs.filter((doc) => normalizeDocPath(doc.url) === path);
  if (matches.length === 0) return undefined;

  const pageDoc = matches.find((doc) => doc.kind === "page");
  const title = (pageDoc?.title || matches.find((doc) => doc.title)?.title || "").trim();
  const chunks: string[] = [];
  const seen = new Set<string>();
  const push = (value?: string) => {
    const text = value?.trim();
    if (!text || text.replace(/^#+\s*/, "") === title || seen.has(text)) return;
    seen.add(text);
    chunks.push(text);
  };

  if (pageDoc?.text?.trim()) {
    push(pageDoc.text);
  } else {
    for (const doc of matches) {
      if (doc.kind === "heading") continue;
      push(doc.text);
      push(doc.snippet);
    }
  }
  // Docusaurus and Rspress store section bodies separately from the page intro.
  for (const doc of matches) {
    if (doc.kind !== "heading") continue;
    const body = (doc.answer || doc.text || doc.snippet)?.trim();
    if (!body || body === doc.title.trim()) continue;
    const anchor = doc.url.split("#")[1];
    const link = anchor ? ` [](#${anchor})` : "";
    push(`## ${doc.title}${link}\n\n${body}`);
  }
  if (chunks.length === 0) return undefined;

  const body = chunks.join("\n\n");
  const markdown = body.startsWith("#") ? body : `# ${title}\n\n${body}`;
  return {
    title: title || path.split("/").filter(Boolean).at(-1) || path,
    markdown,
  };
}

async function rspressPageFromIndex(
  url: string,
  http: HttpGet,
): Promise<{ title: string; url: string; markdown: string } | undefined> {
  const path = normalizeDocPath(url);
  const manual = listManuals().find(
    (item) => item.indexKind === "rspress" && path.startsWith(normalizeDocPath(`${origin()}${item.basePath}`)),
  );
  if (!manual) return undefined;

  try {
    const docs = await loadIndex(manual, http);
    const match = findRspressPage(docs, url);
    if (match?.text) {
      const markdown = match.text.startsWith("#") ? match.text : `# ${match.title}\n\n${match.text}`;
      return { title: match.title, url: match.url, markdown };
    }

    const homePath = normalizeDocPath(manual.homeUrl);
    const enHome = `${normalizeDocPath(`${origin()}${manual.basePath}`)}/en`;
    if (path === homePath || path === enHome || path === normalizeDocPath(`${origin()}${manual.basePath}`)) {
      const pages = docs.filter((doc) => doc.kind === "page").slice(0, 80);
      const markdown = [
        `# ${manual.title}`,
        "",
        ...pages.map((doc) => `- [${doc.title}](${doc.url})`),
      ].join("\n");
      return { title: manual.title, url: manual.homeUrl, markdown };
    }
  } catch {
    return undefined;
  }
  return undefined;
}

const IMAGE_EVIDENCE_NOTE =
  "Images are preserved as links; their visual content is not extracted or verified.";

function evidenceNotes(source: PageContentSource, truncated: boolean): string[] {
  const notes = [IMAGE_EVIDENCE_NOTE];
  if (source === "search_index") {
    notes.push("Content was recovered from the search index; formatting, images, and surrounding context may be incomplete.");
  } else if (source === "forum") {
    notes.push("Community content is supplemental evidence and is not official documentation.");
  } else if (source === "unavailable") {
    notes.push("No page body was available from HTML or the search index; the Markdown is a retrieval notice, not page evidence.");
  }
  if (truncated) {
    notes.push("Content is truncated to this window; continue with next_offset and expected_content_hash.");
  }
  return notes;
}

function resolveBoardConstraint(query: string, manual?: string, explicit?: BoardId): BoardId | undefined {
  const queryBoards = mentionedBoards(query);
  const aliases = mentionedBoards(manual ?? "");
  const alias = aliases.length === 1 ? aliases[0] : undefined;
  if (alias && (queryBoards.some(board => board !== alias) || (explicit && explicit !== alias))) {
    throw new Error(`Board conflict: manual alias ${manual} scopes the search to ${alias}, but query/board names ${queryBoards.join(", ") || explicit}.`);
  }
  return explicit ?? alias;
}
