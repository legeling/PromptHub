# 发布、签名与 CI 门禁（Release & CI）

本子系统定义 PromptHub 的显式发布状态源、版本对齐契约、稳定版与预览版分发规则、macOS 签名公证、Windows 打包启动与安装器验收、SignPath 集成测试，以及风险感知验证与防泄露门禁。本页完整承接原 `release-rules.md` 全部稳定契约。

---

## 1. 职责与边界

- **唯一显式发布状态源**：根目录 `release-channels.json` 明确记录当前已公开的 `stable`（稳定版）与 `preview`（预览版）版本号、标签、发布日期与分发形态。**开发主干的 `package.json` 版本号不等于已发布版本**；未发布候选绝不得覆盖官网或 README 的「最新稳定版」下载入口。
- **公开更新日志唯一真相**：根目录 `CHANGELOG.md` 的目标版本章节是公开更新内容的唯一来源，GitHub Release、应用内更新说明与官网同步复用该正文，禁止 `--generate-notes` 自动拼接提交历史或 PR 列表。
- **草稿分发隔离**：仅创建版本 tag 或 GitHub Release Draft 不得触发自托管容器镜像发布、Homebrew 更新、npm 发包、R2 稳定镜像切换或独立官网重建事件；上述动作仅在 `release.published`（非草稿稳定版）或维护者显式批准的手动流程后执行。

---

## 2. 核心源码路径与关键符号

| 模块 | 源码路径 | 关键职责与符号 |
| --- | --- | --- |
| 显式发布状态源 | `release-channels.json`、`CHANGELOG.md` | 声明已公开 `stable` / `preview` 渠道元数据与公开变更日志正文 |
| 版本对齐门禁 | `scripts/version-alignment.test.mjs`、`packages/core/src/cli/types.ts`、`apps/mobile/app.json` | 校验根与各应用 `package.json`、`CLI_VERSION`、`CHANGELOG.md` 与 7 语言 README 版本一致性 |
| 发布元数据与发布后分发 | `scripts/release-metadata.mjs`、`scripts/release-metadata.test.mjs`、`scripts/release-post-publish.mjs`、`scripts/release-post-publish.test.mjs` | 解析 `release-channels.json` 与 `CHANGELOG.md` 中的显式已发布稳定版元数据；在 `release.published` 或手动 `publish_tag` 触发后统一校验正式发布态与原包版本，幂等发布 `prompthub-cli` 并通知独立官网重建 |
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
- **`0.6.5` 及之后版本：整块分语规范（上英下中 + `<!-- lang:zh -->`）**：
  - 不再逐条穿插中英文，统一采用「上半纯英文整块 + `---` 分隔线 + 独立一行 `<!-- lang:zh -->` + 下半纯中文整块」：
    ```markdown
    ## [0.6.5] - YYYY-MM-DD

    ### Features

    - **Feature Title**: Concise English description.

    ---

    <!-- lang:zh -->

    ### 新功能

    - **功能短标题**：简洁中文说明。
    ```
  - 桌面端更新弹窗识别 `<!-- lang:zh -->` 后，中文界面仅展示下半中文块，非中文界面仅展示上半英文块，不再受限于固定英文分类白名单或加粗正则，同时保留条目卡片排版。
  - 上半英文块严禁混入中文字符，下半中文块必须包含有效中文条目，且两块均须非空。
- **`0.6.4` 及更早历史版本兼容说明**：
  - `0.6.4` 沿用历史逐条双语结构以兼容 `0.6.2`/`0.6.3` 老客户端白名单（`### 新功能 / Features`、`### 改进 / Improvements`、`### 问题修复 / Fixes`、`### 安全 / Security`、`### 维护 / Maintenance`、`### 升级说明 / Upgrade notes` 与 `- **中文短标题**：中文说明` + 2 空格缩进 `- **English Title**: English description`）；无 `<!-- lang:zh -->` 标记时，桌面端自动平滑回退到该兼容投影逻辑。
- `scripts/version-alignment.test.mjs` 对 `CHANGELOG.md` 实施分级自动化门禁：`0.6.5` 及之后版本强制校验 `<!-- lang:zh -->` 整块分语结构，`0.6.4` 维持旧白名单结构检查，`0.6.3` 及更早历史存档保持跳过。
- 严禁写入聊天引用、内部协作过程、提交标题堆砌、测试数量、CI 流水账或维护者签名操作细节；草稿与正式发布保持同一份已审阅正文，发布日期仅在实际发布后确认。

---

## 4. 平台签名、公证与打包启动验收契约

### 4.1 macOS Developer ID 签名与公证

