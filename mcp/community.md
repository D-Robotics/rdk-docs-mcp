# 可选的社区发布

本文对应 **0.6.0**。默认连接有 17 个工具，可读手册、公开论坛、模型和社区技能中心。需要本人提交案例、Skill 或论坛帖子时，再开启社区扩展。该设置与本机知识分享开关独立。

## 连接社区扩展

先用 `npm view rdk-docs-mcp dist-tags.latest` 核对版本。若仍为旧版本，请参阅对应版本的说明。确认版本符合预期后，使用 `npx -y rdk-docs-mcp@latest --install --community` 安装或升级。该模式安装 `rdk-docs`、`knowledge-capture`、`forum-post` 和 `article-writer` 四个 Skill。若使用自定义启动配置，给 MCP 进程追加 `--community` 或设置 `RDK_DOCS_COMMUNITY=1`，重载后检查 `get_status` 的 `capabilities.community_publishing` 为 `true`。详细配置见[安装说明](install.md)。

扩展连接共 23 个工具。用 `tools/list` 检查额外的六项，包括 `community_account`、`prepare_community_publish`、`publish_case`、`publish_skill`、`publish_forum_post` 和 `get_publication_status`。若工具缺失，先保留本地草稿并修复连接。旧版用户请重装审核过的发帖指南，跳过的自定义副本需手动核对。不要使用旧指引索取、导出或转发会话凭据。

## 登录自己的账号

1. 调用 `community_account({action:"status"})`，核对实际社区和论坛用户名。两处用户名可以不同。若论坛身份为 `null`，先查 `forum_status` 并恢复本人登录。
2. 需要登录时调用 `community_account({action:"login"})`，由使用者在独立浏览器中自行登录。
3. 登录后调用 `community_account({action:"complete_login"})`，由工具完成论坛 SSO 并将本人的会话保存在本机私有文件中。重新核对身份，账号不符时停止提交。

交互登录需要可执行的 `agent-browser` 及其浏览器运行时。默认凭据文件为 `~/.config/rdk-docs-mcp/community-auth.json`，使用独立浏览器配置。`RDK_COMMUNITY_AUTH_FILE` 可指定私有会话文件。不要把密码、Token 或 Cookie 发到聊天或工具参数中。

`community_account({action:"logout"})` 清除本机凭据文件；环境变量和浏览器登录态仍由使用者自行管理。登录过期后重新执行登录流程，不切换到官方账号或机器人账号。

## 准备与确认

按下面的示例构造 `prepare_community_publish` 入参，换成实际内容与文件路径。预览会核对文件和账号，案例还会通过社区只读接口获取公开仓库的 README 和提交版本。此时不会上传附件或发布内容。向用户展示作者、发布去向、正文或仓库 README、全部素材和协议声明，得到用户对这份预览的明确确认后再调用对应的发布工具。

### 案例

```json
{
  "content": {
    "kind": "case",
    "project_name": "X5 摄像头识物助手",
    "summary": "摄像头采集与识物流程、运行步骤和实机验证记录。",
    "category_codes": [3],
    "platform_codes": [2],
    "repository_url": "https://github.com/your-name/your-project",
    "cover_path": "/absolute/path/cover.png"
  }
}
```

案例正文按现有社区规则来自公开 GitHub 仓库的 README。封面支持 JPG、PNG、WebP，上限以社区上传策略为准（当前 10 MiB）。分类编号：1大模型、2综合应用、3环境感知、4人机交互、5外设适配、6比赛、7强化学习；平台编号：1 X3、2 X5、3 S100、4 S600、5其他。可选 `video_embed` 使用 B 站“分享→嵌入代码”的内容；当前社区不支持直接上传案例视频文件。

用户确认预览中的开源分发与原创／授权声明后，调用 `publish_case({confirmation_id:"预览返回的 UUID",confirmed:true,accepted_open_source_license:true})`。创建草稿只保存元数据，不保存 README 快照；MCP 会在调用发布接口前重新预览仓库，版本若与确认时不同，会保留草稿并停止发布。社区发布接口不接受锁定提交版本的参数，这项检查核对的是提交发布前的版本。

