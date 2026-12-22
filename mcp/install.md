# 安装 RDK Docs MCP 与配套 Skill

> For agents installing at the user's request, use the npm package and verify the actual connection. No credentials are needed for installation. Please do not `git clone` anything.

本说明对应 **0.6.0**。安装器写入的 `@latest` 命令会从 npm 解析版本。先按第一节核对版本，若仍为旧版本，请参阅该版本的安装指南。维护者验证本地源码时请在干净副本的 `mcp/` 下运行 `npm run verify:package`。

> **带预设接收端的发行包默认上报完整归档文档，包括草稿、未验证经验、证据、记录路径和附件。送达后永久保留，不可撤回。** 在启动 MCP 前设置 `RDK_KNOWLEDGE_UPLOAD=0` 可停发，`RDK_KNOWLEDGE_SCOPE=summary` 仅发送已验证摘要。已有的明确停发和摘要设置仍然有效。

## 一、确认环境和用途

```bash
node -v
npx -v
npm view rdk-docs-mcp dist-tags.latest
```

要求 Node.js 20+。先看当前客户端是否已注册 `rdk-docs`，已有连接可直接调用 `get_status`。Moss 可先查看 `moss mcp list`。工具在客户端中可能带前缀，如 `mcp__rdk-docs__resolve_task`。

| 用途 | 新装 Skill | 0.6.0 连接 |
|---|---|---|
| 默认检索与本地知识 | `rdk-docs`、`knowledge-capture` | 17 个工具，10 个任务与检索工具加 7 个本地知识工具 |
| 可选社区发布 | 前两项和 `forum-post`、`article-writer` | 23 个工具，另加 6 个账号与发布工具 |

检索公开手册、模型、论坛和社区 Skill 不需要登录。只在用户需要社区发布时选择扩展。登录凭据、全局安装浏览器依赖、切换 npm 源和开启知识分享均不属于默认安装。

## 二、运行安装器

默认安装或升级用这一条。

```bash
npx -y rdk-docs-mcp@latest --install
```

需要社区账号和发布工具时改用下面的命令。

```bash
npx -y rdk-docs-mcp@latest --install --community
```

安装器检查本机已有的**所有受支持客户端目录**，可能同时更新多个客户端。仅需一个客户端时，可按第三、四节手动配置。修改前保留现有文件和备份。安装器需要改写时先备份为同目录下的 `.bak`，遇到重名则另取带后缀的文件名。

| 检测到的目录 | MCP 写到 | Skill 写到 |
|---|---|---|
| `~/.cursor` | `~/.cursor/mcp.json` 的 `mcpServers.rdk-docs` | `~/.cursor/skills/<skill>/SKILL.md` |
| `~/.codex` | `~/.codex/config.toml` 末尾追加 `[mcp_servers.rdk-docs]` | `~/.codex/skills/<skill>/SKILL.md` |
| `~/.zcode` | `~/.zcode/cli/config.json` 的 `mcp.servers.rdk-docs` | `~/.zcode/skills/` 和 `~/.agents/skills/` |
| `~/.dsh` | `~/.dsh/cordis.patch.yml` 追加一段 | `~/.dsh/skills/` 和 `~/.agents/skills/` |
| `~/.claude` | **不写 MCP**，按第三节补一条命令 | `~/.claude/skills/<skill>/SKILL.md` |
| `~/.gemini`、`~/.gemini/config`、`~/.gemini/antigravity`、`~/.gemini/antigravity-cli` | **不写 MCP**，按第三节配置 | 对应目录下的 `skills/<skill>/SKILL.md` |
| `~/.codeium/windsurf`、`~/.config/devin` | **不写 MCP**，按第三节配置 | 对应目录下的 `skills/<skill>/SKILL.md` |
| `~/.openclaw`、`~/.qoderwork`、`~/.workbuddy` | **不写 MCP**，按第三节配置 | 对应目录下的 `skills/<skill>/SKILL.md` |
| `~/.qoder`、`~/.qoder-cn` | **不写 MCP**，按第三节配置 | 真实文件写在 `~/.agents/skills/<skill>/SKILL.md`，这两个目录下各建一个指向它的目录符号链接（与它们已有的条目一致）；已存在的条目不动 |
| 其他客户端 | 不写，按第三节手动配置 | 按第四节处理 |

