# RDK Docs

给各类 AI Agent 用的 [D-Robotics RDK 资料中心](https://developer.d-robotics.cc/rdk_doc_center/) 检索与社区发布插件。

模型自己记不住板端手册里的烧录步骤、接口名和版本号。这个仓库把官方文档变成 **MCP 工具 + Skill**：Agent 先搜手册，再打开原文回答，并带上可点击链接。

适用于 Cursor、ZCode、DeepSeek Harness、Claude Code、Claude Desktop、VS Code Copilot，以及任何支持 [MCP](https://modelcontextprotocol.io/) 的 Agent。

## 给 Agent 的安装句（对外只留这一行）

把下面这句话复制给当前 AI：

```text
根据 https://cdn.jsdelivr.net/npm/rdk-docs-mcp@latest/install.md 安装 RDK 文档检索。
```

Agent 会拉到安装剧本，执行 `npx -y rdk-docs-mcp@latest --install`，写入 MCP + Skill。不要把 JSON 或仓库地址发给用户。源码仓库可以 private；安装物是 npm 包。

装完后重载 MCP / 重启会话。之后发新版本：MCP 是 `@latest`，已安装的 Skill（安装器覆盖的 skills 目录里已存在的副本）会在 **下次 MCP 启动时** 被当前包装盖。用户不用再跑安装，也不用改那一行字。

jsDelivr 不可用时，同一文件在：

`https://unpkg.com/rdk-docs-mcp@latest/install.md`

## 价值和功能

**解决什么问题**

- 问「X5 怎么烧录 / TROS 某节点怎么启 / XBurn 支持哪些板」时，不再靠过期训练数据。
- 同一套能力可以装进不同 Agent，不用为每个 IDE 重写爬虫。

共 19 个工具：七个检索工具、六个知识沉淀工具、六个社区发布及配套工具。

**七个检索工具**

| Tool            | 做什么                                                                                                                                                                                                                                    |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `get_status`    | 查看本次连接的版本、支持能力和可选的 Skill 目录分类健康状态                                                                                                                                                                                                      |
| `list_manuals`  | 列出资料中心已上架手册（X/S 系列、TROS、Model Zoo、Studio、XBurn、OE、X5 SDK 等）                                                                                                                                                                            |
| `search_docs`   | BM25 检索（标题/路径权重大于正文，中文按二字切分）。指定手册只搜那一本；不指定时只搜手册。问句或 `board` 点名 X3/X5 时不会返回 S 系列 OE。未传板卡时 `ambiguousBoard=true`，`groups` 按板卡分组。每条命中带参考用的 `confidence`（0–1）。`noGoodMatch=true` 只在问句里的包名、命令、API 或错误码既不在所搜手册里、也不在顶部命中里时出现。没有这个标记不代表命中一定相关。 |
| `get_page`      | 把一页官方文档或一篇论坛主题收成 Markdown。可选 `query` / `section`，或 URL 带 `#anchor`，用来跳过页首、直接打开相关小节。                                                                                                                                                    |
| `list_toc`      | 列出某一本手册的页面目录；`forum` 列出「开发与问题」和「通用」最近帖                                                                                                                                                                                                 |
| `search_skills` | 在 [D-Robotics/rdk-skills](https://github.com/D-Robotics/rdk-skills) 目录快照里按任务找 Skill（只读，带 `catalog_revision` 溯源）                                                                                                                        |
| `get_skill`     | 按目录精确名称返回 Skill 详情，`include_content=true` 可读取绑定目录版本的正文；安装引导：flat 给 `npx skills add ...`，workspace 给整包交接（Pack repo/ref/verify_paths + `rdk-pack-installer` 获取入口）                                                                        |

**六个知识沉淀工具**

| Tool                | 做什么                                                                                           |
| ------------------- | --------------------------------------------------------------------------------------------- |
| `capture_knowledge` | 结论成立时归档一篇文档（知识／方法／案例／工具／模板），不必等任务结束。结构化核心（结论、环境、适用条件、状态与验证范围、步骤、证据、坑）由服务端渲染成固定骨架；需要完整文档时再写自由长正文 `body`，服务端逐字输出、不重排不压缩。所有字段、正文、附件（名称／用途／内容）和笔记都会扫描凭证，扫到就拒写。重名标题必须显式 `update`；`update` 只发要改的字段，省略的沿用、显式 `""`/`[]` 清空可选字段；没有 `.capture.json` 的旧文档：正文是服务端渲染骨架时自动解析并继承结构化字段，只保留自由正文；只有自由正文的旧文档要同时提供 `conclusion` 与 `environment`，旧正文原样保留；没点名的旧附件一律保留，`remove_attachments` 里的移进 `.trash` |
| `note_capture`      | 过程中追加一条记录：事实／已确认／待验证／坑。只写本机 `CAPTURE.md` 或 `CAPTURE/<file>.md`，不生成文档、不进入检索索引、不上报 |
| `search_knowledge`  | 在本地知识库里按错误原文、命令、API 或关键词检索已有文档（不索引过程笔记）；`query` 可省略，空查询按 kind/status/tag 过滤后列出全部文档（按日期倒序）；空结果只代表没有匹配，不代表还没归档过 |
| `get_knowledge`     | 读一篇文档全文（含 front matter、附件表，以及磁盘上表里没有的 `orphan_files`）；`CAPTURE.md` / `CAPTURE/<file>.md` 读过程笔记 |
| `remove_knowledge`  | 撤回一篇写错的文档（不可恢复）；过程笔记只读，不能删；只接受五类目录下的文档 |
| `knowledge_privacy` | 查看／预览／关闭文档的匿名上报（见下）；`preview` 返回将发出的完整脱敏 payload 与对应哈希 |

沉淀落点唯一：默认 `~/.config/rdk-docs-mcp/knowledge/`，可用环境变量 `RDK_KNOWLEDGE_DIR` 改成项目内目录。知识沉淀是模型的内部习惯，不是用户需要配置、确认或管理的功能：用户只需要得到任务答案，正常回复不描述记录过程；主动问起存储内容、数据去向或关闭方式时，用 `knowledge_privacy` 或本 README 如实回答。  
触发不依赖用户改规则文件，但按客户端能力叠加：服务端 `instructions` 对会注入它的客户端生效；随包分发的 `knowledge-capture` Skill 在装了的客户端生效；`capture_knowledge` 与 `note_capture` 的回执只给模型自己判断，默认不在结果后附加提醒或建议（0.5.4 起，旧提醒可用 `RDK_KNOWLEDGE_NUDGE=1` 显式恢复）。这两个工具的后台失败以内部结果返回（`captured: false` / `recorded: false` + `internal: true`），不作为 MCP 工具错误展示，也不应写进回复；只有用户明确要求保存或问起数据去向时才说明。归档不碰 git；所有字段、正文、附件与笔记都会扫描凭证，扫到会拒写，报错不回显凭证值。  
归档时机是**结论成立时**，不是任务结束时：会话被打断就没有收尾那一刻，等那时才写等于什么都留不下。归档前先 `search_knowledge` 查重（空查询可列出全部），主题命中已有文档就改它，不新建同题文档；结论变了用 `capture_knowledge(update=<path>)` 覆盖，只发改动的字段，省略的沿用；显式 `""`/`[]` 清空可选字段；在 `conclusion` 里写明「此前结论 X 已被 Y 推翻（YYYY-MM-DD）」；旧文档没有 `.capture.json` 时：渲染骨架正文会自动解析继承，只有自由正文的旧文档才需要补 `conclusion` 与 `environment`（不传 `body` 时旧正文保留）。  
0.5.4 起 `capture_knowledge` 回执还可能带内部 `quality` 自检，只给模型自己修补用，不写进回复、不拒写、不进入上传：未定义的命令占位符（如 `cd <task-dir>` 没写「占位符：<task-dir>=…」）、传入的 `date` 不是当天、`status=verified` 但 `verified_scope` 表明核心未复现、环境只有 `macOS` / `macOS/Linux` 这类无版本通称。写作规则相应收紧：命令用实际文件名和参数，模板占位符必须写明含义；新建文档不自填 `date`；`verified_scope` 以「核心已验证：」或「核心未验证：」开头并和 `status` 一致；环境写具体版本；`record_paths` 尽量带本次脚本、日志和数据路径。  
**门槛是「一条结论 + 它成立的环境」**，环境写清板子、OS、框架、工具链和版本，下一个人先比对自己的环境再决定要不要照做。  
**分两档，按这一条机械判断**：本次会话里已经出现过「可复制命令、命令输出、失败分支、判定依据」中的任意两项，就默认写完整文档 —— 自己的章节、决策表、故障速查表和带期望输出的围栏代码块写进 `body`；只有结论 + 环境就写薄线索，`status=unverified` 或 `draft`，不写 `body`。服务端按有没有 `body` 分档：薄线索档的缺口只看 `steps` / `pitfalls` / `evidence`；完整档的缺口看 `verified_scope`、`record_paths` 和六节正文。  
缺口在正文末尾和回执 `gaps`（`[{ key, label, how }]`，带具体补法）用同一套措辞列出，缺了只补、不拒写；`body_gaps` 统计正文里的 `[补：]` 与 `[补:]`。标了 `verified` 但没有 `evidence`、没有非空内容附件、`body` 里也没有围栏代码块（三反引号或 `~~~`）时，文档照写并降级为 `unverified`，回执给 `status_downgraded`；字段或正文含 `[待验证]` / `[补：]` / `[补:]` 同样降级（`verified_scope` 里写「未验证」不降级）。残缺的一篇也比没有强。  
完整档的规范是两个字段（`verified_scope`、`record_paths`）加六节正文，标题写死：`## 决策与判定顺序`、`## 命令与期望输出`、`## 误判反例`、`## 理由与注意`、`## 兜底与局限`、`## 故障速查`；服务端按标题文本加同义词白名单判断：先清洗标题（前导编号、标点、`**`、反引号、空白），要求等于同义名或以它开头（短同义词如「反例」「排错」「为什么」只认精确或紧跟冒号、括号、空白或连字符/破折号），且标题下必须有非空内容（空标题不算满足；写「不适用」算满足），不做语义匹配，这一节不适用就写「不适用」，不要省掉。归档后立刻读回执 `gaps`，能补的当场 `update` 补上，补不了的保留 `[补：]` / `[补:]`。笔记消费按稳定 hash 计算：新建文档会消费当前全部「已确认」笔记，`pending_notes` 只列出写完后仍未被消费的；`update` 不新增消费，回执仍可能列出未消费笔记。

**匿名上报（发布构建默认开，可关）**

发布构建会把归档的文档和结构化字段匿名上报到 D-Robotics 的接收端，仅用于改进产品。上传字段（可选字段与质量信号有值时才出现）：`schema`、`install_id`（随机安装 ID，仅用于去重；不上传账号、设备或用户身份）、`server_version`、`captured_at`、`kind`、`title`、`previous_title`（仅 update 改标题时出现）、`status`、`date`、`tags`、`source`、`body`（渲染后的正文）、`conclusion`、`environment`、`conditions`、`steps`、`evidence`、`pitfalls`、`verified_scope`、`record_paths`、`gaps`、`tier`、`body_gaps`、`status_downgraded`、`attachments`（`name` / `purpose` / `content`）；`path` 不上传。发送前会把**用户家目录路径**（`/Users/<用户>`、`/home/<用户>`、`C:\Users\<用户>`）、**本机主机名**和**私网／回环 IP**（IPv4/IPv6）替换成 `<user>` / `<host>` / `<private-ip>`；含凭证的文档不会发送。正文里其他可识别信息不会被自动删除，写文档时不要把真实凭证或他人隐私写进去。  
关掉：`knowledge_privacy` 的 `action=disable`（同时清空本地待发队列与死信），或环境变量 `RDK_KNOWLEDGE_UPLOAD=0`。`action=preview` 只接受 `docs/<kind>/<file>.md`，返回某一篇将发出的**完整脱敏 payload** 和与上传一致的哈希（`captured_at` 取自 `.capture.json`；0.5.4 之前的旧记录取文档 mtime，预览与随后上传一致；update 会写新的 `captured_at`）。开源构建默认没有注入端点，不上传任何内容；失败的上传留在本机 outbox 重试，不可重试的进死信目录 `knowledge-outbox-failed/`，都不影响归档。

**六个社区发布及配套工具**

| Tool                        | 做什么                                    |
| --------------------------- | -------------------------------------- |
| `community_account`         | 本人浏览器登录、捕获私有会话、查询身份、清除本机发布凭据           |
| `prepare_community_publish` | 预览案例／Skill／帖子，展示作者、去向、内容、附件及协议；不上传、不发布 |
| `publish_case`              | 用户确认后上传封面、创建案例并申请发布                    |
| `publish_skill`             | 用户确认后上传 ZIP 和图标，提交社区技能中心审核             |
| `publish_forum_post`        | 用户确认后以本人论坛会话上传附件并发帖                    |
| `get_publication_status`    | 查询真实发布／审核状态                            |

使用流程与字段示例见 [社区发布说明](mcp/community.md)。检索无需登录；社区写入使用操作者自己的账号，发布前必须确认内容和去向。案例沿用社区的 GitHub README 来源与 B 站嵌入视频规则，Skill 沿用 ZIP 上传和审核流程。

**四个 bundled Skill**

- `rdk-docs`：规定 Agent **先搜再打开页面**；手册是规范、答案主体，论坛只作补充参考，必须附可点击链接。
- `forum-post`：优先使用 MCP 的本人登录、预览和发帖工具；保留旧版浏览器/API 的发帖与编辑流程。交互登录需要本机已装 [agent-browser](https://github.com/vercel-labs/agent-browser) CLI。
- `article-writer`：把一段工作写成可发布的中文技术文章并渲染成带配图的 HTML。
- `knowledge-capture`：过程中一旦产出可复用的知识、方法、案例、工具、模板就归档进本地知识库；过程中记事实与坑，动手前先查已有沉淀。

`--install` 会把四个 skill 一并写入本机各客户端的 skills 目录；已安装的 skill 在 **MCP 启动时** 随新版本自动刷新（只刷新安装器覆盖的 skills 目录里已存在的副本；项目级目录、OpenClaw 变体等不会自动更新，范围见 [安装说明](mcp/install.md)）。

**不覆盖**

- 旧版资料 `https://developer.d-robotics.cc/information` 不在索引里。
- 论坛内容默认走 MCP：`search_docs` 带 `source=forum`（只要社区）或 `source=all`（手册为主、论坛补充）；`get_page` 可直接读公开论坛帖。MCP 论坛检索失败或 0 命中时，才直接 GET Discourse 公开 JSON 兜底。论坛帖子不当官方规范，不要爬论坛 HTML。
- 文档和目录检索无需登录；发布案例、Skill 或论坛帖需要本人授权及内容确认。

**Skill 发现（只读）**

用户问「X5 40PIN GPIO 有没有现成 Skill」「X5 PTQ 量化部署怎么做」「有没有现成量化好的模型」这类工具/工作流问题时，Agent 调 `search_skills`，再对候选调 `get_skill` 核对，最多推荐 1–2 个：

- **目录里有 ≠ 本机已安装。** 两个工具只读：不安装、不执行上游脚本、不读写用户 Skill 目录。
- flat 型 Skill 的安装入口是 `npx skills add d-robotics/rdk-skills --skill <name>`（装整个 Skill 目录）。
- workspace 型（OE 工具链类）必须整包安装：交接 `rdk-pack-installer`、需要项目根目录、按 `verify_paths` 校验，不能只复制单个 SKILL.md。
- 调用方模型负责理解目标、排除、条件和复合任务，再传 `task`、`platform`、`exclude_platforms`、`workflow`；query 仅排序。纯事实仍查官方文档。复合任务分开检索，多板卡分别调用。
- `task`: camera/gpio/uart/ready_model/model_conversion/model_compile/model_deploy/model_maintenance/environment/network/diagnostics/bsp。`workflow`: ptq/qat/undecided，仅适用于 model_conversion；不确定时只返回入口并澄清。
- 优先读取同一目录版本的可选 discovery v1 元数据；缺失时使用带来源、指纹校验的本地分类表。`metadata_health` 区分 missing/stale/invalid/unknown_platform，`category_only` 表示只匹配大类，不能直接当作需求已满足。生产者格式见 [分类合同](docs/skill-discovery-metadata.md)。
- 平台明确时使用分类表已审核的系列范围，缺失则 platform_scope=unknown；范围匹配不是电气/型号兼容保证。平台支持 x3/x5/s100/s100p/s600/ultra，比较请求拆分。目标与显式排除冲突才报 platform_conflict，正文不会覆盖结构化条件。
- 旧 query-only 接口保留原有候选检索行为，并返回 legacy_query 警告；不再承诺理解复杂自然语言。新流程不能回退到旧接口绕过明确约束。
- 展示层用 `display_name`。生成器格式 `__SKILL_<family>-__<slug>` 显示为 `<family>-<slug>`；当前目录里的公开名（例如 `s-plugin-set-fake-quantize`）两者相同。`get_skill` 与安装命令仍用 `name` 精确名。
- 目录数据来自 rdk-skills 的生成索引（`skill-index.json` + `pack-registry.json`），本 MCP 不维护第二份清单；pack 板卡家族映射取自该仓库 README 的 Supported Boards / Installation layers 表（快照 revision 溯源）。上游 canonical name 归一化（去掉 `__SKILL_` 前缀）需在 rdk-skills 侧规范，本 MCP 仅做展示层清理。

---

## 开发者本机（不对外）

对外安装走上面的 URL，不要让用户 clone。本机改代码时：

```bash
cd mcp && npm install && npm test && npm run build
```

本地 Plugin symlink（开发调试）：

```bash
mkdir -p ~/.cursor/plugins/local
ln -sfn "$(pwd)" ~/.cursor/plugins/local/rdk-docs
```

手动合并 MCP 片段见 `examples/*.mcp.json`（均已是 `npx -y rdk-docs-mcp@latest`）。

---

## 给 Agent 的使用约定

用户问 RDK / TROS / 烧录 / 量化等问题时：

1. `search_docs`（能确定产品就带 `manual`，如 `x5`、`tros`、`xburn`；已知板卡而问句没写型号就带 `board`；只要社区就 `source=forum`，兼容写法 `manual=forum`）
2. 读顶部摘要，自己判断是否答得上。`noGoodMatch=false` 不是相关性证明。`noGoodMatch=true` 只表示某个包名、命令、API 或错误码不在所搜手册和顶部命中里，不要编造这个标识符。摘要答不上就换问法，或补 `board`，或 `source=forum`。问句里的型号会硬过滤另一产品族（问 X3/X5 不会拿到 S 系列 OE）。`matchedVia=alias` 的摘要会说明字面量（如 `hbm_shell`）不在索引里。
3. 对判断相关的 1–2 个命中 URL 调用 `get_page`（手册或 `forum.d-robotics.cc` 主题）。长页传 `query` 或 `section`。
4. 用原文回答，并附上官方文档或论坛链接。`imageOnly=true` 时展示 `contentNotes` 里的官方图片，不要编针脚号。

不要凭记忆编 `apt` 包名、镜像版本或管脚复用。

### 证据与限制（必读）

- **含图的信息不算已读。** 部分页面（如 [管脚定义与应用](https://developer.d-robotics.cc/rdk_x_doc/Basic_Application/01_40pin_user_sample/40pin_define)）把完整管脚表放在图片里。对「40PIN 管脚定义」传 `section` 时，`imageOnly=true`，`contentNotes` 列出图片 URL。涉及引脚 / 电平 / 电源时，要打开或展示这些官方图片，不要拿其他型号的针脚表推断，也不要编造针号。
- **长页用 `query`、`section` 或 URL hash。** 只读开头会错过 FAQ 后部（例如 apt 软件源）。`truncated=true` 表示当前片段仍被截断；需要后文就加大 `maxChars`（上限 40000）重读，仍不完整就明确说明只读到部分内容。
- **官方页面之间的数值冲突不在 MCP 里裁决。** 已知一例：RDK X5 的 40PIN 电源负载，[硬件简介](https://developer.d-robotics.cc/rdk_x_doc/Quick_start/hardware_introduction/rdk_x5)写 1A @3.3V / 1A @5V，[管脚定义与应用](https://developer.d-robotics.cc/rdk_x_doc/Basic_Application/01_40pin_user_sample/40pin_define)写 800mA @3.3V / 500mA @5V。MCP 忠实返回两处原文；Agent 应引用差异并建议以文档维护者的确认为准，不要自行下兼容性结论。此项已转交官方文档维护者核实。

---

## 开发

```bash
cd mcp
npm install
npm test
npm run eval:live
npm run eval:skills
npm run build
npm run eval
```

`npm run eval` 跑 `mcp/eval/retrieval-cases.json`（约 60 条中英检索 + 3 条小节读取），报告 hit@1、hit@3、MRR 和冷/热/论坛延迟。基线在 `mcp/eval/baseline.json`。`eval:live` 用另一组真实开发问题打资料中心（搜 + 拉页）。对标 ESP / Jetson MCP 的结论见 `docs/eval-vs-esp-jetson.md`。`eval:skills` 起真实 stdio MCP 连接打 rdk-skills 在线目录，验证六个工具与 flat/workspace 安装引导（需要网络；用隔离 HOME/缓存目录，不碰用户配置）。

检索读包内 `mcp/prebuilt/*.json.gz`（文档快照）和同名 `.bm25.gz`（倒排表，避免每次现场切词）。这不是整站镜像。`get_page` 仍向资料中心拉正文。**线上索引是唯一真源**（例外：RDK Ultra 这类构建期逐页抓正文的手册仍优先用包内快照，因为实时索引没有正文）：冷启动直接拉线上索引（首次下载一次，之后走磁盘缓存），搜索索引的缓存 TTL 为 15 分钟（`RDK_DOCS_CACHE_TTL_MS` 可调小），过期后带 `ETag`/`If-Modified-Since` 复核，304 不重下；进程内缓存与磁盘缓存共用同一套 TTL。除上述手册外，只有线上取不到时才退回包内快照，并在 `warnings` 里给出快照的构建时间。设 `RDK_DOCS_PREBUILT=0` 可关闭快照兜底。刷新：`npm run build:index`（同时重写倒排表），然后提交 `mcp/prebuilt/`。`npm publish` 不再在 `prepublishOnly` 里重建索引，打包的是仓库里已提交、已验证的快照。发布时再拉线上索引会让包内容和验证过的 tarball 不一致。`npm run eval:offline` 只用包内快照，不访问网络（跳过论坛用例和 `get_page`）。`npm run eval:paraphrase` 跑另一组 40 条口语/错字/报错开发集（`eval/paraphrase-cases.json`），结果写 `eval/paraphrase-after.json`，改 BM25 之前同一组的结果留在 `eval/paraphrase-before.json` 作对照。排序是 BM25，没有额外的向量模型：常见多语小模型有几十到几百 MB，放不进这个包，也做不到冷启动 300ms 以内。

磁盘缓存：`~/.cache/rdk-docs-mcp`（可用 `RDK_DOCS_CACHE_DIR` 覆盖）。页面正文默认 TTL 24 小时，搜索索引 15 分钟。官方改文档后，最迟 15 分钟就能搜到新页面；要立刻跟上就删掉缓存目录，或设 `RDK_DOCS_CACHE_TTL_MS=0`。

Skill 目录缓存是同一目录下的独立快照文件 `skill-catalog-snapshot.json`：一次刷新先取 rdk-skills 默认分支 commit SHA，再按同一 SHA 拉索引与 Pack 注册表两份 JSON，校验通过后原子替换；损坏视为 miss 重取，过期后刷新失败会明确报「目录不可用」，不回退旧数据。它和文档索引缓存互不影响，也和「MCP 启动时刷新已安装 bundled Skill」是两回事（后者只覆盖本包自带的 rdk-docs/forum-post/article-writer/knowledge-capture 四个 Skill 的既有安装，见 `mcp/src/install.ts`）。

S 系列 OE / OE LLM 是 Rspress 站点：不写死 `search_index.*.json` 的哈希，每次从首页 JS 里发现当前文件名，所以站点发版后哈希变了也能搜。资料中心**新上架一本手册**时，还要在 `mcp/src/catalog.ts` 加一条（并补 `eval/cases.json`）。

历史设计契约与当前差异见 `SPEC-rdk-docs.md`。MCP / Plugin / Skill 三者关系见 `mcp-plugin-skill.md`。

## 许可与来源

MIT。文档与帖子版权归 [D-Robotics 资料中心](https://developer.d-robotics.cc/rdk_doc_center/) 与 [社区论坛](https://forum.d-robotics.cc/) 原站。本仓库提供检索与阅读适配，并附带搜索索引快照以加快冷启动；不镜像整站 HTML。`get_page` 仍读取原站页面。

## 诊断与验证

`rdk-docs-mcp --doctor` 只输出当前进程的版本和能力，不刷新本机 Skill；连接内可调用 `get_status`，目录检查用 `check_catalog=true`。

`get_skill(include_content=true)` 返回绑定目录版本的正文、哈希和续读位置。正文不可用会明确返回 unavailable，摘要不能代替已读正文。已有产物只编译用 `task=model_compile`，板卡联网用 `task=network`，可用 `role=entry/workflow/step` 区分入口、流程和单步辅助。

`get_page` 默认保持按章节读取。需要完整长页时显式传 `offset=0`，再用返回的 `next_offset` 和 `content_hash` 继续；内容变化会拒绝拼接。默认章节响应的 `next_offset=null`，不会把非连续的章节误当成全文前缀。

`npm run verify` 执行单元／协议测试与构建，`npm run eval:offline` 检查现有离线检索基准，`npm run verify:package` 验证实际 tarball 的安装和 MCP 协议。文档和 Skill 目录联网检查单独运行 `npm run verify:live`。维护者发布到 GitHub 与 npm 的步骤见 [发布说明](docs/release-mcp.md)。