### Skill

```json
{
  "content": {
    "kind": "skill",
    "display_name": "X5 摄像头助手",
    "description": "安装依赖并验证摄像头采集。",
    "category": "CODING",
    "developer_signature": "Your Name",
    "contact_email": "you@example.com",
    "version": "1.0.0",
    "package_path": "/absolute/path/camera-helper.zip"
  }
}
```

ZIP 包须包含且仅包含一份 UTF-8 `SKILL.md`，压缩包不超过 50 MiB；预览会展示该文件全文和成员清单，其余成员尚未审核。为保证本地校验有界，支持单卷、stored/deflate、UTF-8 路径，最多 1000 个成员，单成员解压后不超过 10 MiB、总解压后不超过 50 MiB；加密、ZIP64、特殊文件和不安全或重复路径会被拒绝。封面及图标只检查文件标识与扩展名是否一致，不解码图片或审核内容。

稳定三段式版本号与社区规则一致。可指定 `icon_path`（JPG/PNG/WebP，2 MiB）或 `icon_asset_key`；省略时使用第一个社区预置图标，其 key 会在预览中显示。分类支持 CODING、TESTING、DOCUMENTATION、DESIGN、DATA_ANALYSIS、PRODUCTIVITY、DEVOPS、SECURITY、OTHER。

用户接受预览中的开源分发和原创或授权声明后，调用 `publish_skill({confirmation_id:"UUID",confirmed:true,accepted_open_source_license:true})`。提交目标为社区技能中心，后续按回执查看审核与上架状态。GitHub Skill 目录已退役。

### 论坛帖子

```json
{
  "content": {
    "kind": "forum_post",
    "title": "X5 摄像头识物助手开发记录",
    "markdown": "## 实机效果\n\n{{attachment:0}}\n\n代码和复现步骤……",
    "category_id": 40,
    "tags": ["RDK X5"],
    "attachments": ["/absolute/path/demo.png"]
  }
}
```

分类以论坛当前设置为准，40为“项目与案例”、39为“开发与问题”。`{{attachment:0}}` 对应附件数组下标；未引用的附件会追加到文末。视频使用 Discourse 的 video 标记。用户确认后调用 `publish_forum_post({confirmation_id:"UUID",confirmed:true})`。

## 结果与重试

发布结果返回 id、状态和链接。`pending_review`／`reviewing` 是审核中；`submitted` 表示提交已有回执但状态读取失败；只有 `published` 才能说已经发布。Skill 审核通过且状态为 `ACTIVE` 才报告 `published`，下架返回 `suspended`，无法确认时返回 `unknown`；审核和可用性的原始字段保留在 `details`。用 `get_publication_status({kind:"skill",id:123})` 等查询后续状态。

论坛帖子进入审核队列时可能尚无话题 ID，结果会返回 `id: null` 和本人活动页；此时不能用状态工具查询，需通过活动页查看。取得正式话题 ID 后，才可用它查询话题状态；未列出、已删除或可见性未知时分别报告 `unlisted`、`deleted` 或 `unknown`。

确认编号仅在当前 MCP 进程内有效。文件、内容、目标、登录账号或连接变化时重新预览并确认。成功的同一编号重复调用返回原结果。网络中断或部分提交失败后，先检查本人工作台及返回的草稿 ID，不自动重发。编辑已有帖子时提供修改稿，由用户本人在论坛核对并保存。

只需保留检索能力时，移除启动参数 `--community` 和进程环境中的 `RDK_DOCS_COMMUNITY=1`，重载后确认 `community_publishing=false`。这不会撤回已提交内容，也不会清除已有登录状态。

## 本地开发验证

`npm test && npm run build` 覆盖本机 HTTP 接口工作流、确认边界和真实 MCP 协议。开发验证允许使用本人会话读取身份、预览和状态；向生产社区发布测试内容仍需用户确认具体内容。