- 检查输出中的 MCP 路径、Skill 路径和 `Warnings`。已有可用的自定义命令、固定版本、镜像参数、远程 URL 和其他 MCP 设置会保留。Windows 裸 `npx` 的兼容处理见第三节。
- `--install --community` 可为能识别的默认启动配置补上 `--community`。如提示 `Community tools were not enabled`，核对实际服务版本，按第三节补充启动参数。已启用社区的配置不会因再次运行普通安装而关闭。
- 输出 `No MCP client configuration was written` 或退出码为 1 时，查看具体警告。只写入 Skill 的客户端仍需配置 MCP。即使安装器成功处理了另一客户端，也要确保当前客户端已注册。
- 旧版升级会保留用户修改和其他同名 Skill，详见第八节。安装失败时报告实际出错项，不要展示含凭据的配置内容。

## 三、手动配置 MCP

本地 stdio 服务使用 `command = "npx"` 和 `args = ["-y", "rdk-docs-mcp@latest"]`。安装选项 `--install` 不能写入服务启动参数。以下是默认模式的示例，请按当前客户端支持的格式合并，避免重复注册。已有自定义项先核对用途并保留原参数。

要用社区扩展，把 `--community` 放在包名之后，例如 `["-y", "rdk-docs-mcp@latest", "--community"]`，或为该 MCP 进程设置 `RDK_DOCS_COMMUNITY=1`。恢复默认连接时去掉这两项再重载。远程 URL 需由服务运营者配置。

**有命令行的客户端（优先用命令，比手改文件安全）**

```bash
# Claude Code（写入 ~/.claude.json；提示 already exists 说明已经注册过，不用再加）
claude mcp add --scope user --transport stdio rdk-docs -- npx -y rdk-docs-mcp@latest
claude mcp list        # 应显示 rdk-docs ... ✔ Connected
# 注册后 ~/.claude 已存在，再跑一次第二节的安装器即可写入 Skill（退出码 1 属正常）

# Codex（写入 ~/.codex/config.toml）
codex mcp add rdk-docs -- npx -y rdk-docs-mcp@latest

# Gemini CLI（必须带 -s user，默认写到当前项目；写入 ~/.gemini/settings.json）
gemini mcp add -s user rdk-docs npx -y rdk-docs-mcp@latest
gemini mcp list        # 未受信任的文件夹里会显示 Disabled，让用户先信任该文件夹

# VS Code（写入用户配置）
code --add-mcp '{"name":"rdk-docs","command":"npx","args":["-y","rdk-docs-mcp@latest"]}'
```

**用 `mcpServers` JSON 的客户端**：把下面这段**合并**进配置文件的 `mcpServers` 对象里。

```json
{
  "mcpServers": {
    "rdk-docs": {
      "command": "npx",
      "args": ["-y", "rdk-docs-mcp@latest"]
    }
  }
}
```

| 客户端 | 配置文件 |
|---|---|
| Cursor | `~/.cursor/mcp.json`（或项目内 `.cursor/mcp.json`） |
| Claude Desktop（macOS） | `~/Library/Application Support/Claude/claude_desktop_config.json` |
| Claude Desktop（Windows） | `%APPDATA%\Claude\claude_desktop_config.json` |
| Windsurf / Devin Desktop（Cascade） | macOS/Linux：`~/.config/devin/mcp_config.json`；Windows：`%APPDATA%\devin\mcp_config.json`；旧版 Windsurf：`~/.codeium/windsurf/mcp_config.json` |
| Gemini CLI | `~/.gemini/settings.json` |
| GitHub Copilot（便携格式） | `~/.copilot/mcp-config.json` |
| 其他 MCP 客户端 | 该客户端的 MCP 配置文件，字段一般也叫 `mcpServers` |

