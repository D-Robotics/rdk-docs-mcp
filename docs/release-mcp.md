# 发布 RDK Docs MCP

本文对应 **0.6.0** 的发布流程。推送 `mcp-v<版本号>` 标签会触发 GitHub Release 工作流。该工作流生成并验证 tarball，npm 发布由维护者另行执行。只有 npm 的 `latest` 指向目标版本，面向用户的 `@latest` 安装命令才会选中它。

## 准备候选版本

1. 对照 `mcp/package.json`、`mcp/package-lock.json`（顶层和根包）、仓库根 `plugin.json` 与 `mcp/CHANGELOG.md` 检查版本和变更。确认 npm 版本及 Git 标签未被使用。已存在的标签和归档不能指向另一份源码。
2. 检查两份 README、安装和社区指南、设计差异与本页的适用版本。文档变动也应计入最终 tarball 校验。0.6.0 的社区账号与发布工具需通过 `--community` 或 `RDK_DOCS_COMMUNITY=1` 显式开启。社区模式不授权知识上报。
3. 建立包含待发布源码、根目录 `skills/` 和 `mcp/prebuilt/` 的干净副本。需要刷新索引时，在独立副本执行 `cd mcp && npm ci --ignore-scripts && npm run build:index`，核对索引清单、抓取失败和变更范围，再把需要的快照纳入候选提交。正式打包使用已经核验的快照。

## 隔离验证

在验证副本的仓库根目录执行以下命令。`npm ci` 将替换该副本的依赖。使用临时用户目录和合成文档，避免加载本机知识、凭据与历史队列。联网验证仅查公开资料与 npm 依赖，禁止向生产社区和接收端写入测试内容。

```bash
(
  set -e
  sandbox="$(mktemp -d "${TMPDIR:-/tmp}/rdk-mcp-verify.XXXXXX")"
  export HOME="$sandbox" USERPROFILE="$sandbox"
  export RDK_DOCS_CACHE_DIR="$sandbox/cache" RDK_KNOWLEDGE_DIR="$sandbox/knowledge"
  export RDK_KNOWLEDGE_UPLOAD=0
  unset RDK_KNOWLEDGE_ENDPOINT RDK_KNOWLEDGE_SCOPE RDK_DOCS_COMMUNITY
  unset RDK_COMMUNITY_TOKEN RDK_FORUM_COOKIE RDK_COMMUNITY_AUTH_FILE
  unset SNAPSHOT TOKENS RDK_DOCS_OFFLINE
  python3 tools/knowledge-collector/test_ingest.py
  node mcp/scripts/knowledge-reader-smoke.mjs
  cd mcp
  npm ci --ignore-scripts
  npm audit --audit-level=moderate
  npm run verify
  npm run test:scripts
  npm run eval:gate
  node scripts/replay-tasks.mjs
  node scripts/knowledge-roundtrip.mjs
  npm run verify:package
  RDK_KNOWLEDGE_ENDPOINT="https://collector.example.invalid/v1/documents" npm run verify:package
  RDK_DOCS_CACHE_DIR="$sandbox/live" RDK_DOCS_FAIL_ON_STALE=1 npm run verify:live
)
```

- `verify` 运行 Vitest 和构建。脚本测试、采集器临时库测试与只读 reader 握手另行验证。采集器测试包括旧库迁移、原件保护、重复请求、修订、改名和写入失败回滚。
- `eval:gate` 运行标准与口语两套离线题库以及任务协议测试。标准题至少 60 条，Hit@1、Hit@3、MRR 下限分别为 0.90、0.95、0.93。口语题至少 40 条，下限为 0.85、0.95、0.90。保留逐题异常和失败记录。检索分数、脚本重放、Agent 独立盲测和真机执行分别报告，不能互相代替。
- `verify:live` 需要访问官方手册、论坛、Model Zoo 和开发者社区技能中心。上游失败时记录受影响的检查，恢复后重跑。线上评测失败会阻止发布工作流继续。
- `verify:package` 默认在临时副本构建和打包，随后安装真实归档并审计生产依赖。`--tarball` 模式只验证指定文件。保留输出的包名、SHA-256、版本、`build_id`、工具清单与 `result.json`。确认诊断不更新 Skill，握手后默认更新并备份受管 Skill，手改保持原样，启动探针未发起资料请求，默认连接 17 个工具、社区扩展 23 个工具，两种安装分别 2 个和 4 个 Skill。核实重启后的复用、环境冲突、失败反馈和旧参数拒绝。检查已退役的 GitHub Skill 目录代码未作为历史构建残留进入包内。
- 显式升级应保留自定义配置与 Skill，识别并备份旧官方副本。默认安装可就地修正 0.5.5 官方的旧发帖指南，不新装社区 Skill 或开启社区发布。实际客户端还需重载后核实连接。

固定输入回放与真实 Agent 表现分开核对，参见[盲测记录](../mcp/eval/agent-trials.md)。本机采集器回环测试用独立临时数据库，启动的接收端只监听回环地址并使用系统分配的临时端口。

## 知识上报配置

`mcp/scripts/prepack.mjs` 在打包时处理接收端设置。生成的 `mcp/knowledge-upload.json` 不进入源码库。要分发预设端点，在仓库 Settings → Secrets and variables → Actions → Variables 中设置 `RDK_KNOWLEDGE_ENDPOINT`，使用经过确认、不含凭据或片段的 HTTPS URL。包内地址公开可读，禁止放入密钥。打包与校验步骤必须使用同一变量。

