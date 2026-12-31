# Skill 与 Plugin 生态（Skills & Plugins）

本子系统负责 Skill 与 Plugin 的本地托管库、多文件目录包校验、远端商店/Git 导入、安全扫描，以及向各类 AI Agent 原生目录的分发、卸载与更新同步。

---

## 1. 职责与边界

- **SQLite 元数据 + 目录包文件**：Skill 与 Plugin 的元数据、标签、收藏、来源信息与版本历史由 SQLite 管理；完整目录包文件（含 `SKILL.md`、嵌套文本与二进制资源、原生 manifest）落盘在受管存储目录中，保持整包无损读写与导出。
- **所有权区分**：严格区分「PromptHub 托管包/受管副本」与「用户外部原目录/外部软链」。删除或卸载托管记录前明确提示所有权范围，避免误删用户外部仓库。
- **平台分发策略**：按 `packages/shared/constants/skill-distribution-targets.ts` 与平台能力矩阵决定复制（copy-only，如 Cherry Studio、Claude Desktop）或受管软链分发；所有路径写入受目录穿越与软链逃逸保护。Grok App（`grok-app`）通过独立模式 `agent-home/skills`（支持经软链校验的 `$GROK_APP_HOME/agent-home/skills`）独立发现、分发与卸载 Skills，与 Grok Build CLI（`~/.grok/skills`）完全隔离。Block Goose（`goose`）通过其原生 `<rootDir>/skills` 目录（macOS/Linux `~/.config/goose/skills`、Windows `%APPDATA%\Block\goose\config\skills`）独立发现、分发与卸载 Skills，避免跨平台 `..` 路径逃逸及卸载时误伤其他平台共享的 `~/.agents/skills`（共享目标继续由 `agent-skills-global` 独立管理）。Devin CLI（`devin`）通过其原生 `<rootDir>/skills` 目录（macOS/Linux `~/.config/devin/skills`、Windows `%APPDATA%\devin\skills`，Linux 支持经软链校验的 `$XDG_CONFIG_HOME/devin/skills`）独立发现、分发与卸载 Skills，复用全祖先及父目录软链拦截防护。Factory Droid（`droid`）通过其原生 `<rootDir>/skills` 目录（默认 `~/.factory/skills`，支持经软链校验的 `$FACTORY_HOME_OVERRIDE/.factory/skills`）独立发现、分发与卸载 Skills，复用全祖先及父目录软链拦截防护。Alma（`alma`）通过其跨平台原生 `~/.config/alma/skills` 目录（Windows `%USERPROFILE%\.config\alma\skills`）独立发现、分发与卸载 Skills，不触碰 Alma 运行时额外读取的 Claude/Codex/`~/.agents/skills` 目录，复用全祖先及父目录软链拦截防护。Charmbracelet Crush（`crush`）通过其原生 `<rootDir>/skills` 目录（macOS/Linux `$XDG_CONFIG_HOME/crush/skills` 默认 `~/.config/crush/skills`，Windows `%LOCALAPPDATA%\crush\skills`）独立发现、分发与卸载 Skills；因 Crush 在 Windows 上跳过 NTFS junction，已通过 `skillDistributionModeByOs.win32 = "copy-only"` 在 Windows 上强制走复制分发，避免安装后 Crush 不可见，并复用全祖先及父目录软链拦截防护。MiniMax Code（`minimax-code`）通过其数据目录下的原生 `<dataDir>/skills` 目录（按 `$MINIMAX_DATA_DIR` → `$MAVIS_DATA_DIR` → MiniMax Code Desktop 迁移目录 → 默认 `~/.minimax` 解析，拒绝相对路径与不安全软链）独立发现、分发与卸载 Skills，并复用全祖先及父目录软链拦截防护。Mistral Vibe（`vibe`）通过其主目录下的原生 `<vibeHome>/skills` 目录（按 `$VIBE_HOME` 经 POSIX `~\`/相对路径/普通文件/不安全软链校验后回退默认 `~/.vibe`，Windows 默认 `%USERPROFILE%\.vibe`）独立发现、分发与卸载 Skills，不误触共享的 `~/.agents/skills`，并复用全祖先及父目录软链拦截防护。DevEco Code（`deveco`）通过其配置根目录下的原生 `<devecoDir>/skills` 目录（按 `$DEVECO_CONFIG_DIR` → `$XDG_CONFIG_HOME/deveco` → 默认 `~/.config/deveco` 解析，拒绝相对路径、普通文件与不安全软链）独立发现、分发与卸载 Skills，不误触 `~/.claude/skills` 或 `~/.agents/skills`，并复用全祖先及父目录软链拦截防护。StepCode（`stepcode`）基于 `stepfun-ai/Step-Code 3ba89e0c` 实证无用户级本地 Skills 目录，严格声明 `skillsSupported: false`：不进入桌面/CLI 可分发 Skills 平台列表、自动跳过自愈与扫描、`getPlatformSkillsDir` 与 CLI `skill distribute --platform stepcode` / `agent configure stepcode --skills-path` 均 fail-closed 拒写。PI-Desktop（`pi-desktop`）通过其 Agents 根目录下的 `<agentsDir>/skills` 目录（按 `$PI_DESKTOP_AGENTS_DIR` 经严格绝对路径、防 `~/../` 穿越、非普通文件与不安全软链校验后回退默认 `~/.agents`，Windows `%USERPROFILE%\.agents`）独立发现、分发与卸载 Skills，并复用全祖先及父目录软链拦截防护（默认落在 `~/.agents/skills` 时与 `agent-skills-global` 共享目录按真实路径共存，但不作为 PI-Desktop 已安装探测依据）。Claude Desktop Cowork Skills 通过 `packages/core/src/skills/claude-desktop-skill-platform.ts` 与 `claude-desktop-skill-manifest.ts` 仅发现 `<rootDir>/local-agent-mode-sessions/skills-plugin/<org>/<account>/` 中含合法非软链 JSON 对象 `manifest.json` 或 `.claude-plugin/plugin.json` 的真实已初始化账号目录（桌面通用扫描、Agent 专页与 CLI 默认 `skill scan` 同口径），分发前校验源包存在合法非软链 `SKILL.md`，强制以 copy 模式多账号原子同步（任一账号失败时回滚前序与当前账号副本及清单）并维护同级 `manifest.json`（无损保留顶层扩展键及用户原有未托管旁项原始字段，含数字型 `updatedAt`，仅对 PromptHub 托管条目写入 ISO `updatedAt` 与托管归属标记）；按名称停发与按路径单卸载统一校验全祖先及 `skills/` 父目录无软链与 `.prompthub-managed.json` 托管标记，严拒删除用户未托管目录，并在目录已缺失时支持重试清理失效的 PromptHub 托管清单项；无已初始化账号时 fail-closed 提示，不创建伪造目录。

---

## 2. 核心源码路径与关键符号

| 层级 | 源码路径 | 关键职责与符号 |
| --- | --- | --- |
| 共享常量与校验 | `packages/shared/constants/skill-package.ts`、`packages/shared/constants/skill-distribution-targets.ts`、`packages/shared/utils/skill-file-snapshot.ts`、`packages/shared/utils/gitlab-auth.ts`、`packages/shared/types/npx-skills.ts`、`packages/shared/utils/npx-skills.ts` | Skill 包结构限制、分发目标配置、`SKILL_SNAPSHOT_SYNC_VERSION`、无损编码快照校验、主机绑定 GitLab 认证规范化，以及 `npx skills` 锁文件解析校验契约 |
| SQLite 数据层 | `packages/db/src/skill.ts`、`packages/db/src/skill-metadata.ts`、`packages/db/src/plugin.ts` | `SkillDB`、`PluginDB`、版本历史、标签与指纹算法字段 |
| Core Skill/Plugin 库 | `packages/core/src/skills/git-exclude.ts`、`packages/core/src/skills/distribution-self-heal.ts`、`packages/core/src/skills/platform-service.ts`、`packages/core/src/skills/npx-skills-fs.ts`、`packages/core/src/skills/npx-skills-import.ts`、`packages/core/src/skills/npx-skills-export.ts`、`packages/core/src/canonical-plugin-library.ts`、`packages/core/src/git-package-directory.ts`、`packages/core/src/plugin-library/service.ts`、`packages/core/src/plugin-library/package-materialization.ts`、`packages/core/src/plugin-library/git-archive-fallback.ts`、`packages/core/src/plugin-library/distribution.ts`、`packages/core/src/plugin-library/marketplace.ts` | 项目级 `.git/info/exclude` 零污染管理、外部同名 Skill 双向裁决、删源 Dangling 断链自愈、`npx skills` 锁文件探测/受管导入/反向导出、Plugin 托管库、Git 传输容错与无 Git 公开 HTTPS ZIP 归档安全回退、校验、分发与商店索引整合 |
| Desktop Skill 主进程 | `apps/desktop/src/main/services/skill-installer.ts`、`apps/desktop/src/main/services/skill-installer-remote-package.ts`、`apps/desktop/src/main/services/skill-package-download.ts`、`apps/desktop/src/main/services/skill-safety-scan.ts`、`apps/desktop/src/main/services/skill-platform-symlink-reconciliation.ts`、`apps/desktop/src/main/services/skill-repo-sync.ts`、`apps/desktop/src/main/ipc/skill/npx-skills-handlers.ts` | 远程 Git / HTTPS 归档回退下载、压缩包解压防护、静态预检安全扫描、历史软链协调、仓库同步，以及 `npx skills` 扫描/导入/反向导出 IPC 边界 |
| Desktop Plugin 主进程 | `apps/desktop/src/main/services/desktop-plugin-distribution.ts`、`apps/desktop/src/main/services/plugin-native-installation.ts`、`apps/desktop/src/main/services/codex-plugin-service.ts`、`apps/desktop/src/main/ipc/plugin.ipc.ts`、`apps/desktop/src/main/ipc/plugin-codex.ipc.ts` | 多原生 manifest 识别、Desktop/Codex 原生分发与隔离导入缓存 |
| Desktop 渲染层 | `apps/desktop/src/renderer/stores/skill.store.ts`、`apps/desktop/src/renderer/stores/plugin.store.ts`、`apps/desktop/src/renderer/components/plugin/PluginManager.tsx`、`apps/desktop/src/renderer/services/github-skill-store.ts`、`apps/desktop/src/renderer/services/clawhub-store.ts` | Skill/Plugin 视图状态、商店浏览、批量标签与源更新工作流 |
| 四合一静态市场底座 | `packages/core/src/market/market-engine.ts`、`packages/core/src/market/market-fetcher.ts`、`services/market-edge/src/worker.ts`、`services/market-edge/src/community-share-package.ts`、`scripts/build-market-registry.mjs` | 跨 Prompt / Skill / MCP / Plugin 复用的零后端静态分发引擎（L0 + 10m SWR + 5s 镜像竞速）、Cloudflare Edge Worker/D1/R2/KV 社区商店直传与匿名互动服务，以及社区上游聚合构建器 |
| Skill / Plugin 社区商店直传与安全安装 | `packages/core/src/community-share/package-share.ts`、`packages/core/src/community-share/package-client.ts`、`apps/desktop/src/main/services/community-share-package-install.ts`、`apps/desktop/src/renderer/services/skill-community-store.ts`、`apps/desktop/src/renderer/services/plugin-community-store.ts` | Skill/Plugin 单次读取零 TOCTOU 安检打包、双模式发布（公开 GitHub 源登记 + 10 MiB R2 ZIP 直传）、受控同源下载与强制 SHA-256 + 静态安全扫描安装闭环，以及双商店实时合并与「全部 / 精选」筛选 |

---

## 3. 状态流转与核心契约

### 3.1 Skill 远程安装与无 Git 回退

- 从公开或私有 GitHub / GitLab（含 `gitlab.com` 多级子群组与配置了 `gitlabHost` 的企业自托管实例）仓库导入 Skill 时，优先使用受控 Git 传输拉取完整目录包；在 Desktop 端或 CLI 宿主缺少 `git` 可执行文件或 Git 传输失败时，自动回退至有界 HTTPS 归档下载（含 GitLab `/-/archive/<ref>/<repo>-<ref>.zip`）与安全解压（`skill-package-download.ts`、`skill-archive-extractor.ts`、`git-materialize.ts`）。
- **主机绑定 GitLab 认证边界（Desktop + CLI 同口径）**：`gitlabHost`（空默认 `gitlab.com`）、`gitlabUsername`（空默认 `oauth2`）与 `gitlabToken` 仅在请求或仓库目标的 `host[:port]`（大小写不敏感、含非默认端口精确比对）命中配置的 GitLab 目标时注入。Git 通道仅通过进程级 `GIT_TERMINAL_PROMPT=0` 与 `GIT_CONFIG_*` 注入 `http.<origin>/.extraHeader=Authorization: Basic ...`，严禁将凭据拼入 clone URL、写入 `.git/config` 或落入 SQLite `source_url`；HTTPS 归档/Raw 通道在未指定自定义用户名（或为 `oauth2`）时附带 `PRIVATE-TOKEN`，指定自定义用户名时附带 `Authorization: Basic`，且跨 origin/host 重定向时立即剥离 `PRIVATE-TOKEN` 与 `Authorization`。默认 `gitlab.com` 强制 HTTPS；自托管 `gitlabHost` 若命中内网/私有地址，沿用现有 `allowPrivateNetwork` 与有界受控校验策略，不无条件放开任意 SSRF。认证失败归类为独立错误码 `gitlab-authentication`，诊断日志与错误摘要统一脱敏不回显明文凭据。
- 导入前经 `skill-validator.ts` 与 `skill-safety-scan.ts` 校验入口文件、嵌套路径与预检安全报告（`safetyReport.scanMethod` 保留来源元数据）；导入失败或中断时保留原托管库完好，不残留半成品目录。

### 3.2 Plugin 多原生 Manifest、隔离导入与无 Git 公开 HTTPS 归档回退

- Plugin 导入先进入隔离缓存目录校验（避免与 canonical 命名空间冲突），识别受支持平台的原生 manifest 结构，并按相对路径排序生成确定性多文件快照。
- **Plugin Git 传输容错与安全回退（`package-materialization.ts`、`git-archive-fallback.ts`、`marketplace.ts`）**：商店安装（`materializeGitPackage`）与来源导入（`materializeGitSourcePackage`）的 `git` 子进程统一注入 `GIT_TERMINAL_PROMPT=0`（原样保留其余环境与用户代理配置）并显式识别 `ENOENT`（`GIT_UNAVAILABLE`）。商店预览（支持 GitHub 与 GitLab 同仓/跨仓/多级子群组）、安装下载与更新检查统一经 `resolveMarketPluginGitTarget` 解析目标仓库与版本引用（`revision` > `branch` > 同仓 `rawJsonUrl` 经 `marketplaceFile` 完整后缀剥离得到的分支并统一归一化 `refs/heads/` 与 `refs/tags/` > GitHub/GitLab 默认 `main`，严禁跨仓继承商店分支），入库前核对磁盘解压清单与预览名称及版本，名称缺失/空白或名称/版本不一致时一律中止并清理（`MANIFEST_MISMATCH`）。当本机缺失 `git` 或 Git 传输失败时，仅对无内嵌凭据、非本地/私网/云元数据主机的公开 `https://` 仓库自动回退至 HTTPS ZIP 归档下载（复用 `parseGitRepo` + `buildGitArchiveUrl`，支持 GitHub `codeload.github.com`、GitLab `/-/archive/` 与通用 `/archive/<ref>.zip` 及 `packagePath` 子目录提取）；下载经 `fetchRemoteBytes` 强制逐跳 HTTPS 与 DNS/SSRF/重定向校验、绝不附带 GitHub/GitLab 认证头，解压经 ZIP 中央目录预检 + 流式有界解压严防 Zip-Slip、Unix 符号链接、多根/无根归档、大小写重名及体积/文件数炸弹（完整保留 `PACKAGE_TOO_LARGE` 错误码）。SSH、明文 `http://`、`file://`、本地路径与私网/元数据地址一律 fail-closed 拒绝回退并输出脱敏缺失 Git 诊断；双传输均失败时脱敏合并诊断并彻底清理临时目录零残留。
- 本地 Plugin 来源位置通过设备投影持久化并校验；批量修改 Plugin 标签若出现部分失败，保留失败项选择与输入，允许仅重试失败条目。

