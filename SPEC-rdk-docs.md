# SPEC: RDK 资料中心 Plugin

> **状态（2026-12-14 注）**：本文是 2026-08-21 的初版设计契约，当时只有 4 个工具（`list_manuals` / `search_docs` / `get_page` / `list_toc`）。后续实现已扩展到 19 个工具，并增加了 `alt_queries`、`board`、章节/全文窗口、Skill 发现、知识沉淀与社区发布等能力。以下正文保留为历史设计记录；与当前实现的差异见文末「当前实现差异（2026-12-14）」。当前契约以 [README.md](README.md)、[mcp/README.md](mcp/README.md)、[mcp/install.md](mcp/install.md) 和代码为准。

## Done 的定义

在 Cursor 里装上本仓库作为本地 plugin（或 `.cursor/mcp.json` 直连）后，Agent 能完成这条闭环：

1. 用户问「RDK X5 怎么烧录 / TROS 某个节点怎么用 / XBurn 支持哪些板」这类文档问题。
2. Agent **先搜文档再回答**，回复里带上资料中心的真实 URL。
3. 需要细节时能把某一页正文拉下来，而不是凭训练数据编。

可判定验收：

- `list_manuals` 返回资料中心门户上当前已上架的手册（至少 15 本，含 X/S 系列、TROS、Model Zoo、Studio、XBurn、OE、X5 SDK）。
- `search_docs` 对「烧录」「PoE」「XBurn」能返回带 `title` / `url` / `manual` 的命中；URL 可在浏览器打开。
- `get_page` 对 Docusaurus 手册页返回可读 Markdown（含标题和正文），不是整页 HTML。
- `list_toc` 能列出一本手册的页面清单。
- 存在一条 Skill，description 含 RDK / TROS / Model Zoo / OE 等触发词，且规定「先 search 再 get_page」。
- `plugin.json` + `mcp.json` 齐备；`~/.cursor/plugins/local/rdk-docs` 可 symlink 本仓库。

## Non-goals

- 不做登录、评论、意见反馈。
- 不做全文向量库 / Embedding 检索。
- 不镜像整站离线文档。
- 不改资料中心网站本身。
- 第一期不做英文站点专线（`/en`）；中文站为主，英文 URL 仍可用 `get_page` 打开。
- 不镜像整本 Rspress 站点；只消费它自己生成的 `search_index.{lang}.{hash}.json`，哈希从首页 JS 发现，不写死。

## 外部事实（已核验，2026-08-21）

门户：<https://developer.d-robotics.cc/rdk_doc_center/>（Docusaurus 3.8.1）

| id | 手册 | 首页 | 索引 |
|----|------|------|------|
| rdk-x | RDK X 系列 | `/rdk_x_doc/RDK` | Docusaurus `search-index.json` |
| rdk-s | RDK S 系列 | `/rdk_s_doc/RDK` | 同上 |
| tros | TogetheROS.Bot | `/tros_doc/tros` | 同上 |
| model-zoo | Model Zoo | `/model_zoo_doc/model_zoo_intro` | 同上 |
| case-s600 | RDK S600 应用案例 | `/case_doc/case` | 同上 |
| x5-cases | RDK X5 应用案例 | `/x5_cases_doc/case` | 同上 |
| magicbox | RDK Magicbox | `/magicbox_doc/magicbox` | 同上 |
| stereo-camera | 双目摄像头 | `/accessories_stereo_camera_doc/overview` | 同上 |
| bmi088 | BMI088 IMU | `/accessories_bmi088_doc/introduction` | 同上 |
| audio-kit | 音频套件 | `/accessories_audio_kit_doc/overview` | 同上 |
| rdk-studio | RDK Studio | `/rdk_studio_doc/category/1-product-intro` | 同上 |
| xburn | XBurn | `/xburn_doc/overview` | 同上 |
| oe-s | S 系列 OE | `/oe_s_doc/index.html` | Rspress `static/search_index.{lang}.{hash}.json`（哈希从首页 JS 发现） |
| oe-llm-s100 | S100 OE LLM | `/oe_llm_s100p_doc/index.html` | 同上（`search_index.latest.{lang}.{hash}.json`） |
| oe-llm-s600 | S600 OE LLM | `/oe_llm_s600_doc/index.html` | 同上 |
| oe-x5 | X5 OE | `/oe_x5_doc/cn/index.html` | Sphinx `cn/searchindex.js` |
| oe-x3 | X3 OE | `/oe_x3_doc/cn/index.html` | Sphinx `cn/searchindex.js` |
| x5-sdk | X5 芯片 SDK | `/sdk_doc/versions/latest/` | Sphinx `searchindex.js`（多版本，MCP 只索引 latest） |

