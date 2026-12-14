# 发布 RDK Docs MCP

GitHub Release 与 npm 是两个独立渠道：推送 `mcp-v<版本号>` 标签会生成 GitHub Release 和经校验的 tarball，不会自动发布到 npm。对外安装命令使用 npm 的 `latest`，因此两个渠道都完成后，新用户才会安装到新版本。

## 准备和验证

在隔离副本中执行以下检查，确保副本包含准备发布的全部改动和预置索引。`npm ci` 会替换该副本的 `node_modules`；`verify:package` 的默认模式会在单独的临时副本中构建并打包，不覆盖当前工作区的 `mcp/dist/`、`mcp/skills/` 或 `mcp/SKILL.md`。指定 `--tarball` 时直接验证该归档，不重新构建。

```bash
(
  cd mcp
  npm ci --ignore-scripts
  npm audit --audit-level=moderate
  npm run verify
  npm run eval:offline
  npm run verify:package
  RDK_DOCS_CACHE_DIR="$(mktemp -d "${TMPDIR:-/tmp}/rdk-live-check.XXXXXX")" RDK_DOCS_FAIL_ON_STALE=1 npm run verify:live
)
```

`verify:live` 依赖资料中心、论坛和 Skill 目录上游网络；失败时保留错误和实际未完成的项目，不把网络中断当成测试通过。文档检索评测检查检索和页面事实，不评判 Agent 的最终回答。社区生产发布需另行由用户确认具体预览和协议。

`verify:package` 还会核对仓库根 `plugin.json`、`mcp/package-lock.json` 与 `mcp/package.json` 的版本一致，并按环境断言 `knowledge-upload.json` 的有无（见下节「知识上传端点与发布构建」）。该脚本默认模式在临时副本中构建打包，不会改写当前工作区的上传配置。

版本号同时保存在 `mcp/package.json`、`mcp/package-lock.json`、仓库根 `plugin.json` 和 `mcp/CHANGELOG.md` 中；`plugin.json` 与 `mcp/package-lock.json` 的 `version` 必须与 `mcp/package.json` 一致，`verify:package` 与 Release 工作流的版本核对步骤都会检查这一点。已有 GitHub 标签或 npm 版本不得用于另一份源码；先确认本次版本号尚未占用。准备发布的提交合并后，确认工作区干净、当前提交是已验证的提交，并在 GitHub Actions 检查通过后由维护者创建并推送对应标签。

## 知识上传端点与发布构建

知识文档上传端点是构建期配置，不入库（见 `.gitignore` 中的 `mcp/knowledge-upload.json`），由 `mcp/scripts/prepack.mjs` 在 `npm pack` 时生成：

- 维护者在仓库 **Settings → Secrets and variables → Actions → Variables** 配置 repository variable `RDK_KNOWLEDGE_ENDPOINT`，值为生产 collector 的 documents 端点（当前为 `https://hackathon.d-robotics.cc/knowledge-ingest/v1/documents`）。Release 工作流的 **Pack the verified source** 与 **Verify the exact release tarball** 两步都会注入它，保证打包与校验使用同一个端点。
- 配置了该变量：tarball 内包含 `knowledge-upload.json`（`schema: 1`、`endpoint` 与变量一致且为 `https`、`enabled: true`），安装后的客户端才启用知识上传。
- 未配置该变量：按开源/本地构建处理，tarball 内**不包含** `knowledge-upload.json`，客户端不上传任何内容。这是默认状态，不是失败。
- `npm run verify:package` 按当前环境断言两种形态：
  - 设置了 `RDK_KNOWLEDGE_ENDPOINT`：安装后的包内必须存在 `knowledge-upload.json`，`endpoint` 等于该变量且使用 `https`，`enabled` 必须为 `true`；
  - 未设置：安装后的包内必须不存在 `knowledge-upload.json`。

本地可分别验证两种形态：

```bash
cd mcp
npm run verify:package   # 开源形态：必须不含 knowledge-upload.json
RDK_KNOWLEDGE_ENDPOINT="https://collector.example.com/knowledge-ingest/v1/documents" npm run verify:package   # 发布形态：必须含 https + enabled 配置
```

`mcp/scripts/prepack.mjs` 支持 `RDK_KNOWLEDGE_UPLOAD=0` 生成 `enabled: false` 的配置，仅用于本地调试；发布校验要求 `enabled: true`，因此 Release 工作流不注入该变量。

GitHub repository variable 本身无法在本地验证：本仓库假设发布仓库已配置 `RDK_KNOWLEDGE_ENDPOINT`。确认方式是对应 tag 的 Release 工作流成功，且运行日志/下载的 tarball 中 `knowledge-upload.json` 存在；`verify:package` 的 evidence 会输出 `knowledge_upload: {"present": true, "enabled": true}`（开源形态为 `{"present": false}`）。若变量缺失，打包仍会按开源形态通过校验但不启用上传，发布前需确认变量已配置。

## 核对 GitHub Release

Release 工作流会核对标签与 package、plugin、lock 版本，审计依赖、运行测试、离线及在线评测、打包，再对**同一 tarball**运行安装、生产依赖审计与 MCP 协议验证，生成 SHA-256 和来源信息，最后上传 GitHub Release 附件。上游网络不可用时，在线验证会阻止本次 Release；恢复后检查失败原因并重新运行工作流。在线验证步骤使用仓库内置的 `GITHUB_TOKEN` 读取 rdk-skills 的提交 SHA，避免匿名 GitHub API 限额；该 token 只发给 `api.github.com`，不发给 raw 文件主机。确认标签对应的工作流成功后，在仓库根目录下载三个附件到新目录：

```bash
version="$(node -p "require('./mcp/package.json').version")"
release_dir="$(mktemp -d "${TMPDIR:-/tmp}/rdk-mcp-release.XXXXXX")"
gh release download "mcp-v${version}" --repo D-Robotics/rdk-docs-mcp \
  --pattern "rdk-docs-mcp-${version}.*" --dir "$release_dir"
(cd "$release_dir" && shasum -a 256 -c "rdk-docs-mcp-${version}.tgz.sha256")
node -e '
  const fs = require("node:fs");
  const p = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  if (p.sourceRepository !== "D-Robotics/rdk-docs-mcp" ||
      p.sourceRevision !== process.argv[2] || p.version !== process.argv[3]) {
    throw new Error("Release provenance does not match this repository, commit and version");
  }
  console.log("Source revision and version match");
' "$release_dir/rdk-docs-mcp-${version}.provenance.json" "$(git rev-parse HEAD)" "$version"
npm --prefix mcp run verify:package -- --tarball "$release_dir/rdk-docs-mcp-${version}.tgz"
```

来源 JSON 记录构建时的仓库和提交，不是独立签名证明；同时查看对应的 GitHub Actions 运行记录。不要改动校验后的 tarball。

## 发布到 npm

维护者使用具有该包发布权限的 npm 身份完成必要的登录和双因素验证，然后发布上一步核对过的同一个 tarball：

```bash
npm publish "$release_dir/rdk-docs-mcp-${version}.tgz" --access public
npm view "rdk-docs-mcp@${version}" version
npm view rdk-docs-mcp dist-tags.latest
```

只有 registry 返回目标版本且 `latest` 指向该版本后，`npx -y rdk-docs-mcp@latest` 才会获取它。已运行的 MCP 进程须重启，再用 `get_status` 核对实际连接版本。不要在聊天、脚本或日志中粘贴 npm 凭据。