### 3.3 启动迁移、历史软链修复与分发自愈

- 应用升级启动时，遇到无法识别的旧 Skill 目录会完整保留原文件并继续启动，不阻断主流程；受管历史软链由 `skill-platform-symlink-startup.ts` 与 `skill-platform-symlink-reconciliation.ts` 按规范化目录去重协调修复。Antigravity CLI 历史 `~/.gemini/antigravity-cli/skills` 下受管 Skill 由 `antigravity-cli-skills-v1` 幂等迁移至与 Antigravity 桌面端共享的 `~/.gemini/config/skills`（同 ID 去重、冲突 fail-closed、非托管用户 Skill 原样保留并通过只读发现兼容可见）；Kimi Code 2.x 主写入与扫描遵循 `$KIMI_CODE_HOME/skills`（默认 `~/.kimi-code/skills`，环境变量命中软链时安全回退），同时经 `skill-installer-agent-discovery.ts` 与 `skill-installer-platform.ts` 对 Kimi CLI 1.x 历史 `~/.kimi/skills` 保持只读发现与非空实质安装识别，绝不静默丢弃、误删旧目录或在空目录误报已安装；仅当 `~/.kimi/skills` 与当前生效写入根不同时才按只读兼容目录发现，显式将 `KIMI_CODE_HOME` 指向 `~/.kimi` 时视为主写入根。
- **项目级 `.git/info/exclude` 零 Git 污染**：`packages/core/src/skills/git-exclude.ts` 在项目级分发（兼容标准 `.git` 与 Git worktree `.git` 指针/`commondir`）时通过独立受管标记块维护 `.git/info/exclude`，不触碰项目 `.gitignore`，卸载时自动清理受管块并保留用户手工规则。
- **外部同名 Skill 双向裁决**：`getSkillMdInstallStatusDetailsForSkill` 在检测到外部非托管同名目录时附带 `sameNameConflict`（含双侧路径、更新时间、文件数与摘要）；用户经 `skill:resolveSameNameConflict` 可选择 `keep_agent`（保留原件跳过）或 `use_library`（先完整备份 Agent 原件至 `backups/skill-conflicts/` 再替换为库版）。
  - 详情页和快速安装使用同一冲突弹窗。单个 Agent 直接对比并选择版本。多个 Agent 默认只勾选打开时的 Agent，点击对比不会更改选择。可全选、清空或只选当前对比项。提交时按勾选范围逐项执行，未选中的 Agent 不发起裁决。
  - 多个 Agent 的处理结果分别保留在弹窗中。失败不影响后续目标，重试只对勾选的失败项重复各自上次的决定。成功项锁定，每批只用新增成功项刷新状态，刷新失败保留弹窗并提示，不会重做备份或替换。失败回执只显示已知平台错误码对应的本地化原因或通用提示，不回显原始异常。保留原件仅跳过本次下发，不改变今后的默认策略。
