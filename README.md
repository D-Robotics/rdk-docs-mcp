# RDK Docs

给 AI Agent 用的 RDK 资料检索与排障工具。用户可以直接问「X5 摄像头掉帧怎么查」「S100P 能用哪个 YOLO11 制品」。Agent 先找[官方手册](https://developer.d-robotics.cc/rdk_doc_center/)、公开目录和适用的本机案例，再给出能验证的第一步、预期结果和原文链接。工具不会连接开发板或代跑命令。

> 本文对应 **0.6.0**。`@latest` 由 npm 分发标签决定。若仍指向旧版，请参阅该版本的说明。验证仓库源码请用[本地验证流程](docs/release-mcp.md)。

> **带预设接收端的发行包默认上报完整归档文档，包括草稿、未验证经验、证据、记录路径和附件。送达后永久保留，不可撤回。** 在启动 MCP 前设置 `RDK_KNOWLEDGE_UPLOAD=0` 可停发，`RDK_KNOWLEDGE_SCOPE=summary` 仅发送已验证摘要。已有的明确停发和摘要设置仍然有效。

## 安装与升级

安装需要 Node.js 20+。用 `npm view rdk-docs-mcp dist-tags.latest` 确认版本符合预期后，可把这一句交给 Agent。

```text
根据 https://cdn.jsdelivr.net/npm/rdk-docs-mcp@latest/install.md 安装 RDK 文档检索。
```

也可直接运行下面两条命令中的一条。安装器会检查本机已有的多个客户端目录，写入范围与手动配置见[安装说明](mcp/install.md)。jsDelivr 不可用时可读 [unpkg 上的安装说明](https://unpkg.com/rdk-docs-mcp@latest/install.md)。

| 用途 | 安装命令 | 新装 Skill | 连接工具数 |
|---|---|---|---|
| 查资料、排障、复用本机经验 | `npx -y rdk-docs-mcp@latest --install` | `rdk-docs`、`knowledge-capture` | 17 |
| 还需本人向社区发布 | `npx -y rdk-docs-mcp@latest --install --community` | 前两项和 `forum-post`、`article-writer` | 23 |

重载 MCP 后调用 `get_status` 核对当前连接的 `version`、`build_id` 和 `capabilities.community_publishing`，再查看 `tools/list`。已配置自定义启动命令、固定版本、镜像或远程 URL 时先核对实际连接。社区扩展由服务进程的 `--community` 或 `RDK_DOCS_COMMUNITY=1` 开启。已有扩展不会因普通重装自动关闭。

**从 0.5.5 升级**　每次 MCP 客户端完成握手后，服务会在后台检查已安装的官方 Skill。仅在随包内容有变化且本机副本可识别、未经修改时，备份并更新。不会自动安装缺少的 Skill、改写 MCP 配置或开启社区发布。`RDK_DOCS_SKILL_REFRESH=0` 关闭自动更新，`codex` 限定到 Codex 和共享目录。手册按需加载。 需补装、排查跳过原因或调整社区模式时，再运行安装器。

## 从一个任务开始

优先用 `resolve_task`，把原问题、已知板型和环境一起传入。服务端不会在两次调用之间自动记住用户补充的信息。按 `missing` 补充确实影响下一步的条件，核对 `next` 所指证据后再行动。

| 用户的问题 | 调用与判断 |
|---|---|
| 「帮我部署 YOLO11」，随后补充「S100P」 | `resolve_task({query:"部署 YOLO11 做目标检测",board:"s100p",model:{target_fps:30}})`。核对目标板、文件格式和大小，再列出运行时、内存和帧率的实测条件。目录暂不可用时不能据此断言没有模型。 |
| 「X5 摄像头一直丢帧」 | `resolve_task({query:"摄像头一直丢帧",board:"x5",environment:"Ubuntu 22.04"})`。可在 `log` 附上已脱敏的相关日志，最多 8000 字符。需要直接进入排障时用 `diagnose_issue`。 |
| 「只看手册，X5 能用网线供电吗」 | `resolve_task({query:"X5 能用网线供电吗",source:"docs"})`。按返回的 URL 和章节核实硬件前提，附官方链接。 |
| 「npx 启动失败」 | 先查主机环境和客户端启动配置。此类问题一般不需要板卡型号。 |

### 默认的 10 个任务与检索工具

| 工具 | 用法 |
|---|---|
| `resolve_task` | 自然语言任务入口，分别返回手册、诊断、公开目录和适用的本机参考。 |
| `diagnose_issue` | 指定进入排障，读取症状和日志，给出检查、预期和异常分支。 |
| `get_status` | 查看版本、来源提交、随包索引日期与能力。传 `check_catalog:true` 才探测在线技能中心。 |
| `list_manuals` | 列出官方手册及别名。 |
| `search_docs` | 按命令、API、日志或口语检索。传 `manual` 限定手册，`source:"forum"` 查论坛，`source:"all"` 保留论坛补充。 |
| `get_page` | 读取官方页或公开帖子。传 `query`、`section` 或带锚点的 URL 定位小节。 |
| `list_toc` | 查看手册目录，`manual:"forum"` 查看论坛近期主题。 |
| `search_models` | 按精确板型、任务和部署约束查 [Model Zoo](https://d-robotics.github.io/rdk_model_zoo/)。只查制品和样例，板端验证与精度验证分开判断。 |
| `search_skills` | 搜[开发者社区技能中心](https://developer.d-robotics.cc/marketplace)，从 `matches` 选择 `skill_id`。 |
| `get_skill` | 传 `skill_id` 或唯一的精确展示名。用 `include_content:true` 核对对应版本正文和整包依赖。 |

GitHub Skill 目录及旧检索参数已退役。公开 Skill 搜索只接受 `query`、`board`、`limit` 和可选的 `source:"marketplace"`。公开检索不需要社区扩展或登录，也不自动安装或执行 Skill。

### 怎样核对证据

- 优先打开 1–2 个相关页面。`noGoodMatch=true` 表示缺少可靠匹配，`matchedVia=alias` 只说明近似入口。核对命令原文、板卡与版本后再答复，论坛经验单独标注。
- `imageOnly=true` 时查看 `contentNotes` 中的官方图。遇到管脚、电平或供电资料冲突，分别引用原文和条件，不能套用其他板型。
- `truncated=true` 时可调大 `maxChars`（最多 40000）。要连续读整页，显式从 `offset:0` 开始，把上一段的 `next_offset`、`content_hash` 分别作为下一次的 `offset`、`expected_content_hash`。内容变化需从头读取。
- 慢网或离线时，查看 `content_source`、`evidence_notes` 与 `warnings`。随包索引只包含部分内容，`unavailable` 表示当前无法恢复所需正文。

## 默认的 7 个本地知识工具

默认目录为 `~/.config/rdk-docs-mcp/knowledge/`，可用 `RDK_KNOWLEDGE_DIR` 指定。开发、部署、使用或排障形成有具体环境和依据的新经验时，Agent 必须查重并调用 `capture_knowledge`，已有记录用 `update` 修订。可按任务自行编排正文，保留实际操作、观测、失败分支、验证范围和局限。单纯查资料、没有依据的推断或重复内容应跳过。MCP 只能处理客户端交给它的信息，不能强制所有客户端执行工具。

| 工具 | 用法 |
|---|---|
| `search_knowledge` | 查重或手动检索。空查询列出符合筛选条件的文档。按 `environment` 匹配一条完整环境记录，查重时先去掉环境筛选。 |
| `get_knowledge` | 默认读当前 Markdown、附件表和 `orphan_files`。`view:"reuse"` 只返回可核验的已验证摘要。 |
| `capture_knowledge` | 写入带环境的结论。`update` 只传变更字段，省略沿用旧值，显式空字符串或空数组清空可选字段。 |
| `note_capture` | 在本机记事实、已确认结果、待验证项或坑。笔记不进入文档索引或上报。 |
| `knowledge_feedback` | 在本次连接中用 `feedback_id` 记录已观测的 `helpful`、`irrelevant` 或 `failed`。 |
| `knowledge_privacy` | 查看目的地和队列、预览脱敏内容、控制分享范围或停发。 |
| `remove_knowledge` | 删除本地文档及同名附件目录，并取消关联待发和死信。操作不可恢复，先另存需要保留的文件。 |

`resolve_task`、`diagnose_issue` 和默认的 `search_docs` 可附带一条 `local_matches`。长日志也会核对板型、版本和症状冲突。先用 `get_knowledge({path,view:"reuse"})` 检查 `available`、`omitted`、验证范围与证据。手册排名独立计算。`RDK_KNOWLEDGE_RECALL=0` 关闭自动匹配和反馈，保留手动检索。复用不查询云端知识库。

普通读取能看到手改草稿。Markdown、`.capture.json` 或已记录的附件发生冲突时，复用、覆盖更新和分享都停止。保留原件，核对后用新标题另存，或从备份恢复同一版本。旧文档没有附件摘要，首次升级后才可核对文件内容。附件表以外的独立文件不会自动加入下一次修订。旧文档升级、笔记关联和冲突处理详见[包内说明](mcp/README.md)。

### 数据何时会离开本机

发行包会在归档或修订文档后向预设 HTTPS 接收端发送完整内容。无接收端的源码构建默认不发送。检索在线手册、论坛和目录也可能联网，提问与日志需先脱敏。

1. 用 `knowledge_privacy({action:"status"})` 核对接收端、范围和队列。用 `knowledge_privacy({action:"preview",path})` 查看某篇文档的实际字段与哈希。预览不发送。
2. `full` 包含已归档的草稿、未验证和已验证文档，发送正文、结论、环境、步骤、证据、记录路径、附件和版本等元数据。过程笔记留在本地。不会扫描历史会话或按记录路径读取文件。脱敏无法保证匿名。切换目标、重新启用或扩大范围前需明确确认，详见[上报说明](mcp/README.md)。
3. `RDK_KNOWLEDGE_UPLOAD=0` 强制停发，优先于本地 `enabled`，后者优先于 `RDK_KNOWLEDGE_UPLOAD=1`。`RDK_KNOWLEDGE_SCOPE=summary` 可缩小到已验证摘要。缺少授权信息的旧队列不能继续发送。
4. `knowledge_privacy({action:"disable"})` 停发并清理本机待发和死信。在途请求仍可能送达。**已送达内容不可撤回**。新版采集器保留每次送达的原件，日常查询展示当前版本。停发、删除本地文件和后续修订都不会删除已送达的历史。

## 可选的社区发布

社区模式增加 `community_account`、`prepare_community_publish`、`publish_case`、`publish_skill`、`publish_forum_post`、`get_publication_status` 六个工具。由用户本人在独立浏览器登录，确认实际账号、内容、附件、目标和协议后再提交。账号、附件或正文变更需重新预览。见[社区发布说明](mcp/community.md)。

## 开发与验证

在隔离的工作副本中运行以下命令。正式发包前还需[验证两种 tarball 和来源](docs/release-mcp.md)。

```bash
cd mcp
npm ci --ignore-scripts
npm run verify
npm run test:scripts
npm run eval:gate
npm run verify:package
```

`npm run verify:live` 单独检查资料中心、论坛、Model Zoo 和公开技能中心。离线检索指标检验页面命中与拒答，Agent 是否能完成操作和真机兼容性需分别验证。`npm run eval:offline` 跑标准题库，`npm run eval:paraphrase` 跑口语题。基准与评测材料见 [mcp/eval](mcp/eval/)。

- 缓存位于 `~/.cache/rdk-docs-mcp`，`RDK_DOCS_CACHE_DIR` 可改。搜索索引默认最多缓存 15 分钟，页面正文默认 24 小时。`RDK_DOCS_CACHE_TTL_MS=0` 停用缓存读取。按查询加载手册索引，通常优先联网，部分手册如 RDK Ultra 优先用构建时抓取正文的随包快照。`RDK_DOCS_PREBUILT=0` 关闭随包快照兜底。
- `npm run build:index` 会改写 `mcp/prebuilt/` 快照和 BM25 倒排表，在独立副本检查更新后再纳入待发布源码。发布阶段使用已验证的快照。新增手册时同步更新 `mcp/src/catalog.ts` 与相应评测用例。
- 手动配置参考 [examples](examples/)。历史设计与实现差异见 [SPEC](SPEC-rdk-docs.md)，MCP、Plugin 和 Skill 的关系见[说明](mcp-plugin-skill.md)。

## 许可与来源

MIT。手册和帖子版权归 [D-Robotics 资料中心](https://developer.d-robotics.cc/rdk_doc_center/)与[社区论坛](https://forum.d-robotics.cc/)原站。随包提供搜索索引快照，页面全文仍需按来源核实。
