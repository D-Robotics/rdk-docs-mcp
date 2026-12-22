# RDK 资料中心 Plugin 设计与实现

> 本文按 **0.6.0** 核对实现。后文保留 2026-08-21 的四工具初版设计，历史参数、站点清单和限制仅供追溯。当前操作指南见[项目说明](README.md)、[包内说明](mcp/README.md)和[安装指南](mcp/install.md)。

## 0.6.0 的验收条件

### 连接和安装

`--install` 默认新装 `rdk-docs` 和 `knowledge-capture`。`--install --community` 再装 `forum-post` 和 `article-writer`。安装器备份并更新能识别的旧官方副本，保留自定义内容。普通重装可修正已存在的 0.5.5 官方发帖指南，保留既有社区启动选择。握手后默认刷新已安装的官方副本，包括 0.5.2–0.5.5 的两份核心 Skill 原件，跳过手改、链接和缺失项。`RDK_DOCS_SKILL_REFRESH=0` 关闭，`codex` 限定到 Codex 和共享目录。启动不全量预热手册。

| 连接 | `tools/list` 应包含 |
|---|---|
| 默认 17 项中的任务与检索 10 项 | `get_status`、`resolve_task`、`diagnose_issue`、`list_manuals`、`search_docs`、`get_page`、`list_toc`、`search_models`、`search_skills`、`get_skill` |
| 默认 17 项中的本地知识 7 项 | `capture_knowledge`、`note_capture`、`search_knowledge`、`get_knowledge`、`remove_knowledge`、`knowledge_privacy`、`knowledge_feedback` |
| `--community` 或 `RDK_DOCS_COMMUNITY=1` 再加 6 项，共 23 项 | `community_account`、`prepare_community_publish`、`publish_case`、`publish_skill`、`publish_forum_post`、`get_publication_status` |

以本次连接的 `get_status` 核对版本、`build_id`、索引和 `capabilities.community_publishing`。默认诊断不探测在线目录。社区账号、预览和确认流程见[社区发布](mcp/community.md)。

### 检索和证据

- `resolve_task` 是自然语言主入口。客户端在追问时沿用原任务、已知板型与环境。`diagnose_issue` 可强制进入排障。两者支持最长 1000 字符的 `query` 和 8000 字符的脱敏 `log`，长日志中的板型、环境和症状冲突仍会影响本机匹配。
- `list_manuals` 只列官方手册与别名。`search_docs` 默认检索手册，可附独立的本机参考。指定 `source:"docs"` 只查手册，`forum` 或 `all` 显式包含论坛。`list_toc({manual:"forum"})` 查近期公开主题。`board` 支持 `x3`、`x5`、`s100`、`s100p`、`s600`、`ultra`。跨板比较时不指定单一 `board`。
- `search_docs` 默认 5 条紧凑命中，`verbose:true` 默认 8 条，显式 `limit` 上限 20。`alt_queries` 最多三条，每条不超过 300 字符。检查 `noGoodMatch`、`ambiguousBoard` 和置信度，必要时改用具体命令或报错。
- `get_page` 可按 `query`、`section` 或 URL 锚点读小节，`full:true` 默认最多 16000 字符，`maxChars` 上限 40000。全文窗口从 `offset:0` 开始，续读传 `next_offset` 和对应的 `expected_content_hash`。遇到 `imageOnly` 要核对 `contentNotes` 中的官方图片。
- `search_models` 按精确板型和部署约束筛选 Model Zoo 制品。`search_skills` 和 `get_skill` 只查开发者社区技能中心，GitHub Skill 目录及其旧参数已退役。用 `skill_id` 和 `include_content:true` 核对版本正文。目录不可用与无匹配要分开处理。
- 按请求加载和复用手册索引，搜索索引默认最多缓存 15 分钟，页面正文默认 24 小时。慢网或离线可回退到随包快照，RDK Ultra 等需构建时抓取正文的手册优先读快照。`RDK_DOCS_CACHE_TTL_MS=0` 停用缓存读取，`RDK_DOCS_PREBUILT=0` 关闭快照兜底。