- **外部删源 Dangling 断链阻断与清理**：当本地源目录被外部删除或目标软链失效时，状态标为 `dangling` 并以 `source-dangling` 错误码阻止继续分发；用户可通过 `skill:cleanupDangling` 清理失效软链、激活记录与孤立源绑定。

### 3.4 四合一零后端市场底座与上游聚合

- `packages/core/src/market/*` 为 Prompt / Skill / MCP / Plugin 提供统一的静态索引拉取引擎、可信镜像 5 秒宽限竞速、安全头剥离与匿名热度统计（60 分钟缓存）。
- `scripts/build-market-registry.mjs` 负责社区 PR 静态索引构建与上游适配（Official MCP Registry、Skills.sh、`marketplace.json`、GitHub Topic 且默认过滤 archived/fork 仓库），全部条目强制标记 `curated` / `upstream` / `unreviewed` 三级信任标签。
- `services/market-edge/src/worker.ts` 为独立部署的 0 成本 Cloudflare Worker 模板，提供 R2 主读 + GitHub `dist` Raw 降级与 KV 匿名安装计数（严格白名单与每分钟限流，不接收任何用户隐私字段）。

### 3.5 `npx skills` 锁文件双向互操作（导入与反向导出）

- **探测与解析（兼容 v1 / v2 / v3）**：`packages/core/src/skills/npx-skills-fs.ts` 与 `packages/shared/utils/npx-skills.ts` 支持自动探测全局 `~/.agents/.skill-lock.json`、`$XDG_STATE_HOME/skills/.skill-lock.json`、项目级 `<project>/skills-lock.json` 以及显式传入的锁文件或技能目录（兼容 `~/.agents/skills`、`<project>/.agents/skills`、`~/.skills`），并对全部输入根、显式路径与导出父目录执行兼容 macOS 系统根软链（`/tmp`、`/var` 等）的逐级祖先软链检查；项目级锁文件严格限定在项目本地物理目录与显式 `searchDirs` 内查找，不跨作用域隐式混借全局同名目录。锁文件畸形 JSON（固定脱敏报错不回显文件内容）、非对象或版本不受支持时 fail-closed 返回明确错误；单条条目字段非法（含绝对路径/盘符 `branch`/`ref`、非法 `commit` SHA、非严格 64 位十六进制 `computedHash`）时显式标记 `availability: "invalid"` 与脱敏原因并剥离全部未校验原始字段，不静默吞错或回显非法输入。
- **受管复制与冲突策略**：`packages/core/src/skills/npx-skills-import.ts` 对比现有库标出 `new` / `conflict` / `unchanged`（仅当 `skillPath` 非空时才允许按 `(source_url, source_directory)` 归并既有记录），支持 `skip`（默认）、`overwrite`（保留版本历史覆盖受管包；读取既有旧包遇非 `ENOENT` 错误时 fail-closed 终止覆写保全原附件）与 `rename`（生成不冲突新名并同步更新 `SKILL.md` frontmatter），以及 `dryRun` 无副作用演练与显式空选集严格不退化全量语义。本地物理包一律经临时 staging 完整复制到 PromptHub 受管目录，严禁将 `local_repo_path` 直接指向用户原始外部目录；缺失本地目录但含合法远端坐标的条目记为 `remote-only`，仅在显式开启 `includeRemote` 时复用现有安全 Git / HTTPS 归档链路按 `commit` > `ref` > `branch` 优先级拉取并按同等优先级持久化生效引用（`packages/core/src/skills/git-transport.ts` 对 commit SHA 走标准 `git init` + `remote add` + 可选 `sparse-checkout` + `fetch --depth 1` / 回落 `fetch origin` + `checkout --detach` 流程），以脱敏固定错误复核锁声明 `computedHash` 与预检扫描。
- **反向导出与防泄露**：`packages/core/src/skills/npx-skills-export.ts` 将指定或全部受管 Skill 导出为标准 `skills-lock.json`（`version: 1`），基于真实目录包按上游 `vercel-labs/skills` v1 规范计算确定性 SHA-256（排除 `.git`、`node_modules` 与 PromptHub 内部托管元数据，按 `relativePath.localeCompare` 排序并直接喂入路径与内容字节），导出前复检 `source_branch`（合法 7~40 位十六进制 SHA 导出为 `commit`，其余合法引用导出为 `branch`，非法值丢弃）并经 `hasUnsafeEnvironmentRootSymlink` 兼容 macOS `/tmp`、`/var` 系统别名同时拦截用户软链与软链目标后再原子写盘；本地自建或含非安全来源的 Skill 统一记为 `sourceType: "local"`，严禁导出任何 Token、内嵌凭据或本机私密路径。Desktop 主进程通过 `skill:scanNpxSkills`、`skill:importNpxSkills`、`skill:exportNpxSkillsLock` 暴露严格入参校验（含拒绝空过滤数组 `[]`）的 IPC 通道。

