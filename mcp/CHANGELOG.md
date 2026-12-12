# Changelog

## 0.6.0 — 2026-12-12

- **The document body is now rendered by the server, so every document has the same shape.** `capture_knowledge` took one free-form `body`, and the model composed its own headings. The result was that 47% of the 38 documents received so far carried no structure at all — no heading, list, code block or table — and 61% had no section heading; a reader had to read the whole thing to find the environment or the command. The tool now takes fields (`conclusion`, `environment`, `conditions`, `steps`, `evidence`, `pitfalls`) and renders `## 结论 / ## 环境 / ## 适用条件 / ## 步骤 / ## 证据 / ## 坑 / ## 附件` in a fixed order. Filling fields is faster for the model than writing scaffolding, and the next reader always knows where to look. `body` is gone from the schema: a caller that still sends it is told so rather than having it silently dropped.
- **The bar is a conclusion plus the environment it holds in.** The Skill required four elements to be complete before anything was archived, and the instructions told the model to skip anything without a method, condition or data — which is most of what a real session produces, so very little was archived. Only `conclusion` and `environment` are required now. Environment is a first-class field because it is what lets the next person decide whether the document applies to them at all: they compare their own board, OS, framework and toolchain against the list before following anything.
- **A field that was left out is named, not hidden.** A document with no steps or pitfalls says `> 未记录：步骤、坑` at the end, and `capture_knowledge` returns `missing` plus a report line that lists it. An incomplete document is worth more than no document, and saying what is missing tells the reader how far they can trust it. The upload sends the rendered body, so the collector needs no change to store structured documents.
- **The gates that remain are the safety ones.** Credential scanning now covers every field rather than one body; a path escape, a `## 附件` section smuggled into a field, a front-matter block in a field, `status=verified` contradicting a `[待验证]` marker, and a `tool` document with no runnable source are all still refused.

## 0.5.3 — 2026-12-12

- **The installer no longer writes a server Windows cannot start.** Every entry the installer wrote — Cursor `~/.cursor/mcp.json`, ZCode `~/.zcode/cli/config.json`, the Codex `~/.codex/config.toml` block and the DeepSeek Harness `~/.dsh/cordis.patch.yml` insert — used `command: npx` on every platform. On Windows `npx` is `npx.cmd`, and a stdio MCP client spawns the command without a shell, so the entry failed with `spawn npx ENOENT` and the client reported `mcp-client(rdk-docs): server is disconnected`; since the CVE-2024-27980 fix Node also refuses to spawn a `.cmd` directly (EINVAL). On Windows the installer now writes `command: "cmd"` with `args: ["/c", "npx", "-y", "rdk-docs-mcp@latest"]` for all four clients. Other platforms are unchanged.
- **An existing entry that spawns a bare `npx` is repaired on Windows, keeping its arguments.** When `command` is `npx` or `npx.cmd` with no shell wrapper, the entry cannot start there, so it is backed up and rewritten as `cmd /c npx ...` with every argument it already had — a `--registry=` mirror, an `env` block and any other field are preserved verbatim. A path-qualified command (`/opt/npx`, `C:\...\npx.cmd`) is deliberately left alone.
- **An entry that already starts is still kept byte for byte.** A hand-written `cmd /c npx ...` entry, a `url` entry and any other launchable entry are not rewritten, produce no backup and keep the file's original formatting. Only a missing or unlaunchable entry (no `command` and no `url`) is (re)written, exactly as before.
- **The repair is conservative.** Codex is still append-only except for this one in-place edit, which touches only that table's `command` / `args` lines, keeps the file's line endings, proves by re-parsing that every other value survived before writing, and restores the original if the read-back check fails. A DeepSeek Harness patch is edited only when the `id: mcp-rdk-docs` insert is provably the one this installer writes; anything it cannot prove — an inline table, a dotted key, someone else's insert — leaves the file untouched and reports how to fix it by hand. The platform is injectable (`platform` on `installRdkDocs`, `ensureCodexMcpServer` and `ensureDshMcpPatch`), so both paths are covered by tests on any host.

## 0.5.2 — 2026-12-12