- macOS 桌面发布构建必须开启 **Hardened Runtime**，使用 Developer ID Application 证书签名，并在公开发布前完成 Apple **公证（Notarization）** 与票据装订。
- macOS 应用内直接更新必须发布经签名与公证的 **ZIP** 载荷及匹配的 `latest-mac*.yml` 元数据；**DMG** 作为首次安装分发介质。
- GitHub Actions 的 macOS 构建任务在打包前强制校验 Developer ID 与 App Store Connect 公证凭据齐备；macOS 签名密钥仅作用于 macOS job，严禁暴露给 Windows 或 Linux 构建任务。
- 发布验收必须对打包后的 `.app` 实测 `codesign`、`xcrun stapler validate` 与 `spctl` 评估通过。

### 4.2 打包桌面启动与 Windows NSIS 安装器验收

- Windows 打包通过根目录 `package.json` 的 `pnpm.patchedDependencies` 应用 [用户安装目录读取补丁](../../patches/app-builder-lib@25.1.8.patch)。该补丁回补 [上游修复 #9769](https://github.com/electron-userland/electron-builder/pull/9769)，按字符串结束符和目标容量读取 Shell 返回的路径，并在成功和失败时释放非空指针。升级打包工具时，先检查实际安装的 `multiUser.nsh` 并通过安装器契约测试，再决定是否移除补丁。
- `resources/upgrade-data.nsh` 通过 `customHeader` 注册前置安装段。旧卸载器执行前等待应用退出，将安装树内的 `data` 整体同卷改名到安装目录旁的 `<安装目录名>.prompthub-upgrade-data`，连同旧库、媒体和安全点一起保护。等待按进程名覆盖所有用户会话，不强制结束其他用户的进程。安装目录与注册表路径统一解析绝对路径，展开已存在部分的短名后比较。旧目录已消失或经检查不含用户数据时允许换目录安装。仅检查将被卸载的注册范围。当前用户安装只查 HKCU，机器级安装同时查 HKLM 和 HKCU。直接卸载在范围选定后的首个必选卸载段检查最终目录，交互与静默模式都在删除前拒绝含用户数据的目录。异根残留数据、未知位置的旧库、进程未退出或暂存冲突均阻断升级。安装后在启动前归位，静默安装的二次进程检查失败和旧卸载器失败也在退出前同步归位，仅恢复本次移出的目录，改名失败最多尝试 5 次。中断时保留两处目录，先核验原库和安全点，禁止覆盖或清理暂存目录。
- 候选标签与分支双包任务在原有验收前均运行 [全新静默安装检查](../../apps/desktop/scripts/test-windows-clean-install.ps1)。仅在 GitHub 托管 Windows x64 环境运行，分别以 `/S /currentuser` 和 `/S /allusers` 测试默认路径及显式 `/D` 路径。默认路径必须省略 `/D`，因为模板初始化时可能先创建命令行指定的目录。每轮事前拒绝既有注册项、目标目录与暂存目录，显式路径还要求父目录不存在。安装须返回 0，校验对应注册范围、主程序和卸载器后，在隔离配置中运行两次打包启动烟测。最后原地静默卸载，核实退出码、注册清理和目录移除，不递归强删残留数据。
- 候选标签任务随后检查旧目录含 `IndexedDB` 时禁止改目录安装、移除测试标记后允许迁移程序，再在安装树内直接创建隔离样本，首启后验证暂存冲突会阻止卸载、卸载器无法执行时能归还数据，再用同一候选包静默覆盖安装。检查普通旧文件已被卸载，比对主库及升级快照的 SHA-256。默认目录仅留空 `logs`，保持安装树内的样本原位二次启动，检查安装树内新增启动事件、设置和 Skill 完整性以及默认目录无新库。验收结束清理隔离样本。该模式保持候选标签与检出源码一致的门禁。
- 分支双包验收仅填写 `baseline_tag=v0.7.2`，留空 `tag`。独立只读任务在 GitHub 托管 Windows x64 上构建指定提交的未签名 NSIS 安装包，校验官方旧版安装包的 SHA-256 后安装。旧版首次启动生成真实库和升级快照，验收脚本通过独立的原生 `better-sqlite3` 写入带有首版记录的 Prompt 和 Skill 元数据，保留 `skills.content` 为 NULL，将正文写入 `data/skills/<id>/files/SKILL.md`。桌面应用仍使用仓库锁定的 SQLite 驱动。
- 验收先确认含数据时换目录会被拒绝、暂存冲突和卸载器不可用时库与快照保持原样，再覆盖安装。用 `/currentuser` 明确指定用户范围，调用新卸载器静默卸载含数据的安装，必须返回 2 并保留程序、卸载器和样本。新版启动前核对库、Skill 入口文件及快照的联合摘要和 `app.asar`，移走旧版显式指针并只留下空日志目录。新版启动只接受安装树 `data/logs/startup.log` 中本次进程新增的记录，核验版本跳转、非空库路径、`already-canonical`、`already-complete`、窗口就绪和设置读取成功后写入的 `startup:smoke_ready`。恢复模式、非正常退出、关闭后访问数据库或缺少记录均会阻断验收。随后核对活动库及新安全快照中的两类资产。两份库的 `local_repo_path` 均应指向原受管目录，分别从活动目录与快照目录读取 `SKILL.md` 核对正文和 SHA-256。清理样本后验证可换目录安装并卸载。验收不上传安装包，不替代标签验收，也不覆盖应用内更新下载和退出流程。

- 源码测试与打包成功不足以批准桌面发布；发布工作流必须在受支持的可执行平台上实际启动**打包后的可执行产物**。无法运行目标架构的构建任务只能记为“仅打包证据”，不得宣称为启动验收通过。任一启动失败直接阻断发布。
- **Windows x64 双次隔离启动门禁**：基于受支持的稳定版升级配置目录连续启动两次打包产物——首次启动须完成升级前安全快照、渲染层持久化交接并正常退出；二次启动须完成权威发布/协调并无报错加载窗口。
- **Windows NSIS 安装器全生命周期验收**：提升 Release Draft 前，须在 `main` 上以目标 `tag` 触发 `.github/workflows/windows-installer-acceptance.yml`，对下载的候选包执行真实 NSIS 安装、卸载与重装，并在保留隔离配置下验证全部三条历史 IndexedDB 恢复链路。该验收工作流的 checkout 必须与目标 `tag` 的应用源码完全一致；仅测未打包可执行文件不能替代安装器验收。

### 4.3 Windows SignPath 集成测试边界

- `.github/workflows/signpath-test.yml` 为手动、非发布集成测试：在 GitHub-hosted runner 上构建单个 Windows x64 NSIS 安装包并提交至固定 `test-signing` 策略。
- 仓库变量 `SIGNPATH_ORGANIZATION_ID`、`SIGNPATH_PROJECT_SLUG`、`SIGNPATH_ARTIFACT_CONFIGURATION_SLUG` 与 Actions Secret `SIGNPATH_API_TOKEN` 仅通过 GitHub 配置注入，严禁进入工作流文件、日志或文档；仓库必须安装受限于本仓的 SignPath GitHub App。
- 该测试仅对 ZIP 根目录 `PromptHub*.exe` 外层安装器做测试签名，由 `scripts/verify-signpath-test.ps1` 在临时 runner 机器证书存储区校验并在 `finally` 清理（拒绝在非 GitHub-hosted runner 运行，不使用交互式 `CurrentUser\Root`）。测试产物在 Actions 保留 7 天且命名带显式测试标记，严禁进入 GitHub Releases、更新清单或镜像。验收通过必须完成 SignPath 服务签名请求、Windows 验签成功并取得可下载的测试产物，仅工作流语法检查不构成验收。

### 4.4 Cloudflare R2 镜像、npm CLI 发包与官网重建联动

- `.github/workflows/release.yml` 的 `verify-group` 矩阵（`web` 组）将 `apps/web-cloudflare` 的 lint、typecheck、test 与依赖 `web-build` 的 Wrangler dry-run 构建纳入发版阻断门禁。
- **Cloudflare R2 稳定直链镜像**：仅在配置好 R2 Secrets 后于非草稿稳定版发布时同步 6 平台安装包、`prompthub-cli-<ver>.tgz`、`checksums.txt` 与 `latest/latest.json`。
- **正式发布后分发入口（`publish-distribution`）**：`.github/workflows/release.yml` 监听 `release.published` 并支持 `workflow_dispatch` 传入 `publish_tag` 按标签手动重试；触发时跳过跨平台重建与 `--clobber` 上传，只读拉取已验收 Release 附件，统一校验非草稿、非预发布、标签严格匹配 `v<major>.<minor>.<patch>` 且原包 `package.json` 版本一致。
- **npm 公开 CLI 发包**：`apps/cli` 以无作用域公开包名 `prompthub-cli` 发布；仅在统一校验通过且配置 `NPM_TOKEN` 时，以规范化 `./` 本地路径执行 `npm publish --provenance --access public`（同版本已在 npm 存在则跳过，非 `E404` 查询异常明确报错中止，无 Secret 安全跳过）。
- **独立官网重建联动**：稳定版统一校验通过且配置 `INTERNAL_WEBSITE_DISPATCH_TOKEN` 时，发送 `repository_dispatch` 事件 `prompthub-release-published`（`client_payload: { tag, version }`，要求 HTTP 204）触发官网自动重建；未配置 Secret 时打印提示并安全跳过，不阻塞发布。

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