### 3.6 Skill / Plugin 社区商店双模式直传与安全安装闭环

- **边缘服务双模式发布（`services/market-edge/src/community-share-package.ts`）**：`/v1/community/shares/{skill,plugin}` 支持 `POST` / `GET`（列表与详情）/ `PUT` / `DELETE` / `like` / `report`，向后兼容既有 `prompt` / `mcp` / `rule` 路由。
  - **公开 GitHub 源登记（`sourceMode: "github"`）**：校验公开 `https://github.com/<owner>/<repo>` 仓库地址（拒绝非 HTTPS、内嵌凭据、私网地址与非法子路径/分支/SHA），写入 D1 并支持按作者 Bearer Token 更新与下架。
  - **本地安检包直传 R2（`sourceMode: "zip"`）**：客户端通过 `buildVerifiedPackageZipBuffer` 单次内存读取目录完成安全预检并打包纯净 ZIP（≤ 10 MiB），服务端独立复验 ZIP 魔数、体积/文件数/深度/解压膨胀上限、中央目录防 Zip-Slip/绝对路径/Unix 符号链接/重名/敏感密钥文件与 `SKILL.md` / Plugin manifest 合法性及文本扫描后，写入 R2 版本化路径 `community-shares/packages/<shareId>/v<version>/package.zip` 并在 D1 记录 `sha256`、`byteSize` 与 `fileCount`。版本更新与删除时严格按作者 Bearer Token / Admin Token 鉴权并原子清理旧/失效 R2 对象。
  - **受控下载端点**：`GET /v1/community/shares/package/:kind/:id` 以 `Content-Disposition: attachment`、`X-Content-Type-Options: nosniff` 与 `X-Package-Sha256` 返回对应 R2 ZIP 字节流。
