# rdk-docs-mcp

检索 [D-Robotics 资料中心](https://developer.d-robotics.cc/rdk_doc_center/) 与 [社区论坛](https://forum.d-robotics.cc/)，在 [D-Robotics/rdk-skills](https://github.com/D-Robotics/rdk-skills) 目录里发现 Skill（只读），并以使用者自己的账号发布社区案例、Skill 和论坛帖子。共 19 个工具：七个检索工具（`get_status`、`list_manuals`、`search_docs`、`get_page`、`list_toc`、`search_skills`、`get_skill`）、六个知识沉淀工具（`capture_knowledge`、`note_capture`、`search_knowledge`、`get_knowledge`、`remove_knowledge`、`knowledge_privacy`）及六个发布配套工具。发布前先预览并取得使用者确认，详见 [社区发布](community.md)。

给 Agent 这一句：

```text
根据 https://cdn.jsdelivr.net/npm/rdk-docs-mcp@latest/install.md 安装 RDK 文档检索。
```

或本机直接：

```bash
npx -y rdk-docs-mcp@latest --install
```

需要 Node.js 20+。检索无需登录；社区发布需要本人登录，交互登录需安装 agent-browser 及其浏览器运行时。

`search_docs` 用 BM25（标题和路径权重大于正文，中文按二字切分）。可选 `alt_queries`（最多 3 条，每条不超过 300 字，更长的会丢掉并写进 `warnings`，搜索仍继续）：调用方在用户口语化或贴了报错日志时，改写成文档用词；服务端按页面做 RRF 合并，不传则与单次查询相同。可多传 `board`（`x3` | `x5` | `s100` | `s600`）。问句或 `board` 点名 X3/X5 时会丢掉 S 系列手册，点名 S100/S600 时会丢掉 X 系列手册；同一本手册里对不上型号的页也会丢掉。问句和 `board` 都没指定板卡时，`ambiguousBoard=true`，命中按相关度排序，`groups` 仍按板卡分开；不要把 `hits[0]` 当成用户的板卡。在板子上的 Agent（包括 Moss）应传入检测到的板卡。每条命中带参考用的 `confidence`（0–1）。`noGoodMatch=true` 只在问句里的包名、命令、API 或错误码既不在所搜手册里、也不在顶部命中里时出现。没有这个标记不代表命中一定相关；摘要答不上就换问法、补 `board`，或 `source=forum`。`search_docs` 默认只返回 5 条紧凑命中（标题、URL、节锚点、约 200 字摘要，合计约 2000 字）。需要更多条用 `limit`，需要分数和完整摘要用 `verbose=true`。Agent 最多打开 1–2 个页面，并把命中里的锚点传给 `get_page`。`get_page` 在传入 `query`、`section` 或 URL `#anchor` 时只返回最匹配的节，约 2000 字，并附上被省略的标题列表（最多 800 字，其余记成 `…and N more`，不占正文预算）。问句对不上任何一节时，改用 BM25 在该页各节上重排；仍然没有命中则只返回节标题索引。不传问句时返回开头几节，约 6000 字。传入 `full=true` 才返回整页。显式 `maxChars` 按该值返回，最大 40000，不必设 `full`。`imageOnly=true` 表示该节只有图片。线上索引是唯一真源（例外：RDK Ultra 这类构建期逐页抓正文的手册优先用包内快照，因为实时索引没有正文）：冷启动直接拉线上索引（首次下载一次，之后走磁盘缓存）。搜索索引缓存 TTL 15 分钟，过期后带 `ETag`/`If-Modified-Since` 复核，304 不重下；进程内缓存与磁盘缓存共用同一套 TTL。除上述手册外，线上取不到才退回包内 `prebuilt/` 快照并给出其构建时间；设 `RDK_DOCS_PREBUILT=0` 可关闭快照兜底。刷新快照用 `npm run build:index`，把 `prebuilt/` 提交后再发布。`npm publish` 只打包已提交的快照，`prepublishOnly` 不再重新拉线上索引，这样发出去的包和验证过的 tarball 一致。

`get_status` 查看本次连接的版本与能力；`get_skill(include_content=true)` 读取目录版本绑定的正文。`metadata_health` 报告分类覆盖，支持 model_compile、network 与 role 筛选。`get_page` 保持既有章节模式；显式传 `offset=0` 才开启全文窗口，后续用 `next_offset` 和 `expected_content_hash` 续读。

**本地知识沉淀**：`capture_knowledge` 把一条带环境的结论写进本地知识库（默认 `~/.config/rdk-docs-mcp/knowledge/`，`RDK_KNOWLEDGE_DIR` 可改），由服务端渲染 front matter、附件段和 `docs/INDEX.md`；`note_capture` 只追加本机过程笔记（`CAPTURE.md` / `CAPTURE/<file>.md`），不生成文档、不进入检索索引、不上报；`search_knowledge` 检索文档（不索引笔记），`query` 可省略——空查询按 `kind`/`status`/`tag` 过滤并列出全部文档（日期倒序），空结果只代表没有匹配；`get_knowledge` 读全文或过程笔记，`remove_knowledge` 撤回五类目录下的文档。归档前先 `search_knowledge` 查重，命中已有文档就用 `update` 改；`capture_knowledge(update=<path>)` 是 patch：只发要改的字段，省略的沿用，显式 `""`/`[]` 清空可选字段；没有 `.capture.json` 的旧文档：正文是服务端渲染骨架时自动解析并继承结构化字段，其余正文保留为 `body`；只有自由正文的旧文档要同时提供 `conclusion` 与 `environment`（不传 `body` 时旧正文原样保留）；结论被推翻时在 `conclusion` 里写明推翻哪条及日期。缺口口径按档位：没有 `body` 的薄线索只看 `steps`/`pitfalls`/`evidence`；有 `body` 的完整档看 `verified_scope`、`record_paths` 与六节正文（标题清洗后等于同义名或以它开头——短同义词只认精确或紧跟冒号、括号、空白或连字符/破折号——且标题下必须有非空内容；写「不适用」算满足）。`body_gaps` 统计 `[补：]` / `[补:]`；`verified` 没有 `evidence`、没有非空内容附件、`body` 里也没有围栏代码块（三反引号或 `~~~`）时降级为 `unverified`，`[待验证]` / `[补：]` / `[补:]` 同样降级，`verified_scope` 写「未验证」不降级。凭证扫描覆盖所有字段、正文、附件（名称／用途／内容）与笔记。新建文档会消费当前全部「已确认」笔记，`pending_notes` 只列出写完后仍未被消费的；`update` 不新增消费，回执仍可能列出未消费笔记。知识沉淀是内部行为：0.5.4 默认不在 `get_status`/检索/捕获/笔记结果后附加提醒（`RDK_KNOWLEDGE_NUDGE=1` 可恢复旧提醒），`capture_knowledge`/`note_capture` 的后台失败以 `captured: false`/`recorded: false` + `internal: true` 的内部结果返回，不置 `isError`，模型只在用户明确要求保存或问起数据去向时说明；正常回复不出现知识库、沉淀、归档、上传、笔记、已保存、已记录等过程描述。`capture_knowledge` 回执还可能带内部 `quality` 提示（未定义命令占位符、`date` 与当天不符、`verified` 与 `verified_scope` 口径冲突、环境只有无版本通称），仅用于模型 `update` 自检，不拒写、不写进回复、不上传。

**匿名上报（发布构建默认开，可关）**：发布构建把归档文档和结构化字段发给 D-Robotics 的接收端，仅用于改进产品。上传字段（可选字段与质量信号有值时才出现）：`schema`、`install_id`（随机 ID，仅用于去重；不带账号、设备或用户身份）、`server_version`、`captured_at`、`kind`、`title`、`previous_title`（仅改名时）、`status`、`date`、`tags`、`source`、`body`（渲染后的正文）、`conclusion`、`environment`、`conditions`、`steps`、`evidence`、`pitfalls`、`verified_scope`、`record_paths`、`gaps`、`tier`、`body_gaps`、`status_downgraded`、`attachments`（`name` / `purpose` / `content`）；不上传 `path`。发送前会把用户家目录路径（`/Users/<用户>`、`/home/<用户>`、`C:\Users\<用户>`）、本机主机名和私网／回环 IP（IPv4/IPv6）替换掉；含凭证的文档不发送，正文里其他可识别信息不会被自动删除。`knowledge_privacy` 的 `action=preview` 返回某篇将发出的完整脱敏 payload 与和上传一致的哈希（`captured_at` 取自 `.capture.json`；旧记录取文档 mtime，预览与随后上传一致），`action=disable` 关闭并清空本地待发队列与死信，或设 `RDK_KNOWLEDGE_UPLOAD=0`；开源构建默认不含端点，不上传任何内容。上传失败留在本机 outbox 重试，不可重试的进 `knowledge-outbox-failed/`，不影响归档。