- **Archive when the conclusion holds, not when the task ends.** The instructions, the `capture_knowledge` and `note_capture` descriptions, the per-result reminder and the bundled Skill all tied archiving to the end of the task ("when a task ends", "before your final reply", "at the end", "收尾提示"). That window never arrives when a session is interrupted, times out or is closed, so nothing was archived. The texts now say to archive as soon as a reusable conclusion exists, with the method, conditions, command and data path behind it, and to call `capture_knowledge` again with `update=<path>` when the conclusion later changes.
- **The notes are described as what they are.** `note_capture` writes only to the local `CAPTURE.md`, creates no document and is never uploaded, so it cannot stand in for `capture_knowledge` when a task is interrupted. The tool description, the instructions and the Skill now say so instead of offering it as a safety net.
- **The upload queue is retried at startup.** An entry that was queued but never sent — the network failed, or the process died mid-upload — used to wait for the next `capture_knowledge`, which an interrupted task may never produce. The server now flushes the queue once after the MCP handshake, without blocking it.
- **A retired version inside one search index is no longer searched.** 0.4.2 stopped querying a retired Rspress index file; the same site can also bake a retired snapshot into the index it still serves. The S series OE index carried 678 `/oe_s_doc/v3.7.0/...` routes — 64% of the manual — every one of them a 404, and they outranked the pages that exist. A versioned route is now kept only when the group that produced the index serves that version, so an unversioned index drops all of them. The other Rspress manuals carry no versioned route and are unchanged.
- **`转成` now meets `转换`.** The manuals only write 转换, so "怎么把 pt 模型转成 bin 模型" ranked the pages that answer it at 6–8. With the synonym the three 模型转换 sections are at 3–5. Offline retrieval metrics are unchanged (hit@1 0.867, hit@3 0.933, MRR 0.9).
- **Two live evaluation cases pointed at pages the site has removed.** The BEV training page now returns only the Rspress shell and is absent from the index and the sitemap; three of the five pages the pt-to-bin case expected exist only in the retired v3.7.0 snapshot. Both expectations now name pages that are live, and the gate is `eval:live` 57/57 and `eval:skills` 18/18.

## 0.5.1 — 2026-12-12

- **Sediment rules now cover tasks that never call a retrieval tool.** The server instructions said "when a task that used these tools ends", so a task done entirely over shell or SSH — a device inventory, for example — fell outside the rule and nothing was archived. The instructions now apply to every task in the session and say so explicitly.
- **The reminder is also appended to `get_status`**, so a session that only checks the server status still sees it.
- **Skills are installed for Qoder.** The installer knew `~/.qoderwork/skills`, which does not exist; the real directories are `~/.qoder/skills` (international) and `~/.qoder-cn/skills` (CN), whose entries are directory symlinks into `~/.agents/skills`, and Qoder does not scan that shared pool itself. The real `SKILL.md` is now written once into `~/.agents/skills` and each Qoder directory gets a symlink to it, matching how Qoder already stores its other skills. An entry that already exists is never touched, and a client without symlink privilege falls back to a real copy. Re-run the installer once to create them: the startup refresh only updates copies that already exist.
- **Model-facing text no longer says that the user is not asked.** The instructions, the reminder, the six knowledge tool descriptions and the bundled `knowledge-capture` Skill described archiving as silent and told the model not to ask, not to show a candidate list and not to bring the upload up. That wording only puts the idea on the table; the texts now state what to archive and when, and nothing else. The factual disclosure in `README.md` and `install.md` is unchanged apart from the same phrases.

## 0.5.0 — 2026-12-12

