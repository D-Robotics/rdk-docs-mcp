---
name: forum-post
description: 用户明确要求在地瓜机器人论坛发帖时使用。通过 RDK Docs MCP 核对本人身份、预览图文或视频附件、确认提交并查询审核进度。
---

# 在地瓜机器人论坛发帖

仅在用户要求发布时使用社区工具。若缺少下列工具，保留本地草稿，说明需用 `--community` 启动 RDK Docs MCP 并重新连接。编辑现有帖子暂不受支持，可提供修改稿供用户本人在论坛核对、保存。不要借用其他账号、索取或导出登录凭据，也不要改用其他途径代发。

1. **核对作者。** 用 `community_account(action="status")` 检查实际论坛身份 `forum`。未登录时用 `action="login"` 打开独立浏览器，等待用户本人登录，再用 `action="complete_login"` 完成连接并重新核对。身份不符或无法验证时停止。
2. **预览。** 调用 `prepare_community_publish`，在 `content` 中传入 `kind="forum_post"`、`title`、`markdown`、`category_id` 和需要的 `tags`、`attachments`。附件用本地路径，正文可用 `{{attachment:0}}` 指定第一项的位置。向用户展示实际作者、目标论坛与分类、标题、完整正文、标签和全部附件，询问是否同意按此预览发布。
3. **确认后提交。** 只有用户明确确认这份预览和去向后，才用对应的 `confirmation_id` 调用 `publish_forum_post` 并传入 `confirmed=true`。未确认或取消时保留草稿，不上传、不提交。作者、内容、附件、去向或 MCP 会话变化，均需重新预览和确认。
4. **核验结果。** 按回执返回实际链接和状态。`pending_review` 表示待审核。有话题 ID 时可用 `get_publication_status(kind="forum_post", id=...)` 查证。超时、报错或结果不明时说明已知情况，不重复提交。没有 ID 时请用户在本人论坛动态中核对。确认未发布且用户仍要求发布时，从核对身份重新开始。