- **桌面端发布与双商店合并**：
  - `CommunityPackageShareWizard` 在后台静态预检通过后提供主操作「发布到社区商店」（默认 `visibility: "public"`），发布后进入管理态（支持更新同步、从商店下架与复制短链）并即时刷新 Skill / Plugin 商店目录；「导出本地 ZIP」与「复制仓库链接」折叠为次级/离线兜底动作。
  - Skill 商店与 Plugin 商店并发合并社区公开发布列表到「全部」档（社区条目不挂「精选」徽章、不混入「精选」档、保留顶部社区风险提醒），离线或远端不可达时优雅降级不影响既有精选与市场源。
- **安装安全与防覆盖双重护栏（`community-share-package-install.ts`、`skill-store-update.ts`、`usePluginCatalogModel.tsx`）**：
  - 任何社区 Skill / Plugin 安装均须用户在风险确认弹窗中显式确认（`confirmedRisk: true`）；R2 ZIP 模式强制执行同源有界下载（≤ 10 MiB、`redirect: "error"`）、SHA-256 完整性校验与防 Zip-Slip/去软链安全解压；GitHub 模式复用受控 Git/HTTPS 归档物化；安装入库前强制运行本地静态安全扫描（`scanSkillSafetyPreflight`），`blocked` 立即中止并清理暂存目录。
  - 渲染层与主进程双重核对 `community-share:<kind>:<shareId>` 绑定来源，严禁因同名误覆盖用户手动创建的本地 Skill 或 Plugin（新建自动分配不冲突名称/ID，更新严格校验 ID 与来源双一致）。