Docusaurus `search-index.json` 是数组：第 0 段页面（`t/u/b`），后续段标题/摘要/正文片段。用这些字段做关键词检索即可，不必解析 lunr `index`。

## 工具契约（历史：4 工具时代）

初版是 4 个 MCP tools，不多不少；当前共 19 个工具，见文末「当前实现差异（2026-12-14）」。

### `list_manuals`

无参数。返回手册数组：`id`, `title`, `category`, `homeUrl`, `searchable`，末尾带社区源 `forum`。

### `search_docs`

| 字段 | 类型 | 说明 |
|------|------|------|
| `query` | string | 必填，中英文关键词 |
| `manual` | string | 可选，手册 `id` 或别名（`x5`/`s100`/`tros`/`studio`/`forum`…） |
| `source` | string | 可选，`docs` / `forum` / `all`。未指定时：无手册 → `all`，指定手册 → `docs`，`manual=forum` → `forum` |
| `limit` | number | 可选，最大 20。历史默认 8；当前 compact 默认 5，`verbose=true` 时默认 8 |

返回命中：`title`, `url`, `manual`, `snippet`, `score`, `source`（`docs` 或 `forum`），以及 `role`（`official-start` / `related` / `forum-supplement`）。高置信官方路径（烧录、PoE、TROS 安装、案例手册等）会钉在第一条并标 `official-start`；没有把握的问题不捏造路径，只靠词面检索。另有 `guidance` 告诉 agent 先打开 official-start。手册是主体：指定手册只搜该手册；未指定时手册优先，论坛最多约占 1/4 名额（limit=8 时至多 2 条），且不因手册命中少而用论坛帖把结果填满。手册完全没有命中时才把名额给论坛。同一 URL 去重。无索引或索引加载失败时在 `warnings` 里点名。论坛走 Discourse 公开 JSON：`search.json`，外加「开发与问题」「通用」两个板块的 `/c/{slug}/{id}/l/latest.json` 作为检索语料。板块最新帖通过 `list_toc(manual=forum)` 列出。不镜像整站。

### `get_page`

| 字段 | 类型 | 说明 |
|------|------|------|
| `url` | string | 必填，资料中心文档 URL/路径，或论坛主题 URL |
| `maxChars` | number | 可选，默认 16000 |

返回 `title`, `url`, `markdown`。只接受 `developer.d-robotics.cc` 和 `forum.d-robotics.cc`。手册页抽取 `.theme-doc-markdown` / `article` / `.document` / `main`；Rspress CSR 空壳改从 `search_index` 还原；论坛主题拉 `/t/{id}.json`，把 cooked HTML 收成 Markdown。

### `list_toc`

| 字段 | 类型 | 说明 |
|------|------|------|
| `manual` | string | 必填，手册 id 或别名 |
| `query` | string | 可选，过滤标题 |

返回该手册页面：`title`, `url`, `breadcrumbs?`。`manual=forum` 时返回「开发与问题」和「通用」最近主题，可用 `query` 过滤标题。

## 缓存与边界

- 索引缓存到 `RDK_DOCS_CACHE_DIR` 或 `~/.cache/rdk-docs-mcp`，TTL 默认 24h，可用 `RDK_DOCS_CACHE_TTL_MS` 覆盖（`0` 表示不读缓存）。论坛 `search.json` 和板块 `latest.json` 最长缓存 15 分钟，主题 JSON 最长 1 小时。
  （历史值：索引与页面统一 24h。当前：搜索索引 TTL 15 分钟、页面正文 24 小时；索引以线上为真源，包内快照兜底，RDK Ultra 用快照优先；详见文末差异。）