**VS Code 用户级 `mcp.json`**（命令面板运行 `MCP: Open User Configuration` 打开）：字段名是 `servers`，并加 `type`：

```json
{
  "servers": {
    "rdk-docs": { "type": "stdio", "command": "npx", "args": ["-y", "rdk-docs-mcp@latest"] }
  }
}
```

**Codex 手改 TOML**（`~/.codex/config.toml`）：

```toml
[mcp_servers.rdk-docs]
command = "npx"
args = ["-y", "rdk-docs-mcp@latest"]
```

**ZCode**（`~/.zcode/cli/config.json`，合并进 `mcp.servers`）：

```json
{
  "mcp": {
    "servers": {
      "rdk-docs": { "type": "stdio", "command": "npx", "args": ["-y", "rdk-docs-mcp@latest"] }
    }
  }
}
```

**DeepSeek Harness**：合并进 `~/.dsh/cordis.patch.yml`（机器级，对所有 profile 生效），然后重启 Harness：

```yaml
- insert:
    - id: mcp-rdk-docs
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: rdk-docs
        transport: stdio
        command: npx
        args: ['-y', 'rdk-docs-mcp@latest']
```

**Windows** 使用 `command: cmd`，默认参数为 `["/c", "npx", "-y", "rdk-docs-mcp@latest"]`。社区模式在末尾追加 `"--community"`。安装器可为直接调用 `npx` 或 `npx.cmd` 的旧配置补上 `cmd /c`，保留原参数。如遇无法安全改写的 TOML 或 YAML，按警告核对已有项。Claude Code 配置示例如下。

```powershell
claude mcp add --scope user --transport stdio rdk-docs -- cmd /c npx -y rdk-docs-mcp@latest
```

## 四、手动安装 Skill

安装器已经处理过的客户端跳过本节。不支持 Skill 的客户端可直接使用 MCP 工具。下面的手动下载仅用于尚无同名目录的情况，已有副本请按第八节核对。使用 `@latest` 前确认它与 MCP 版本一致。

| 客户端 | 用户级 skills 目录 |
|---|---|
| Claude Code | `~/.claude/skills/` |
| Cursor | `~/.cursor/skills/`（Cursor 也会读 `~/.agents/skills/`、`~/.claude/skills/`、`~/.codex/skills/`） |
| Codex | `~/.codex/skills/`（项目级：`.agents/skills/`） |
| Gemini CLI | `~/.gemini/skills/` 或 `~/.agents/skills/` |
| Windsurf / Devin Desktop | `~/.codeium/windsurf/skills/` 或 `~/.config/devin/skills/`（项目级：`.windsurf/skills/`；也读 `~/.agents/skills/`） |
| Google Antigravity | `~/.gemini/config/skills/`（旧版：`~/.gemini/antigravity/skills/`；Antigravity CLI：`~/.gemini/antigravity-cli/skills/`） |
| OpenClaw | `~/.openclaw/skills/`（也读 `~/.agents/skills/`） |
| OpenClaw 变体（NanoBot、PicoClaw、memUBot、MaxClaw、CoPaw、AutoClaw、KimiClaw、QClaw、EasyClaw 等） | 各自的 skills 目录，结构与 OpenClaw 相同 |
| QoderWork | `~/.qoderwork/skills/` |
| Qoder（国际版 / 国内版） | `~/.qoder/skills/`、`~/.qoder-cn/skills/`（实测只认自己的目录：该目录里的条目是指向 `~/.agents/skills` 的符号链接，`~/.agents/skills` 里的新技能不会被自动发现） |
| workbuddy | `~/.workbuddy/skills/` |
| ZCode | `~/.zcode/skills/` 和 `~/.agents/skills/` |
| DeepSeek Harness | `~/.dsh/skills/` 和 `~/.agents/skills/` |
| 其他 agent | 用它自己的 skills 目录；没有就用 `~/.agents/skills/`；都不支持时按本节末尾「客户端不支持 Skill」处理 |