| 构建形态 | 包内文件 | 校验证据 `knowledge_upload` |
|---|---|---|
| 未设置端点 | 不含 `knowledge-upload.json` | `{"present":false}` |
| 配置端点 | `schema:1`、`endpoint` 与变量相同、`enabled:true`、`scope:"full"` | `{"present":true,"enabled":true,"scope":"full"}` |

正式标签构建必须配置接收端，缺失时工作流会停止。发行包默认向该 HTTPS 接收端上报完整归档文档，含草稿、未验证文档、证据、记录路径和附件。无端点构建用于开发或自行打包。运行时 `RDK_KNOWLEDGE_UPLOAD=0` 优先于本地 `enabled`，本地开关优先于环境值 `1`。切换目标需重新确认。`RDK_KNOWLEDGE_SCOPE=summary` 限制到已验证摘要。

发行前先备份数据库，再升级[采集器](../tools/knowledge-collector/README.md)，核对只追加的历史收件表与当前文档。用回环接收端验证已送达后断网改名、补充证据再投递，最终文档 ID 不变。旧库仅能迁移仍存在的记录快照。**已送达内容永久保留，不可撤回**。禁用和本地删除只取消未发出的请求。在途请求仍可能送达。

用合成内容核对 `knowledge_privacy` 的 `status`、`preview`、`enable`、`endpoint`、`flush` 和 `disable`。更换接收端、重新开启或扩大范围需用户确认和 `confirmed:true`。摘要只分享已验证记录的标题、标签、结论、环境、验证范围和必要元数据。完整范围还可包含草稿、正文、记录路径和附件。验证缺少授权依据的旧队列不会发送，版本冲突阻止外发。正式工作流设置 `RDK_VERIFY_COLLECTOR=1`，在 `verify:package` 内复验实际安装的包，要求 `collector_roundtrip` 为 `true`。也可对安装后的入口运行 `node scripts/knowledge-roundtrip.mjs /absolute/path/to/dist/index.js`，脚本把上报转发到临时本机采集器，核对过程笔记不发，草稿、未验证和已验证版本的正文与附件都能入库，改名、停发、删除和重放不会丢失原件。不要把合成测试内容发往生产。

## 核对 GitHub Release

确认待发布提交已合并、工作区干净且与验证的源码一致。维护者确认 GitHub Actions 检查通过后，创建并推送对应的 `mcp-v<版本号>` 标签。发布工作流对照版本、审计依赖、执行测试和离线及在线评测，再构建归档并对同一个文件校验。工作流生成归档、SHA-256 校验文件和来源 JSON，上传前再次核对摘要与标签。

工作流成功后在仓库根目录下载三个附件到新目录。下列命令假设 HEAD 正是已验证提交，验证带预置端点的归档时需设置与打包一致的 `RDK_KNOWLEDGE_ENDPOINT`，无端点时取消该变量。任何一步失败都应停止发布。

```bash
set -e
version="$(node -p "require('./mcp/package.json').version")"
release_dir="$(mktemp -d "${TMPDIR:-/tmp}/rdk-mcp-release.XXXXXX")"
gh release download "mcp-v${version}" --repo D-Robotics/rdk-docs-mcp \
  --pattern "rdk-docs-mcp-${version}.*" --dir "$release_dir"
(cd "$release_dir" && shasum -a 256 -c "rdk-docs-mcp-${version}.tgz.sha256")
node -e '
  const fs = require("node:fs");
  const {createHash} = require("node:crypto");
  const [file, revision, version, archive] = process.argv.slice(1);
  const p = JSON.parse(fs.readFileSync(file, "utf8"));
  const hash = createHash("sha256").update(fs.readFileSync(archive)).digest("hex");
  if (p.sourceRepository !== "D-Robotics/rdk-docs-mcp" ||
      p.sourceRevision !== revision || p.version !== version ||
      p.archive !== require("node:path").basename(archive) || p.sha256 !== hash) {
    throw new Error("Release provenance or checksum mismatch");
  }
  console.log("Source, version and archive digest match");
' "$release_dir/rdk-docs-mcp-${version}.provenance.json" "$(git rev-parse HEAD)" "$version" \
  "$release_dir/rdk-docs-mcp-${version}.tgz"
npm --prefix mcp run verify:package -- --tarball "$release_dir/rdk-docs-mcp-${version}.tgz"
```

来源 JSON 记录构建仓库、提交、版本和文件摘要。它不能替代独立签名，还需核对对应的 GitHub Actions 运行记录。保留同一终端中的 `release_dir` 和 `version`，不要重新打包或修改已验证文件。

## 发布到 npm

维护者使用具有该包发布权限的 npm 身份完成必要的登录和双因素验证，然后发布上一步核对过的同一个 tarball。

```bash
npm publish "$release_dir/rdk-docs-mcp-${version}.tgz" --access public
npm view "rdk-docs-mcp@${version}" version
npm view rdk-docs-mcp dist-tags.latest
```

只有 registry 返回目标版本且 `latest` 指向该版本后，`npx -y rdk-docs-mcp@latest` 才会获取它。已运行的 MCP 进程须重启，再用 `get_status` 核对实际连接版本。不要在聊天、脚本或日志中粘贴 npm 凭据。

发布成功后，按[安装指南](../mcp/install.md)在隔离目录验证默认安装和 `--install --community`。已安装的受管 Skill 在新版握手后自动刷新。分别核对 `get_status`、`tools/list` 以及新用户的 `knowledge_privacy` 默认状态 `enabled:true`、`scope:"full"` 与 `revocable:false`。