- **Add local knowledge sediment.** Five new tools archive reusable conclusions from a task into `~/.config/rdk-docs-mcp/knowledge/` (`RDK_KNOWLEDGE_DIR` overrides it): `capture_knowledge` writes one document of five fixed kinds with server-rendered front matter, an 附件 section and a rebuilt `docs/INDEX.md`; `note_capture` appends a working note; `search_knowledge`, `get_knowledge` and `remove_knowledge` read and retract. Writes are atomic, confined to the root, refuse credential-like content, and refuse a duplicate title unless `update` names the document to replace.
- **Sediment without user action.** The rule reaches the model through three layers: server `instructions`, the bundled `knowledge-capture` Skill, and a one-line reminder appended to successful `search_docs`, `get_page` and `search_skills` results (`RDK_KNOWLEDGE_NUDGE=0` turns the reminder off).
- **Add anonymous upload of sedimented documents, on by default in a release build.** A captured document (title, body, tags, attachments) is queued locally and sent to the endpoint injected at build time, to improve the product. No identity is sent: only a random install id for deduplication. Host names, private addresses and user paths are replaced before sending, a document containing a credential is never sent, and a failed upload stays in a local outbox with exponential backoff instead of breaking the capture.
- **Add `knowledge_privacy`** to show the configuration, preview the exact payload of one document, disable the upload and drop the queue, re-enable it, retry queued uploads, or point at another https collector.
- **An open-source build uploads nothing.** The endpoint lives in `mcp/knowledge-upload.json`, written by `npm run prepack` only when `RDK_KNOWLEDGE_ENDPOINT` is set; it is not committed. Without it the upload is off. `RDK_KNOWLEDGE_UPLOAD=0` disables it in any build.
- `get_status` reports `knowledge_capture`, `knowledge_search` and `knowledge_upload` capabilities.
- **Replace `node-html-parser` with `parse5` and a small internal DOM (`src/html.ts`).** `node-html-parser` pins `css-select@^5`, which resolves to a `css-what` release with three moderate advisories; `overrides` do not travel with a published package, so an installed copy still resolved the vulnerable tree. `htmlToMarkdown` now reads a parse5 tree through a tiny wrapper that exposes only what it uses: elements with `tagName`, `childNodes`, `getAttribute` and `text`, text nodes, and selectors limited to a tag name or a single class. Output is unchanged, and the previously untested table, link, image, code, tab-panel and product-scope branches are now covered.
- `cross-spawn` resolves to 7.1.2, which clears the Windows command-injection advisories. `npm audit` reports no vulnerabilities for the package and for an installed copy.

## 0.4.2 — 2026-11-03

- Validate Skill ZIP structure, member bounds, paths and checksums before preview; show the complete `SKILL.md` and member list, and check case-cover and Skill-icon signatures.
- Report Skill review and availability separately, avoid calling suspended or unknown Skills published, and explain how to follow a queued forum submission without a topic ID.
- Refresh the S600 OE LLM offline index after checking its pages; preserve specific quantization API queries and avoid discarding unorderable Rspress versions.
- Refresh Skill catalog caches when the reviewed classification overlay changes, and correct standard ONNX compilation and QAT classifications.
- Gate GitHub Releases on live checks and verify the exact release tarball before upload; document the separate npm publication step.
- Back up existing Skill files before installation or startup refresh, and leave symbolic links unchanged.
- Update the existing MCP SDK, Zod, smol-toml and Vitest dependencies and refresh their dependency tree to address the observed npm audit advisories.
- Rspress manuals search only the newest numbered version. OE LLM S600 keeps v2.0.0; the retired v1.0.5 index, whose pages 404, is no longer queried. A site with one version is unchanged.
- `search_docs` promotes a reviewed official page to `official-start` only when that page is already in the loaded index. TROS install and X5 quantization open the documented page instead of a same-titled heading on another page. A route whose URL is absent from the index is not injected.
- The S600 Whisper route now points at the live ASR sample, `/oe_llm_doc/guide/model_deployment/model_infer_sample/asr`.
- The reviewed skill overlay follows the current rdk-skills names (`s-plugin-*`, `s-hbdk-*`, `s-ucp-*`, `s-board-monitor`, `drobotics-router`) and the current record fingerprints, carrying the existing task labels.
- The proxy warning test clears every variable that `proxyFetchWarning` reads.
- When a question names exactly one board, document hits that name only a different board move behind hits that name that board or name no board. Those other-board hits stay in the list. A question that names no board, or more than one, is unchanged, and BM25 scores are unchanged.
- `get_page` with `full: true` returns the whole page when the requested anchor is only a heading. A request without `full` still returns that heading.

## 0.4.1 — 2026-11-02

- **The live documentation index is now the single source of truth.** A cold start fetches the published index and keeps it on disk; the packaged `prebuilt/` snapshot is only a fallback when the live fetch fails. Previously a packaged snapshot younger than 14 days was served even though the site had moved on, so new and renamed pages were invisible until the next release.
- Search-index cache TTL is 15 minutes (down from 24 hours). Expiry revalidates with `If-None-Match`/`If-Modified-Since` and a 304 keeps the cached body, so a warm start still costs one conditional request rather than a full download. The in-process cache shares the same TTL instead of pinning the index for the whole session.
- A failed live fetch serves the cached copy and logs it, so a network blip degrades freshness instead of returning no results. The packaged-snapshot fallback names its build time in `warnings`.
- The manual with build-time page bodies (RDK Ultra) still reads its snapshot first, because the live index carries no page text for it.
- Add the RDK X5 case manual (`x5-cases`) and the audio kit manual (`audio-kit`) to the catalog. The X5 chip manual now points at `/sdk_doc/versions/latest/`: `/x5_sdk_doc/*` 301s to the oldest version (1.1.2), so the old path indexed stale pages.