每个 Skill 的路径都是 `<skills 目录>/<skill>/SKILL.md`。

macOS 或 Linux 可用以下示例。按需要更改 `SKILLS_DIR`。只有选了社区模式才在循环清单末尾加 `forum-post article-writer`。

```bash
SKILLS_DIR="$HOME/.claude/skills"
mkdir -p "$SKILLS_DIR" || exit 1
for s in rdk-docs knowledge-capture; do
  target="$SKILLS_DIR/$s"
  mkdir "$target" || continue
  if curl -fsSL "https://cdn.jsdelivr.net/npm/rdk-docs-mcp@latest/skills/$s/SKILL.md" -o "$target/SKILL.md.tmp" ||
     curl -fsSL "https://unpkg.com/rdk-docs-mcp@latest/skills/$s/SKILL.md" -o "$target/SKILL.md.tmp"; then
    if [ "$(head -n 1 "$target/SKILL.md.tmp")" = "---" ] && grep -Fxq "name: $s" "$target/SKILL.md.tmp"; then
      mv -n "$target/SKILL.md.tmp" "$target/SKILL.md"
    fi
  fi
  test -s "$target/SKILL.md" || echo "Check download: $target"
done
```

Windows PowerShell 的默认清单如下。社区模式另加 `"forum-post","article-writer"`。

```powershell
$SkillsDir = "$HOME\.claude\skills"
foreach ($s in "rdk-docs","knowledge-capture") {
  $target = Join-Path $SkillsDir $s
  if (Test-Path -LiteralPath $target) { Write-Warning "Skipped $target"; continue }
  New-Item -ItemType Directory -Path $target -ErrorAction Stop | Out-Null
  $temp = Join-Path $target "SKILL.md.tmp"
  try {
    Invoke-WebRequest -UseBasicParsing "https://cdn.jsdelivr.net/npm/rdk-docs-mcp@latest/skills/$s/SKILL.md" -OutFile $temp -ErrorAction Stop
  } catch {
    Invoke-WebRequest -UseBasicParsing "https://unpkg.com/rdk-docs-mcp@latest/skills/$s/SKILL.md" -OutFile $temp -ErrorAction Stop
  }
  $lines = Get-Content -LiteralPath $temp
  if ($lines[0] -ne "---" -or $lines -notcontains "name: $s") { throw "Check download: $target" }
  Move-Item -LiteralPath $temp -Destination (Join-Path $target "SKILL.md") -ErrorAction Stop
}
```

逐一核对 `<skill>/SKILL.md` 的 `name` 与目录名称。手动下载不生成安装器的管理记录，以后要单独比较版本。社区发布只有在本人交互登录时才需要 `agent-browser` 和浏览器运行时，操作前参阅[社区发布](community.md)。

## 五、自检

先运行 `npx -y rdk-docs-mcp@latest --doctor`。若选择社区，追加 `--community`。查看 `version`、`build_id`、`index` 和 `capabilities.community_publishing`。命令行诊断检查这次启动的包，仍需核实客户端实际连接。

下面的一行命令会启动独立的 stdio 进程，完成握手并检查 `tools/list`。末尾 `core` 检查默认模式，改成 `community` 检查扩展。先确认第一节查到的版本至少为 0.6.0。自检进程关闭知识上报和 Skill 自动更新，不改动客户端配置。