---

## 4. 重要约束与故障语义

- **路径与解压安全（本地流式放行 + 远端 ZIP 独立防炸弹）**：
  - 本地 Skill、Plugin 与 Agent 资产的目录导入、托管复制、文件树展示、单文件编辑与分发均采用按路径流式复制与分块原生 SHA-256 指纹（`computeSkillDirectoryFingerprintStreaming`、`copySkillPackageDirectorySafe`、`computePluginPackageFingerprint`），仅保留数万级防死循环极端边界（50,000 文件 / 100,000 项 / 64 层 / 512 MiB 单文件 / 4 GiB 总量，资源包 manifest 上限 32 MiB / 100,000 文件），完整承载数千模板与数十至数百 MiB 二进制素材的大型本地 Skill/Plugin。
  - 始终严格拦截路径穿越（`..` / 绝对路径 / 控制字符）、符号链接/硬链接逃逸与非常规目录项（FIFO/socket）；远端不可信 ZIP 归档（`packages/core/src/skills/archive.ts`、`import-package.ts`、`plugin-library/git-archive-fallback.ts`、`archive-package.ts`）维护独立的防 ZIP 炸弹解压上限，社区 R2 在线直传保留 10 MiB 边缘存储包体限制。
- **非核心展示与文本预检**：
  - Skill 仓库单文件分类与读取由 `packages/core/src/skills/repo-file-content.ts` 统一实现，供 Desktop（`skill-installer-repo.ts`）与 CLI（`cli/skill/paths.ts`）共享，遵循四层判定顺序：① `PREVIEW_MIME_TYPES`（`.svg`、图片、音视频、`.pdf`，单文件 5 MiB 内返回 `data-url`、超限返回 `[file too large]`，批量遍历返回 `[binary file]`）→ ② `KNOWN_BINARY_EXTENSIONS`（归档/可执行/字体/Office/数据库/模型权重等明确二进制直接返回 `[binary file]`）→ ③ `TEXT_EXTENSIONS` + `TEXT_BASENAMES`（含 `.csv`/`.tsv`/`.tsx`/`Makefile`/`Dockerfile`/`LICENSE`/`.env` 等常见文本与点文件，1 MiB 内经严格 UTF-8 与无 NUL 校验返回正文，含坏字节安全回落 `[binary file]`，超 1 MiB 返回 `[file too large]`）→ ④ 未知扩展名内容嗅探（≤ 1 MiB 全量做无 NUL、无不可打印控制字节与严格 UTF-8 校验；> 1 MiB 仅受控读取前 8 KiB 并裁剪截断边界上的不完整多字节 UTF-8 尾字节，避免将中文大文本误判为二进制）。桌面端 `SkillFileEditor` 对 `encoding === "placeholder"`（含 `[binary file]` 与 `[file too large]`）保持只读不可编辑。
  - IPC diff 预览（单文件 1 MiB / 累计 8 MiB）与静态文本安全扫描（`readSkillTextEntriesForSafetyScan`，单文件 2 MiB / 累计 16 MiB）遇到超大文件、二进制素材或配额耗尽时按需跳过正文或截断预览，绝不阻断本地添加、托管、编辑或分发。
  - 扫描优先读取根目录的 `SKILL.md`。桌面端与 CLI 只在文档链接、规则引用或脚本命令明确指向本次跳过的包内文件时提示，按相对路径去重，只记录目标路径和首处来源行号。跨行链接按起始行定位，命令只检查实际执行目标（含 `./` 直接执行），仅 `bun`、`deno` 跳过 `run` 子命令。普通输入参数、否定指令、插图、同名异目录文件、已忽略文件、外部链接和无法解析的动态路径不触发提示。扫描不执行命令，也不为提示重读文件。
  - 更新预览只依据待安装版本的快照提示无法预览的引用，不依赖安全扫描结果，不改变更新确认流程。AI 辅助扫描保留本地读取器确认的提示，忽略模型自行生成的跳过条目。保留模型明确提供的摘要，自动摘要按合并去重后的结果计算。静态高危发现和跳过提示各保留前 100 条，报告逐项展示对应的引用位置。
