# 发布、签名与 CI 门禁（Release & CI）

本子系统定义 PromptHub 的显式发布状态源、版本对齐契约、稳定版与预览版分发规则、macOS 签名公证、Windows 打包启动与安装器验收、SignPath 集成测试，以及风险感知验证与防泄露门禁。本页完整承接原 `release-rules.md` 全部稳定契约。

---

## 1. 职责与边界

- **唯一显式发布状态源**：根目录 `release-channels.json` 明确记录当前已公开的 `stable`（稳定版）与 `preview`（预览版）版本号、标签、发布日期与分发形态。**开发主干的 `package.json` 版本号不等于已发布版本**；未发布候选绝不得覆盖官网或 README 的「最新稳定版」下载入口。
- **公开更新日志唯一真相**：根目录 `CHANGELOG.md` 的目标版本章节是公开更新内容的唯一来源，GitHub Release、应用内更新说明与官网同步复用该正文，禁止 `--generate-notes` 自动拼接提交历史或 PR 列表。
- **草稿分发隔离**：仅创建版本 tag 或 GitHub Release Draft 不得触发自托管容器镜像发布、Homebrew 更新或 R2 稳定镜像切换；上述动作仅在 `release.published` 或维护者显式批准的手动流程后执行。

---

## 2. 核心源码路径与关键符号

| 模块 | 源码路径 | 关键职责与符号 |
| --- | --- | --- |
| 显式发布状态源 | `release-channels.json`、`CHANGELOG.md` | 声明已公开 `stable` / `preview` 渠道元数据与公开变更日志正文 |
| 版本对齐门禁 | `scripts/version-alignment.test.mjs`、`packages/core/src/cli/types.ts`、`apps/mobile/app.json` | 校验根与各应用 `package.json`、`CLI_VERSION`、`CHANGELOG.md` 与 7 语言 README 版本一致性 |
| 官网元数据同步 | `website/scripts/release-metadata.mjs`、`website/scripts/sync-release.mjs`、`website/src/generated/release.ts` | 解析显式稳定版与日期，生成 6 平台下载链接（默认 GitHub Releases；`PROMPTHUB_USE_CDN_MIRROR=1` 切换 R2 镜像） |
| 风险感知验证框架 | `scripts/verify-release.mts`、`scripts/verification/checks.mts`、`scripts/verification/surface-graph.mjs`、`scripts/verification/ci-plan.mts`、`scripts/check-file-line-limits.mjs` | 按改动面选择检查集、`--profile quick` / `--profile changed` / 全量发布门禁与文件行数限制 |
| 核心 CI 工作流 | `.github/workflows/quality.yml`、`.github/workflows/release.yml`、`.github/workflows/windows-installer-acceptance.yml`、`.github/workflows/web-self-hosted.yml`、`.github/workflows/web-cloudflare.yml`、`.github/workflows/signpath-test.yml`、`.github/workflows/threatcrush-scan.yml` | PR 质量门禁、跨平台构建与签名发布、Windows NSIS 真实安装验收、容器与 Worker 部署、SignPath 测试签名与安全扫描 |
| Windows 签名验签 | `scripts/verify-signpath-test.ps1` | 校验 SignPath 返回文件名、字节变化、Authenticode 摘要与时间戳（仅在 GitHub-hosted Windows runner 执行） |
| 发布操作 Skill | `.agents/skills/release-sync/SKILL.md` | 仓库内置的可复用发布同步流程入口 |

---

## 3. 版本、通道与公开说明契约

### 3.1 稳定版与预览版语义

- **稳定版**：必须使用纯 SemVer（如 `0.6.3`）。面向用户的「最新稳定版」下载链接、官网版本徽标与默认安装说明必须始终指向最新显式已发布 `stable`，严禁被 prerelease 覆盖。
- **预览版**：必须使用 SemVer prerelease 后缀（如 `0.6.4-beta.1`）。桌面端默认订阅稳定通道；仅当用户确认不稳定风险与备份提示后才切入预览通道。
- **历史回补预览例外**：若因历史策略补发低于当前已发布 `stable` 的 prerelease（例如 `0.5.5-beta.1 < 0.5.5`），文档必须明确标注为手动下载测试用途，不得描述为稳定用户的默认升级目标。
- **仓库入口文档边界**：根 `README.md` 与 7 语言 `docs/README.*.md` 须清晰区分 Desktop、Self-hosted Web 与 CLI 入口，不将内部研发过程混排入用户主线；`CONTRIBUTING.md` 须与当前 monorepo 结构与验证命令一致。

### 3.2 公开 Release Notes 规范

- 按新增、改进、修复等用户可理解分类编写，中英文条目含义一致；只写已实现且有证据的用户可见变化。
- **固定双语章节标题白名单（兼容历史客户端更新弹窗语言过滤）**：自 `0.6.4` 起，`CHANGELOG.md` 正式版本及预览版本章节中的三级分类标题仅允许使用以下 6 项固定双语写法，严禁自创拼写或合并分类：
  - `### 新功能 / Features`
  - `### 改进 / Improvements`
  - `### 问题修复 / Fixes`
  - `### 安全 / Security`
  - `### 维护 / Maintenance`
  - `### 升级说明 / Upgrade notes`