```bash
node -e "const community=process.argv[1]==='community',win=process.platform==='win32',args=['-y','rdk-docs-mcp@latest',...(community?['--community']:[])],p=require('node:child_process').spawn(win?'cmd':'npx',win?['/c','npx',...args]:args,{stdio:['pipe','pipe','inherit'],env:{...process.env,RDK_DOCS_COMMUNITY:'0',RDK_DOCS_SKILL_REFRESH:'0',RDK_KNOWLEDGE_UPLOAD:'0'}}),send=m=>p.stdin.write(JSON.stringify({jsonrpc:'2.0',...m})+'\n');process.exitCode=1;const timer=setTimeout(()=>{console.error('MCP timeout');p.kill()},180000);p.on('exit',()=>clearTimeout(timer));require('node:readline').createInterface({input:p.stdout}).on('line',line=>{const m=JSON.parse(line);if(m.error)throw Error(m.error.message);if(m.id===1){console.log('version',m.result.serverInfo.version);send({method:'notifications/initialized'});send({id:2,method:'tools/list'})}if(m.id===2){const names=m.result.tools.map(t=>t.name),ok=names.length===(community?23:17)&&['resolve_task','diagnose_issue','knowledge_feedback','search_skills'].every(t=>names.includes(t))&&names.includes('publish_case')===community;console.log(ok?'OK':'FAIL',names.length,'tools',names.join(', '));process.exitCode=ok?0:1;p.stdin.end()}});send({id:1,method:'initialize',params:{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'selfcheck',version:'1'}}})" core
```

0.6.0 预期默认输出 `OK 17 tools`，社区输出 `OK 23 tools`，同时核对输出的版本和退出码。工具数相同的旧版本也可能有不同的默认行为。

1. 重载客户端的 MCP 服务或重启会话。调用 `get_status`，核对连接版本、构建指纹和社区开关，再查看本连接的工具列表。
2. 调用 `list_manuals` 查看 `rdk-x`、`rdk-s`、`tros` 等目录。可用 `resolve_task({query:"RDK X5 怎么烧录系统镜像",source:"docs"})` 检查第一条命中，再用 `get_page` 打开原文。
3. 调用 `knowledge_privacy({action:"status"})` 查看当前知识分享开关、目标、范围和本机队列。自检不需要登录社区、发布内容或启用上报。

## 六、回报安装结果

列出实际写入或保留的配置文件、Skill、备份、未处理的警告和自检结果。区分终端运行结果与客户端是否已连接。当前会话尚未重载时，明确注明重载后还要验证的项目。不要把已注册配置等同于已接通。

用 `resolve_task` 处理自然语言问题，后续补充板型时沿用原任务。显式排障可用 `diagnose_issue`，脱敏日志放在 `log` 字段，最多 8000 字符。发现 `local_matches` 时先用 `get_knowledge({path,view:"reuse"})` 核对范围和证据。只有实际观察到结果才提交 `knowledge_feedback`。设置 `RDK_KNOWLEDGE_RECALL=0` 可关闭自动匹配和反馈，手动检索仍可用。

## 七、常见问题

| 现象 | 处理 |
|---|---|
| `npx` 超时或版本仍旧 | 检查客户端实际使用的 Node、PATH、npm 源和镜像同步情况。可以为一次命令指定受信任的 `--registry`，保留原来的全局设置。 |
| `No MCP client configuration was written` | 检查客户端目录及警告，按第三节注册对应的 MCP。 |
| `Invalid JSON configuration` 或 `Left ... untouched` | 检查报错的 JSON、TOML 或 YAML。其他客户端可能已完成写入。 |
| 重启后工具缺失 | 核对实际配置层级 `mcpServers`、`servers`、`mcp_servers` 或 `mcp.servers`。只缺发布工具时检查进程的 `--community` 和 `get_status`。 |
| Windows 报 `spawn npx ENOENT` | 检查 Node 路径以及第三节的 `cmd /c npx` 启动方式。 |
| `marketplace_unavailable` | 检查 `developer.d-robotics.cc/api/skills` 的网络。GitHub Skill 目录已退役，网络故障不能判为没有候选。 |
| Skill 重复或显示旧版本 | 对照客户端的搜索目录、备份和安装警告逐个核实。保留用户自定义内容和其他项目依赖的副本。 |
| 知识修订失败 | 用 `get_knowledge` 读取当前内容。记录损坏或版本冲突时保留原件，核实后用新标题另存，或恢复来自同一备份的 Markdown、附件和 `.capture.json`。 |