- **URL 协议白名单**：Skill 的 `source_url`、`content_url` 仅允许 `http:` / `https:`；`icon_url` 仅允许 `http:` / `https:`、相对应用资源或受支持的 `data:image/*;base64`；Markdown 相对链接解析拒绝 `javascript:` / `file:`。
- **无损快照能力协商**：含完整多文件 Skill 包的同步快照携带 `SKILL_SNAPSHOT_CAPABILITY` 能力标识，防止旧版或不具备无损读写能力的客户端静默丢弃嵌套文件。
- **请求归属竞态保护**：切换 Skill 查看平台安装状态时，异步读取结果按请求序号与当前 Skill ID 校对，过期响应与旧错误不得覆盖当前视图。

---

## 5. 定向验证命令

```bash
pnpm typecheck && pnpm typecheck:tests

# Core Plugin / Skill / 市场底座契约测试
pnpm --dir packages/core exec vitest run \
  tests/canonical-plugin-library.test.ts \
  tests/canonical-skill-sources.test.ts \
  tests/plugin-metadata-migration.test.ts \
  tests/market-engine.test.ts \
  tests/market-edge-worker.test.ts \
  tests/prompt-store-service.test.ts \
  tests/skill-distribution-self-heal.test.ts
node --test scripts/build-market-registry.test.mjs

# Desktop Skill / Plugin 集成与单元回归
pnpm --dir apps/desktop exec vitest run \
  tests/unit/components/plugin-manager-library.test.tsx \
  tests/unit/main/skill-installer-utils.test.ts
```