- **双语加粗条目结构**：每个分类下的条目必须严格采用「中文主行 + 缩进 2 空格的英文子行」且均以 `**加粗短标题**` 开头，避免老客户端跳过语言投影导致中英混排：
  ```markdown
  - **中文短标题**：中文说明
    - **English Title**: English description
  ```
- 上述章节标题白名单与双语加粗结构由 `scripts/version-alignment.test.mjs` 对 `0.6.4` 及之后的所有版本章节自动门禁校验，不合格将直接阻断 CI 与发版。
- 严禁写入聊天引用、内部协作过程、提交标题堆砌、测试数量、CI 流水账或维护者签名操作细节；草稿与正式发布保持同一份已审阅正文，发布日期仅在实际发布后确认。

---

## 4. 平台签名、公证与打包启动验收契约

### 4.1 macOS Developer ID 签名与公证

- macOS 桌面发布构建必须开启 **Hardened Runtime**，使用 Developer ID Application 证书签名，并在公开发布前完成 Apple **公证（Notarization）** 与票据装订。
- macOS 应用内直接更新必须发布经签名与公证的 **ZIP** 载荷及匹配的 `latest-mac*.yml` 元数据；**DMG** 作为首次安装分发介质。
- GitHub Actions 的 macOS 构建任务在打包前强制校验 Developer ID 与 App Store Connect 公证凭据齐备；macOS 签名密钥仅作用于 macOS job，严禁暴露给 Windows 或 Linux 构建任务。
- 发布验收必须对打包后的 `.app` 实测 `codesign`、`xcrun stapler validate` 与 `spctl` 评估通过。

### 4.2 打包桌面启动与 Windows NSIS 安装器验收

- 源码测试与打包成功不足以批准桌面发布；发布工作流必须在受支持的可执行平台上实际启动**打包后的可执行产物**。无法运行目标架构的构建任务只能记为“仅打包证据”，不得宣称为启动验收通过。任一启动失败直接阻断发布。
- **Windows x64 双次隔离启动门禁**：基于受支持的稳定版升级配置目录连续启动两次打包产物——首次启动须完成升级前安全快照、渲染层持久化交接并正常退出；二次启动须完成权威发布/协调并无报错加载窗口。
- **Windows NSIS 安装器全生命周期验收**：提升 Release Draft 前，须在 `main` 上以目标 `tag` 触发 `.github/workflows/windows-installer-acceptance.yml`，对下载的候选包执行真实 NSIS 安装、卸载与重装，并在保留隔离配置下验证全部三条历史 IndexedDB 恢复链路。该验收工作流的 checkout 必须与目标 `tag` 的应用源码完全一致；仅测未打包可执行文件不能替代安装器验收。

### 4.3 Windows SignPath 集成测试边界

- `.github/workflows/signpath-test.yml` 为手动、非发布集成测试：在 GitHub-hosted runner 上构建单个 Windows x64 NSIS 安装包并提交至固定 `test-signing` 策略。
- 仓库变量 `SIGNPATH_ORGANIZATION_ID`、`SIGNPATH_PROJECT_SLUG`、`SIGNPATH_ARTIFACT_CONFIGURATION_SLUG` 与 Actions Secret `SIGNPATH_API_TOKEN` 仅通过 GitHub 配置注入，严禁进入工作流文件、日志或文档；仓库必须安装受限于本仓的 SignPath GitHub App。
- 该测试仅对 ZIP 根目录 `PromptHub*.exe` 外层安装器做测试签名，由 `scripts/verify-signpath-test.ps1` 在临时 runner 机器证书存储区校验并在 `finally` 清理（拒绝在非 GitHub-hosted runner 运行，不使用交互式 `CurrentUser\Root`）。测试产物在 Actions 保留 7 天且命名带显式测试标记，严禁进入 GitHub Releases、更新清单或镜像。验收通过必须完成 SignPath 服务签名请求、Windows 验签成功并取得可下载的测试产物，仅工作流语法检查不构成验收。

### 4.4 Cloudflare R2 稳定直链镜像

- `.github/workflows/release.yml` 仅在配置好 R2 Secrets 后于稳定版发布同步 6 平台安装包、`checksums.txt` 与 `latest/latest.json`。
- 仅当全部 6 平台公开 R2 URL 返回 HTTP 200 且 SHA-256 与 GitHub Release 资产一致后，方可通过 `PROMPTHUB_USE_CDN_MIRROR=1` 将官网与 README 直链切换至 CDN。

---

## 5. 防泄露与本地门禁命令

- **防泄露红线**：公开仓严禁提交本机用户主目录绝对路径、内部协作日志、私有仓库名、真实 API Key/Token/私钥；测试夹具中的假路径或占位密钥须明确非真实凭据。
- **验证节奏**：日常发布相关改动运行 `pnpm verify:release:quick`；打 tag 或发布候选必须运行完整 `pnpm verify:release`。

```bash
# 版本对齐、CI 配置与文件行数门禁
pnpm test:ci-config
pnpm lint:file-size
node --test scripts/version-alignment.test.mjs

# 快速发布门禁与全量发布门禁
pnpm verify:release:quick
pnpm verify:release
```