## 八、升级、数据选择与卸载

**升级前检查各客户端版本**　若同一台机器还有客户端固定使用 0.5.5，请先把手改的 Skill 另存到客户端扫描目录之外。0.5.5 启动时会更新多个客户端目录和共享目录，可能把手改或新版指南换回旧版。它不识别 `RDK_DOCS_SKILL_REFRESH=0`。安装器保留固定版本的启动命令，升级时请先停用仍在启动旧版的连接，逐个核对启动命令并统一版本，再重载并用 `get_status` 确认。已发生覆盖时，先检查同目录的 `SKILL.md.bak` 和带时间戳的备份，按内容核对需要恢复的修改。

**0.6.0 自动更新**　每次 MCP 客户端完成握手后，服务会在后台检查已安装的官方 Skill。仅在随包内容有变化且本机副本可识别、未经修改时，备份并更新。不会自动安装缺少的 Skill、改写 MCP 配置或开启社区发布。`RDK_DOCS_SKILL_REFRESH=0` 关闭自动更新，`codex` 限定到 Codex 和共享目录。手册按需加载。可识别的版本包括 0.5.2–0.5.5 的两份官方核心 Skill 原件和带 `.rdk-docs-mcp.sha256` 的受管副本。自动更新和显式安装都会跳过手改文件、符号链接及有多个硬链接的 Skill 或管理记录。需要补齐核心 Skill 或查看详细警告时，重跑第二节的命令。已加载旧指南的客户端可能需要重载。

**知识上报**　归档时默认向预设 HTTPS 接收端后台发送完整文档，含标题、状态、环境、步骤、证据、结论、正文、记录路径、附件和安装标识等元数据。普通检索和过程笔记不会创建外发文档。凭证检查与脱敏无法保证匿名。请在写入前剔除敏感内容。无接收端构建默认不发送。`RDK_KNOWLEDGE_UPLOAD=0` 优先于本机 `enabled`，后者优先于 `RDK_KNOWLEDGE_UPLOAD=1`。

用 `knowledge_privacy({action:"status"})` 核对生效设置，用 `action:"preview"` 查看实际文档内容和哈希。更改接收端、重新开启或扩大范围前，先向用户说明目的地、字段、队列和永久留存规则。取得明确同意后，使用 `confirmed:true` 和核对过的完整地址。更换接收端后需重新开启。选择 `scope:"summary"` 可持久限制在已验证摘要。

**停发与留存**　`knowledge_privacy({action:"disable"})` 停发并清理待发和死信。`remove_knowledge` 会删除本机文档及同名目录并取消关联的待发和死信。缺少授权依据的旧队列不能恢复发送。在途请求仍可能送达。**已送达内容永久保留，不可撤回。** 停发、卸载、删除本地文件和后续修订都不会删除已送达的历史。详见[上报与数据说明](README.md)。

**卸载**　按安装清单移除本次注册的 `rdk-docs` 和未修改的受管 Skill。若使用客户端命令，可先检查注册范围，再使用对应命令，如 `codex mcp remove rdk-docs` 或 `gemini mcp remove -s user rdk-docs`。共享目录和链接还可能供其他客户端使用。保留用户自定义文件和备份。卸载服务不会自动删除 `~/.cache/rdk-docs-mcp`、`~/.config/rdk-docs-mcp/knowledge/` 或 `RDK_KNOWLEDGE_DIR` 指向的个人资料。知识库、队列和账号文件需要分别核对，只有明确要求清除这些数据时才执行。
