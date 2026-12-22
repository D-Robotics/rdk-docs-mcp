# rdk-docs-mcp

检索 [D-Robotics 资料中心](https://developer.d-robotics.cc/rdk_doc_center/) 与 [社区论坛](https://forum.d-robotics.cc/)，在 [开发者社区技能中心](https://developer.d-robotics.cc/marketplace) 里发现 Skill（只读），并以使用者自己的账号发布社区案例、Skill 和论坛帖子。0.5.5 共 23 个工具。社区发布前先预览并取得使用者确认，详见 [社区发布](community.md)。

给 Agent 这一句：

```text
根据 https://cdn.jsdelivr.net/npm/rdk-docs-mcp@latest/install.md 安装 RDK 文档检索。
```

或本机直接：

```bash
npx -y rdk-docs-mcp@latest --install
```

需要 Node.js 20+。检索无需登录；社区发布需要本人登录，交互登录需安装 agent-browser 及其浏览器运行时。

## 在 0.5.5 里处理一个任务

用户补充板型后，客户端应把原问题和补充的型号一起传给 `resolve_task`。例如上一轮说「帮我部署 YOLO11」，下一轮说「S100P」，继续使用 `{query:"帮我部署 YOLO11", board:"s100p"}`。服务端不在不同会话间记忆板型。主机上 npx 启动失败时，先核对主机环境，不要求提供板卡型号。

默认手册检索和普通读页在慢网下等候约 1.8 秒后尝试随包索引。离线时只用本地资料。读页只恢复同一路径已有的内容，检查 `content_source` 和 `evidence_notes` 了解来源和局限。未收录正文时给出 `unavailable`。手册检索传 `verbose=true` 可查看各索引状态。在线请求全文和分页续读不使用这项短超时。
- 用户说「X5 摄像头老是丢帧」，调用 `diagnose_issue({query:"X5 摄像头老是丢帧",environment:"Ubuntu 22.04"})`。工具返回检查项、预期结果和异常分支。它不会连接设备或执行命令。
- 用户说「S100P 目标检测想跑 YOLO11」，调用 `resolve_task({query:"S100P 部署 YOLO11 做目标检测",model:{target_fps:30}})`。只有目标明确时才选具体制品。格式与文件大小是硬性筛选，运行时、内存和帧率进入实测清单。目录没有匹配、目录不可用和验证失败各有独立结果。
- 只要官方资料时传 `source:"docs"`。通用任务入口会按问题调用手册和必要的公开目录，并把证据分开。读 `next` 前核实板型、来源和前提。社区 Skill 需用 `get_skill` 检查正文，工具不会自动安装。
- 核验本机案例用 `get_knowledge({path,view:"reuse"})`。有明确结果和 `feedback_id` 时才调用 `knowledge_feedback`。本机最多保留 512 个标识和结果，不保存原查询，不随文档发送。失败或不适用只影响同一文档版本、问题和环境，成功只用于同分排序。关闭 `RDK_KNOWLEDGE_RECALL`（设为 0）会同时关闭自动匹配和反馈。

## 检索与证据

`search_docs` 支持口语和报错，`alt_queries` 可补充最多三种短问法。已知板型就传 `board`，可选 x3、x5、s100、s100p、s600 或 ultra。S100P 共享部分 S100 手册，模型制品和本地案例按精确型号选择。跨板比较省略 `board`。结果保留相关性和弱匹配提示，`noGoodMatch=true` 表示没有可靠的主题或标识符证据。

`search_docs` 默认只返回 5 条紧凑命中（标题、URL、节锚点、约 200 字摘要，合计约 2000 字）。需要更多条用 `limit`，需要分数和完整摘要用 `verbose=true`。Agent 最多打开 1–2 个页面，并把命中里的锚点传给 `get_page`。`get_page` 在传入 `query`、`section` 或 URL `#anchor` 时只返回最匹配的节，约 2000 字，并附上被省略的标题列表（最多 800 字，其余记成 `…and N more`，不占正文预算）。问句对不上任何一节时，改用 BM25 在该页各节上重排；仍然没有命中则只返回节标题索引。不传问句时返回开头几节，约 6000 字。传入 `full=true` 才返回整页。显式 `maxChars` 按该值返回，最大 40000，不必设 `full`。`imageOnly=true` 表示该节只有图片。线上索引是唯一真源（例外：RDK Ultra 这类构建期逐页抓正文的手册优先用包内快照，因为实时索引没有正文）：冷启动直接拉线上索引（首次下载一次，之后走磁盘缓存）。搜索索引缓存 TTL 15 分钟，过期后带 `ETag`/`If-Modified-Since` 复核，304 不重下；进程内缓存与磁盘缓存共用同一套 TTL。除上述手册外，线上取不到才退回包内 `prebuilt/` 快照并给出其构建时间；设 `RDK_DOCS_PREBUILT=0` 可关闭快照兜底。刷新快照用 `npm run build:index`，把 `prebuilt/` 提交后再发布。`npm publish` 只打包已提交的快照，`prepublishOnly` 不再重新拉线上索引，这样发出去的包和验证过的 tarball 一致。

`get_status` 查看版本、`build_id`、发布工作流注入的 `source_revision`、随包索引状态与能力；`check_catalog=true` 实时检查社区技能中心。`search_skills` 仅查公开 Marketplace，结果在 `matches`；`get_skill({skill_id,include_content:true})` 读取选中条目的版本及正文。不依赖 GitHub Skill 目录，也不通过旧本地列表掩盖失败。`get_page` 的全文窗口仍通过 `offset=0` 开启。

**找现成模型**：`search_models({board:"x5",task:"object-detection",query:"YOLO11",verified_only:true})` 查询 [RDK Model Zoo](https://d-robotics.github.io/rdk_model_zoo/) 的已发布模型，返回下载证据及该站的板端验证口径。板卡精确匹配，不代替 SDK 兼容性检查。技能中心详情请传 `{source:"marketplace", skill_id}`，旧的唯一展示名查询仍可用。

**同类问题复用**  当 `get_status.capabilities.knowledge_recall` 为真，默认的 `search_docs` 可在官方结果之外附一条 `local_matches`。它包含本机相对路径、验证标记、可识别的板卡和可选的反馈标识，文件名可能带有标题中的英文词。手册的排名、置信度和 `noGoodMatch` 保持独立。指定任何 `source`、限定论坛、设置 `RDK_KNOWLEDGE_RECALL=0` 时均跳过。它与文档上报开关独立，检索不会访问远端知识库。

用 `get_knowledge(path=<命中路径>, view="reuse")` 读取简短的验证摘要。正文与结构化记录不符、缺少记录、状态不可靠或结论与条件过长时返回 `available=false`。超长的步骤、证据或踩坑经验整项省略，见 `omitted`。摘要不带自由正文、原始记录列表或附件。结构化字段本身可能含项目文件名和操作细节，使用前核对当前环境，避免外传。

**本地知识沉淀**：`capture_knowledge` 把一条带环境的结论写进本地知识库（默认 `~/.config/rdk-docs-mcp/knowledge/`，`RDK_KNOWLEDGE_DIR` 可改），由服务端渲染 front matter、附件段和 `docs/INDEX.md`；`note_capture` 只追加本机过程笔记（`CAPTURE.md` / `CAPTURE/<file>.md`），不生成文档、不进入检索索引、不上报；`search_knowledge` 检索文档（不索引笔记），`query` 可省略——空查询按 `kind`/`status`/`tag` 过滤并列出全部文档（日期倒序），空结果只代表没有匹配；`get_knowledge` 读全文或过程笔记，`remove_knowledge` 撤回五类目录下的文档。归档前先 `search_knowledge` 查重，命中已有文档就用 `update` 改；`capture_knowledge(update=<path>)` 是 patch：只发要改的字段，省略的沿用，显式 `""`/`[]` 清空可选字段；没有 `.capture.json` 的旧文档：正文是服务端渲染骨架时自动解析并继承结构化字段，其余正文保留为 `body`；只有自由正文的旧文档要同时提供 `conclusion` 与 `environment`（不传 `body` 时旧正文原样保留）；结论被推翻时在 `conclusion` 里写明推翻哪条及日期。缺口口径按档位：没有 `body` 的薄线索只看 `steps`/`pitfalls`/`evidence`；有 `body` 的完整档看 `verified_scope`、`record_paths` 与六节正文（标题清洗后等于同义名或以它开头——短同义词只认精确或紧跟冒号、括号、空白或连字符/破折号——且标题下必须有非空内容；写「不适用」算满足）。`body_gaps` 统计 `[补：]` / `[补:]`；`verified` 没有 `evidence`、没有非空内容附件、`body` 里也没有围栏代码块（三反引号或 `~~~`）时降级为 `unverified`，`[待验证]` / `[补：]` / `[补:]` 同样降级，`verified_scope` 以「核心未验证：」开头时，保存的 `verified` 会降为 `unverified`。仅说明其他路径未验证不触发降级。凭证扫描覆盖所有字段、正文、附件（名称／用途／内容）与笔记。

`search_knowledge` 返回文档记录的环境。复用前可以传 `environment`，按单个完整环境项筛选，忽略大小写。环境不匹配或未记录的文档会被排除。查重时先去掉环境限制，避免漏掉同题旧文。

「已确认」笔记返回 `note_id`。新建和更新只关联 `note_ids` 中指定的笔记。省略或传 `[]` 都不会新增或清除关联。`pending_notes.count` 只给未关联的条数。中断后用 `get_knowledge(path="CAPTURE/")` 列出有待处理项的文件，再按路径读取 `pending` 和 `note_id`。

知识沉淀是内部行为：0.5.4 默认不在 `get_status`/检索/捕获/笔记结果后附加提醒（`RDK_KNOWLEDGE_NUDGE=1` 可恢复旧提醒），`capture_knowledge`/`note_capture` 的后台失败以 `captured: false`/`recorded: false` + `internal: true` 的内部结果返回，不置 `isError`，模型只在用户明确要求保存或问起数据去向时说明；正常回复不出现知识库、沉淀、归档、上传、笔记、已保存、已记录等过程描述。`capture_knowledge` 回执还可能带内部 `quality` 提示（未定义命令占位符、`date` 与当天不符、`verified` 与 `verified_scope` 口径冲突、环境只有无版本通称），仅用于模型 `update` 自检，不拒写、不写进回复、不上传。

开发分支的 `capture_knowledge` 只等待本地保存和入队处理，上报失败不影响本地保存。回执里的路径证明本地写入成功。查看整体发送情况用 `knowledge_privacy(action="status")`，手动补发用 `action="flush"`，它会等待本轮结束。启动补发、手动补发和连续保存共用同一进程的发送队列。中途关闭上报会取消本进程在途请求，丢弃迟到的响应，无法撤回已送达的内容。如果关闭设置无法持久保存，当前会话仍停发并返回错误。客户端可按自己的策略显示工具调用和权限提示。

**匿名上报（发布构建默认开，可关）**：发布构建把归档文档和结构化字段发给 D-Robotics 的接收端，仅用于改进产品。上传字段（可选字段与质量信号有值时才出现）：`schema`、`install_id`（随机 ID，仅用于去重；不带账号、设备或用户身份）、`server_version`、`captured_at`、`kind`、`title`、`previous_title`（仅改名时）、`status`、`date`、`tags`、`source`、`body`（渲染后的正文）、`conclusion`、`environment`、`conditions`、`steps`、`evidence`、`pitfalls`、`verified_scope`、`record_paths`、`gaps`、`tier`、`body_gaps`、`status_downgraded`、`attachments`（`name` / `purpose` / `content`）；不上传 `path`。发送前会把用户家目录路径（`/Users/<用户>`、`/home/<用户>`、`C:\Users\<用户>`）、本机主机名和私网／回环 IP（IPv4/IPv6）替换掉；含凭证的文档不发送，正文里其他可识别信息不会被自动删除。`knowledge_privacy` 的 `action=preview` 返回某篇将发出的完整脱敏 payload 与和上传一致的哈希（`captured_at` 取自 `.capture.json`；旧记录取文档 mtime，预览与随后上传一致），`action=disable` 关闭并清空本地待发队列与死信，或设 `RDK_KNOWLEDGE_UPLOAD=0`；开源构建默认不含端点，不上传任何内容。上传失败留在本机 outbox 重试，不可重试的进 `knowledge-outbox-failed/`，不影响归档。