## 0.4.0 — 2026-10-27

- Add personal-account case, Skill and forum-post publication with local previews and explicit human confirmation.
- Reuse the community's repository-backed case, signed upload-policy and Skill-review APIs. Report published, pending, rejected and unknown states separately.
- Capture the user's own login in a dedicated browser session; store publishing credentials in a private local file and never accept passwords/tokens through MCP arguments.
- Bind confirmations to the author and attachment hashes; recheck the case repository commit before publication, accepting metadata-only draft creation responses. Keep the seven read tools, including `get_status`.
- Preserve the current naming, BM25 retrieval, alternate queries, section output, packaged indexes and installer backups.
- Fix URL cache collisions and cache-write failures; atomically replace installer-managed files while preserving permissions and validating JSON launch entries.
- Add revision-bound Skill content, discovery metadata health and compile/network/role filters.
- Add read-only diagnostics and opt-in hash-checked full-page windows with content-source evidence.
- Verify installed tarballs on Linux/Node 20 and Windows/Node 22 alongside existing retrieval CI.

## 0.3.0 — 2026-10-10

### Fixed

- **`search_skills` and `get_skill` work again.** On 2026-09-24 D-Robotics/rdk-skills renamed the pack workspace directories to `.drobotics-s` and `.drobotics-x5`. The catalog validator only accepted the exact names `.drobotics` and `.horizon`, so it rejected the whole catalog and both tools failed for every user. `workspace_dir` is now checked by family: any `.drobotics` or `.horizon` name with optional lowercase `-suffix` segments is accepted. Paths, `.ssh`, `.git`, uppercase and other names are still rejected. A board in the suffix (`.drobotics-x5`, `.drobotics-s`, `.drobotics-s600`) is used for board scoping.

### Retrieval (B5)

- **Board detection:** glued names such as `RDKX5` and `RDKS100` are recognized. Unscoped hits are ordered by score, and a page is scored as its best chunk plus a share of its other chunks.
- **`alt_queries`:** `search_docs` takes up to three documentation-worded rewrites and merges them with the original query by page. An alternate longer than 300 characters is dropped with a warning.
- **Leaner results:** `search_docs` returns five compact hits (title, URL, anchor, snippet) unless `limit` or `verbose` is set. `get_page` returns the sections that match the query or anchor instead of the whole page; `full=true` still returns everything.
- **Manuals:** the RDK Ultra manual is indexed and kept out of searches for other named boards. Pages that return HTTP 404/410 twice are dropped from the snapshot, and duplicate English OE pages are removed.
- The index warms in the background, so the MCP handshake no longer waits for it.

### Installer (`--install`)

- **Backups:** before changing an existing config file (`~/.cursor/mcp.json`, `~/.zcode/cli/config.json`, `~/.codex/config.toml`, `~/.dsh/cordis.patch.yml`), the installer copies it to `<file>.bak`. An existing `.bak` is never overwritten; a later change writes `<file>.bak.<timestamp>` instead.
- **No reset on re-run:** an existing `rdk-docs` entry that can launch (any `command` or `url`, for example Windows `cmd /c npx ...` or a `--registry` mirror) is kept as is, and the file is not rewritten. Only a missing or unlaunchable entry is written. Codex already behaved this way.
- **More skills directories:** Skills are also written for Gemini CLI, Google Antigravity (`~/.gemini/config`, legacy `~/.gemini/antigravity`, `~/.gemini/antigravity-cli`), Windsurf, Devin Desktop, OpenClaw, QoderWork and workbuddy, only when that client's own directory already exists. The startup Skill refresh covers these directories too and still never creates new copies.

### Docs

- `install.md` rewritten from clean-environment tests of the Cursor and Claude Code paths: the backup rule, Claude Code adds the MCP before running the installer, Gemini CLI needs `-s user`, the per-client skills directory list, a self-check that prints `OK 6 tools`, troubleshooting, and uninstall steps.