- 论坛只消费 Discourse 公开 JSON，不镜像、不登录、不爬全站。
- 网络失败返回结构化错误，不抛崩 MCP。
- stdio 日志只写 stderr。
- 超时：单次 HTTP 15s。

## 验证

- 单测：catalog、Docusaurus/Sphinx fixture 检索、HTML→Markdown、URL 白名单。
- 联网冒烟（可选）：`search_docs query=PoE` 命中 `rdk_x_doc` 下真实 URL。
- 本地：`npm test` 全绿；`node mcp/dist/index.js` 能以 stdio 启动。

## 当前实现差异（2026-12-14）

本节记录当前实现与上文历史契约的差异；权威细节以 `README.md`、`mcp/README.md`、`mcp/install.md` 和代码为准。

- **工具共 19 个**：7 个检索工具（`get_status`、`list_manuals`、`search_docs`、`get_page`、`list_toc`、`search_skills`、`get_skill`）、6 个知识沉淀工具（`capture_knowledge`、`note_capture`、`search_knowledge`、`get_knowledge`、`remove_knowledge`、`knowledge_privacy`）、6 个社区发布及配套工具（`community_account`、`prepare_community_publish`、`publish_case`、`publish_skill`、`publish_forum_post`、`get_publication_status`）。发布流程见 `mcp/community.md`。
- **`search_docs`**：默认返回紧凑结果，最多 5 条（每条标题、URL、节锚点、约 200 字摘要，合计约 2000 字）；`limit` 最大 20，`verbose=true` 返回完整命中（默认 8 条）；新增 `alt_queries`（最多 3 条、每条 ≤300 字）、`board`（`x3`/`x5`/`s100`/`s600`）、`source`（`docs`/`forum`/`all`）等参数；支持 `noGoodMatch`、`ambiguousBoard`、`confidence`、`groups` 等字段。
- **`get_page`**：支持 `query` / `section` / URL `#anchor` 按节返回、`full=true` 整页、`maxChars` 最大 40000、`imageOnly` / `contentNotes`，以及 `offset=0` + `next_offset` + `expected_content_hash` 的全文窗口续读。
- **`list_toc` / `list_manuals`**：`list_manuals` 返回手册目录（含 `aliases`）；`list_toc(manual=forum)` 列出论坛最新主题；`search_skills` / `get_skill` 从 rdk-skills 目录快照发现 Skill（只读，带 `catalog_revision`）。
- **索引与缓存**：线上索引是唯一真源（例外：RDK Ultra 这类构建期抓正文的手册优先用包内快照）；搜索索引缓存 TTL 15 分钟，页面正文默认 24 小时；`RDK_DOCS_CACHE_TTL_MS=0` 关闭缓存，`RDK_DOCS_PREBUILT=0` 关闭快照兜底；`npm run build:index` 重建 `mcp/prebuilt/` 快照。
- **知识沉淀**：默认落点 `~/.config/rdk-docs-mcp/knowledge/`（`RDK_KNOWLEDGE_DIR` 可改）；`capture_knowledge` 支持 `update` patch 语义（省略继承、显式 `""`/`[]` 清空、旧文档无 `.capture.json` 时需补 `conclusion`/`environment`）、两档缺口口径（`tier=thin|full`）、`body_gaps`、`status_downgraded`；`search_knowledge` 空 query 可列举；笔记按稳定 session 文件与 hash 消费；发布构建默认开启匿名上报，交付字段与开关见 README / `mcp/install.md`，`knowledge_privacy` 可查配置、预览完整脱敏 payload 与哈希、关闭。
- **Skill**：随包分发 4 个 bundled Skill（`rdk-docs`、`forum-post`、`article-writer`、`knowledge-capture`）；`--install` 写入本机已存在的客户端目录，MCP 启动时刷新安装器覆盖目录里已存在的副本。
- **验证命令**：`cd mcp && npm test`、`npm run build`、`npm run verify`、`npm run eval:offline`、`npm run verify:package`；收集端测试 `python3 tools/knowledge-collector/test_ingest.py`（默认离线可跑）。