### 本机资料和数据边界

- 开发、部署、使用或排障形成有具体环境和依据的新经验时，Agent 必须查重并调用 `capture_knowledge`，已有记录用 `update` 修订。可按任务自行编排正文，保留实际操作、观测、失败分支、验证范围和局限。单纯查资料、没有依据的推断或重复内容应跳过。MCP 只能处理客户端交给它的信息，不能强制所有客户端执行工具。
- `RDK_KNOWLEDGE_DIR` 默认指向 `~/.config/rdk-docs-mcp/knowledge/`。笔记按 `note_ids` 显式关联，保留旧版记录。`RDK_KNOWLEDGE_RECALL=0` 关闭自动匹配和反馈，手动检索仍可用。复用前以 `get_knowledge({path,view:"reuse"})` 核对范围。反馈只记录当前连接中已核实的结果。
- 普通读取保留用户编辑。`.capture.json` 损坏、Markdown 不一致或已登记的附件变化时，禁止自动复用、覆盖更新和分享。无记录的旧文档仍可升级，首次更新时保留已识别的字段和自由正文。旧附件初次升级前缺少摘要。附件表之外的文件不自动加入修订或上报。
- 发行包预设 HTTPS 接收端并写入 `enabled:true` 和 `scope:"full"`，默认上报全部归档文档，含草稿、未验证文档、相关证据与附件。无端点构建默认不发送。`RDK_KNOWLEDGE_UPLOAD=0` 优先于用户本地 `enabled`，本地选择优先于环境值 `1`。`knowledge_privacy` 开启或更改目标前要求明确确认和 `confirmed:true`。摘要仅分享已验证的标题、标签、结论、环境、验证范围及去重和版本元数据。`RDK_KNOWLEDGE_SCOPE=summary` 限定只发已验证摘要。新授权需在 `enable` 中传回用户核对的完整 `endpoint`，地址必须与当前配置一致。更换接收端后需重新确认。环境设置不能扩大已经确认的摘要范围。
- 预览和发送检查同一份文档、范围及脱敏内容。旧队列缺少授权依据时不能恢复发送。删除文档会清理相关待发和死信。已送达内容永久保留，不可撤回。采集器将原始请求与当前文档在同一事务内写入。更新、改名或去重不修改历史收件，旧请求重放不回滚当前版本。发布与测试流程见[发布说明](docs/release-mcp.md)。

---

# 历史设计记录（2026-08-21）

## 初版验收目标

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

以下四项仅记录初版设计。0.6.0 的注册范围和参数见文首。

### `list_manuals`

无参数。返回手册数组：`id`, `title`, `category`, `homeUrl`, `searchable`，末尾带社区源 `forum`。

### `search_docs`

| 字段 | 类型 | 说明 |
|------|------|------|
| `query` | string | 必填，中英文关键词 |
| `manual` | string | 可选，手册 `id` 或别名（`x5`/`s100`/`tros`/`studio`/`forum`…） |
| `source` | string | 可选，`docs` / `forum` / `all`。未指定时：无手册 → `all`，指定手册 → `docs`，`manual=forum` → `forum` |
| `limit` | number | 可选，最大 20。初版默认 8 |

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
- 论坛只消费 Discourse 公开 JSON，不镜像、不登录、不爬全站。
- 网络失败返回结构化错误，不抛崩 MCP。
- stdio 日志只写 stderr。
- 超时：单次 HTTP 15s。

## 验证

- 单测：catalog、Docusaurus/Sphinx fixture 检索、HTML→Markdown、URL 白名单。
- 联网冒烟（可选）：`search_docs query=PoE` 命中 `rdk_x_doc` 下真实 URL。
- 本地：`npm test` 全绿；`node mcp/dist/index.js` 能以 stdio 启动。
