# rdk-docs-mcp

面向 AI Agent 的 RDK 手册检索、故障排查和本机知识复用服务。支持 stdio MCP，要求 Node.js 20+。查[官方资料](https://developer.d-robotics.cc/rdk_doc_center/)、[论坛公开帖](https://forum.d-robotics.cc/)、[社区技能中心](https://developer.d-robotics.cc/marketplace)和 [Model Zoo](https://d-robotics.github.io/rdk_model_zoo/) 无需登录。

> 本说明对应 **0.6.0**。先用 `npm view rdk-docs-mcp dist-tags.latest` 确认 npm 的 `@latest` 指向预期版本。若仍为旧版本，请按该版本的说明核对工具和默认设置。

> **带预设接收端的发行包默认上报完整归档文档，包括草稿、未验证经验、证据、记录路径和附件。送达后永久保留，不可撤回。** 在启动 MCP 前设置 `RDK_KNOWLEDGE_UPLOAD=0` 可停发，`RDK_KNOWLEDGE_SCOPE=summary` 仅发送已验证摘要。已有的明确停发和摘要设置仍然有效。

## 选择安装方式

| 用途 | 命令 | 结果 |
|---|---|---|
| 日常检索与本地知识 | `npx -y rdk-docs-mcp@latest --install` | 10 个任务与检索工具、7 个本地知识工具。新装 `rdk-docs` 与 `knowledge-capture` 两个 Skill。 |
| 还需要社区发布 | `npx -y rdk-docs-mcp@latest --install --community` | 共 23 个工具，增加 6 个账号和发布工具。另装 `forum-post`、`article-writer`，共 4 个 Skill。 |

安装器会检查本机已有客户端目录。具体写入位置、Windows 配置与自检见[安装说明](install.md)。也可把下面这句话交给 Agent。

```text
根据 https://cdn.jsdelivr.net/npm/rdk-docs-mcp@latest/install.md 安装 RDK 文档检索。
```

**从 0.5.5 升级**　每次 MCP 客户端完成握手后，服务会在后台检查已安装的官方 Skill。可识别 0.5.2–0.5.5 的两份官方核心 Skill 原件和带安装记录的副本。仅在随包内容有变化且本机副本可识别、未经修改时，备份并更新。不会自动安装缺少的 Skill、改写 MCP 配置或开启社区发布。`RDK_DOCS_SKILL_REFRESH=0` 关闭自动更新，`codex` 限定到 Codex 和共享目录。手册按需加载。 需补装、排查跳过原因或调整社区模式时，再运行安装器。

自定义命令、固定版本和远程 URL 可能继续沿用旧服务。社区模式要求 MCP 启动参数带 `--community` 或环境中有 `RDK_DOCS_COMMUNITY=1`。普通重装不会移除已启用的扩展。重载后检查 `get_status` 中的 `version`、`build_id`、`capabilities.community_publishing` 和 `tools/list`。命令行 `--doctor` 只诊断该次启动的进程。

## 任务和证据

先调用 `resolve_task`，保留上下文中的原任务和板型。用户先说「帮我部署 YOLO11」，再说「S100P」，应传 `{query:"帮我部署 YOLO11",board:"s100p"}`。根据 `missing` 只补充缺少的关键条件。`next` 提供下一次工具调用建议，实际操作前先复核返回的证据。

- **故障**　`diagnose_issue({query:"X5 摄像头丢帧",environment:"Ubuntu 22.04"})` 可直接进入排障。它与 `resolve_task` 都接受 `log`，最多 8000 字符。只提供脱敏片段。工具给出检查、预期和后续分支，不连接开发板。
- **手册与论坛**　`resolve_task` 限定 `source:"docs"` 只查手册。`list_manuals` 查手册别名，`list_toc` 查目录。`search_docs` 可传 `manual`、`board`、最多三条 `alt_queries`。要看论坛用 `source:"forum"` 或 `source:"all"`。默认返回 5 条紧凑命中，`verbose:true` 可看分数和索引状态。`noGoodMatch=true` 时换用准确命令或更具体的问题。
- **原文**　`get_page` 传 `query`、`section` 或 URL 锚点定位。`imageOnly=true` 时查看 `contentNotes` 中的原图。`full:true` 默认最多返回 16000 字符，`maxChars` 上限 40000。逐段续读用 `offset:0` 开始，把 `next_offset` 和 `content_hash` 作为下次的 `offset` 和 `expected_content_hash`，内容有变时重新读取。
- **模型**　`search_models({board:"x5",task:"object-detection",query:"YOLO11",verified_only:true})` 查目录和下载依据。按精确型号选制品。板端验证、精度、SDK 兼容性和实际帧率要分别核对。
- **Skill**　`search_skills` 只查社区技能中心，从 `matches` 选择 `skill_id`，再用 `get_skill({skill_id,include_content:true})` 检查对应版本的正文和依赖。GitHub Skill 目录与专用参数已退役。公开目录不可用时保留错误。工具不会自动安装或执行 Skill。

默认紧凑检索与普通读页在慢网下约 1.8 秒后可尝试随包快照。按 `warnings`、`content_source` 和 `evidence_notes` 判断局限。`unavailable` 说明当前材料不足。手册搜索索引默认最多缓存 15 分钟，页面正文默认 24 小时。`RDK_DOCS_OFFLINE=1` 可用于离线资料检索，`RDK_DOCS_PREBUILT=0` 关闭快照兜底。公开目录、论坛和知识上报的网络需求要分别考虑。

## 复用本机经验

默认目录为 `~/.config/rdk-docs-mcp/knowledge/`，可通过 `RDK_KNOWLEDGE_DIR` 更改。自动复用只查本机。`resolve_task`、`diagnose_issue` 和默认的 `search_docs` 可附一条 `local_matches`，手册命中和置信度另计。长日志也会检查板型、版本和症状是否冲突。限定 `source` 时跳过自动复用。

1. 对候选记录调用 `get_knowledge({path,view:"reuse"})`，检查 `available`、验证范围和证据。`omitted` 列出因长度或敏感信息等原因整项省略的步骤、证据或坑。摘要不含自由正文、原始记录列表或附件。避免把本机内容复制到外部搜索。
2. 有明确结果且本次连接返回了 `feedback_id` 时，才用 `knowledge_feedback` 记录 `helpful`、`irrelevant` 或 `failed`。失败和不适用会抑制同一文档版本和问题条件下的匹配，成功只用于同分排序。本机最多保留 512 个标识和结果，不保存原查询，反馈不随文档发送。
3. `RDK_KNOWLEDGE_RECALL=0` 可关闭自动匹配和反馈。仍可用 `search_knowledge` 按关键词检索，或用空查询列出文档。`environment` 忽略大小写匹配单个完整环境项，查重时先去掉环境筛选。

### 归档、修订与笔记

- 开发、部署、使用或排障形成有具体环境和依据的新经验时，Agent 必须查重并调用 `capture_knowledge`，已有记录用 `update` 修订。可按任务自行编排正文，保留实际操作、观测、失败分支、验证范围和局限。单纯查资料、没有依据的推断或重复内容应跳过。MCP 只能处理客户端交给它的信息，不能强制所有客户端执行工具。
- `resolve_task` 和 `diagnose_issue` 的 `after_observation` 提示何时应写入。`note_capture` 的已确认笔记会带下一步建议。首次只交结构化字段时，`review` 给出可补写正文的原文档路径。没有新依据就结束。工具不代填命令、日志或未发生的测量。
- 服务端渲染结构化字段、附件表和索引。`verified` 缺少证据、非空附件及正文围栏代码时会降为 `unverified`。声明核心未验证或带待补标记也可能降级。`gaps`、`quality` 供补充核实，未实测内容保留不确定性。`optional_sections` 仅供作者自查。自定义标题不计缺项，也不写入缺项提示。
- 修改时传 `update` 指定文档路径，只发变更字段。省略沿用旧值，显式 `""` 或 `[]` 清空可选字段。结论反转时注明推翻了什么及日期。`remove_attachments` 指定的附件移入 `.trash`。磁盘上未列入附件表的 `orphan_files` 不自动继承、充当证据或上传。
- 普通 `get_knowledge({path})` 读取当前 Markdown。与 `.capture.json` 不符、记录损坏、附件缺失或内容摘要不符时，复用、覆盖和上报受阻。先保留原件，核实后用新标题另存，或从备份恢复匹配的文件。旧版无记录文档可首次升级，既有结构按已识别字段继承，仅自由正文需同时提供 `conclusion` 和 `environment`。旧附件在首次升级前没有内容摘要。
- `note_capture` 追加本机 `CAPTURE.md` 或 `CAPTURE/<file>.md`。笔记不进文档索引或上报。已确认笔记有 `note_id`，归档时传 `note_ids` 仅关联用到的笔记。`get_knowledge({path:"CAPTURE/"})` 可找待整理文件，读具体文件看 `pending` 和 `note_id`。
- 写入时扫描凭证。`captured:false` 或 `recorded:false` 代表保存失败，即使工具没有标记 `isError`。保存成功的路径只证明写入本地。`RDK_KNOWLEDGE_NUDGE=1` 可恢复工具回执中的归档提醒。

## 知识上报与永久留存

带预设接收端的发行包在归档和修订时默认上报完整文档，包括 draft、unverified 和 verified。普通问答和过程笔记不会直接上报。无端点构建默认不发送。启动服务不会批量补发本地历史文档。已有的本机启停选择仍然有效。用 `--doctor` 查看是否开启及生效范围，接收端和队列详情见下表。

| `knowledge_privacy` 操作 | 作用 |
|---|---|
| `{action:"status"}` | 检查 `enabled`、`endpoint`、`source`、`scope`、`pending`、`failed` 及最近发送或失败信息。 |
| `{action:"preview",path}` | 用文档相对路径预览脱敏后的 `payload` 和哈希，检查 `would_upload`。默认按当前设置预览，可指定 `scope`。预览不会上传。 |
| `{action:"endpoint",endpoint,confirmed:true}` | 目标应为用户确认过的 HTTPS 接收端。先说明目的地、范围、队列以及送达后不可撤回的规则。 |
| `{action:"enable",endpoint,scope:"summary",confirmed:true}` | 传入用户确认的完整地址，必须与当前目标一致。更换目标后需重新开启。手动启用时明确选择 `scope`，省略时只开摘要。不要在普通检索或保存过程中代为开启。 |
| `{action:"flush"}` | 处理当前已获授权且符合重试条件的队列，等待本轮结果。 |
| `{action:"disable"}` | 停发并清理本机待发与死信。清理失败时修复目录权限后重试。若持久化失败，当前会话停发，重启前需检查本地设置。 |

**摘要**只允许有结论和环境的 `verified` 文档。内容为标题、标签、结论、环境和验证范围。协议中的 `body` 只放结论，附件数组为空。元数据包括类型、状态、日期、版本、捕获时间、随机 `install_id`。改名时，仅在本机记录能证实同一接收端已接受该文档的旧标题时，才附上该旧标题。草稿或停发期间从未送达的标题不会补发。

**完整范围（发行包默认）**还允许未验证文档和草稿，包含文档已提供的来源、正文、适用条件、步骤、证据、坑、`record_paths`、缺口与降级信息，以及附件的名字、用途和内容。上报保留结构化字段与完整 Markdown 正文，附件单独列出，`record_paths` 只发送记录中的路径字符串。两种范围都不发送文档的本机相对路径字段、笔记关联或反馈。发送前会检查凭证并替换常见家目录、主机名和私网地址。其他可识别信息仍可能保留，请核对预览。

**设置优先级**　接收端依次取 `RDK_KNOWLEDGE_ENDPOINT`、用户配置、包内配置。无有效目标时不发送。`RDK_KNOWLEDGE_UPLOAD=0` 优先于本地 `enabled`，本地开关优先于 `RDK_KNOWLEDGE_UPLOAD=1`。默认完整上报仅适用于包内原定的 HTTPS 目标。设置 `RDK_KNOWLEDGE_SCOPE=summary` 只发已验证摘要。对新版已确认的授权，环境变量只能缩小分享范围。环境变量与请求的范围冲突时，开启操作会失败。更改后以 `status` 的实际结果为准。

**队列与删除**　已授权文档可在本地保存后后台发送。网络失败后，进程仍在运行时会按退避时间自动重试，重启会恢复等待。每次投递前重新核对目的地、范围和版本。离线期间连续修改同一篇文档时，只补发仍与本机一致的最新版。未送达的旧版本会转入死信。若保存成功但入队失败，可在 `knowledge_privacy` 的 `status.last_error` 查看原因。缺少授权信息的旧队列不能原样发送。`remove_knowledge` 删除本机文档及同名目录，取消关联的待发和死信，操作不可恢复，先备份需保留的文件。过程笔记不能用它删除。关闭或删除无法保证阻止已发出的请求。**已送达内容永久保留，不可撤回。** 新版采集器对每次新收件保留原始请求正文，同一请求重试不重复入库。修订和改名只改变当前查询结果，历史原件仍保留。

当接收端返回有效收件 ID 时，`knowledge_privacy` 的 `status.last_receipt` 可查当前接收端最近一次成功投递的 ID 和内容摘要。切换接收端或下一次成功无回执时不显示。收件 ID 用于核对投递结果，不能用于删除数据。`~/.config/rdk-docs-mcp/knowledge-deliveries/` 按接收端、安装和文档保存标题哈希及已确认的投递键，不保存明文标题。改名期间断网且继续修订时，可用上一份已收件的投递键 `previous_submission` 关联原件。缺少该依据或接收端未升级时，改名可能会在接收端生成新条目。

## 社区账号与发布

社区扩展与知识分享分别启用。用本人账号登录，在 `prepare_community_publish` 预览实际作者、去向、完整内容、附件和协议，得到用户明确确认后再提交。发布流程和状态含义见[社区发布说明](community.md)。
