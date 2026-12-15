# PromptHub 工程踩坑录（Lessons Learned）

本文件记录 PromptHub 在真实缺陷排查与修复中反复出现的工程教训。修改代码前先快速浏览本页。每条记录遵循「**规则 → 原因 → 证据 → Seen 次数**」；当同一教训在不同任务中累计出现 **Seen ≥ 3** 时，必须晋升为 [docs/code-standards.md](docs/code-standards.md) / [docs/testing-standards.md](docs/testing-standards.md) 的正式规范或自动化护栏测试。

---

## 1. Zustand 同版本水合走 `merge` 而非 `migrate`，所有持久化归一化必须双路径复用

- **规则**：凡涉及 Zustand `persist` 的字段清洗、协议推断、敏感字段剔除或范围裁剪（如 `githubToken`、AI 路由、背景图、同步间隔、快捷键模式、平台排序），必须提取为共享 normalizer 并在 `persist.merge` 与 `persist.migrate` 两处同时调用。
- **原因**：当本地 `localStorage` 快照的 `version` 与当前 store 版本相同时，Zustand 不会执行 `migrate`，只执行 `merge`。仅在 `migrate` 中做校验会导致坏值或旧 token 直接进入运行态并再次落盘。
- **证据**：`apps/desktop/src/renderer/stores/settings/settings-normalizers.ts`、`apps/desktop/src/renderer/stores/settings/settings-persistence.ts` 及 `apps/desktop/tests/unit/services/settings-snapshot.test.ts`。
- **Seen**：3（已晋升为共享 normalizer 契约与多组同版本水合回归测试）

---

## 2. 原子文件发布一旦跨过提交点，清理阶段报错绝不能把部分目标回滚成混合代

- **规则**：多文件原子发布（`publishCanonicalEntries`）在所有目标替换完成后，必须立即将持久化 journal 推进至 `committed` 终态；后续删除 `.prior-*` 临时备份若遇 I/O 失败，只能保留终态并上报/记录残余清理，严禁触发回滚把已切换的新代和旧代混写在一起。
- **原因**：清理备份失败时若误走回滚分支，会在第二个文件回滚失败后留下“文件 A 为旧代、文件 B 为新代”的不可自愈撕裂状态。
- **证据**：`packages/core/src/canonical-entry-publication.ts` 及 `packages/core/tests/canonical-entry-publication.test.ts`。
- **Seen**：2

---

## 3. 预览通道选版前必须先核验当前平台的 `latest-*.yml` 资产清单

- **规则**：Desktop 更新检查筛选预览版（prerelease）时，必须先按 `process.platform` / `process.arch` 推导目标更新清单名（如 `latest-mac.yml`），过滤掉缺少对应已上传清单的 Release 后再按 SemVer 排序，且严格忽略低于当前版本的降级候选。
- **原因**：跨平台分批发布或单平台手动预览（如仅含 macOS arm64 DMG 的 prerelease）缺乏其他平台更新清单；仅按 GitHub Release 列表顺序或版本号选版会导致应用提示无法安装的假更新或错误降级。
- **证据**：`apps/desktop/src/main/updater-release-metadata.ts`、`apps/desktop/src/main/updater.ts`（提交 `473a78cec`）及 `apps/desktop/tests/unit/main/updater-real-scenario.test.ts`。
- **Seen**：1

---

## 4. 历史快照与升级备份恢复在替换活动库前必须完成清单、摘要与媒体引用预检

- **规则**：执行历史备份或升级安全点恢复时，必须在替换活动 `data/` 前完成快照清单、数据库摘要、媒体文件引用（图片/视频）以及符号链接安全校验；遇到缺失文件或非法标记立即中止，保持当前活动库与备份原样不变。
- **原因**：直接覆盖活动库后再发现历史快照缺图、缺 FTS 索引或损坏，会把本来可用的现网数据破坏掉，且容易在二次回滚失败时造成永久丢数。
- **证据**：`apps/desktop/src/main/services/upgrade-backup-restore.ts`、`packages/db/src/prompt-search-index.ts`（提交 `388d86ac9`）及 `apps/desktop/tests/unit/main/upgrade-backup-restore.test.ts`。
- **Seen**：2

---

## 5. 跨平台测试隔离必须同时覆盖 `HOME`、`USERPROFILE` 与应用配置目录，且禁止从空平台根目录物化全局规则

- **规则**：
  1. 跨平台隔离测试必须同时重写 `HOME`、`USERPROFILE` 与数据目录，并在 `finally` 中恢复原值，避免 Windows 下 `os.homedir()` 穿透写入真实用户目录。
  2. 规则工作区扫描遇到空或不存在的内置平台根目录时，不得隐式物化全局规则记录或创建外部目标文件；仅在用户显式触发部署（`rules:deploy`）时才向目标路径写入。
- **原因**：仅覆盖 `HOME` 在 Windows 宿主机仍会污染真实配置目录；而对空根目录隐式物化全局规则会导致 CLI 分发测试与桌面集成验收出现虚幻规则条目和误覆盖风险。
- **证据**：`packages/core/src/rules-workspace.ts`、`apps/desktop/src/main/ipc/rules.ipc.ts`（提交 `44c3c3156`）及 `apps/desktop/tests/unit/main/rules-workspace.test.ts`。
- **Seen**：2

---

## 6. 归档备份严禁依赖 32 位 ZIP 写端或在缓存目录对大媒体做多倍全量拷贝

- **规则**：
  1. 凡涉及用户工作区或媒体库的 ZIP 导出与导入，必须使用支持 **ZIP64**（64 位偏移、64 位大小、>65,535 条目）的异步流式读写实现，并对已压缩媒体（PNG/JPG/WebP/MP4 等）使用 Store（0 级）直通，禁止使用 32 位写端（如 `fflate` 的 `Zip`）或同步 `readSync`/`writeSync` 阻塞主进程事件循环。
  2. 导出前必须以 `fs.promises.statfs` 预检目标盘与临时盘可用空间；临时目录仅允许存放净化后的 SQLite 数据库与轻量元数据，媒体资产必须从源工作区单遍异步流式直写目标 `.zip.tmp`，并在失败时清理 `.zip.tmp` 且向 `logs/` 落盘脱敏错误原因。
- **原因**：`fflate 0.8.2` 写端仅支持 32 位偏移量，归档一旦超过 4 GiB 必然溢出损坏；同时在 `cache/` 下先同步全量拷贝工作区再打包会造成约 3 倍磁盘写入放大，在数 GiB 媒体库下极易写爆系统盘并触发静默失败。
- **证据**：`packages/core/src/zip64-writer.ts`、`packages/core/src/zip64-reader.ts`、`packages/core/src/workspace-snapshot-direct.ts`、`apps/desktop/src/main/services/workspace-snapshot-service.ts`、`apps/desktop/src/main/services/workspace-snapshot-preflight.ts`、`packages/core/tests/zip64-streaming.test.ts` 及 `apps/desktop/tests/unit/main/workspace-snapshot-large-backup.test.ts`。
- **Seen**：1

---

## 7. 集中备份裁剪、恢复与历史残留迁移必须坚持「实证完好再删、独立白名单再写、实时重验再执行」

- **规则**：
  1. 自动裁剪仅允许将「已实测完好且已完成」的最新副本作为安全点：明文需逐字节校验 `sha256` 与 `contentBytes`，无摘要旧明文与无可用解密器的加密目标一律标 `unverifiable` 保守跳过；Skill 冲突备份仅认根级非空、严格 UTF-8 且可通过 `parseSkillMd` 解析的 `SKILL.md`，绝不让空目录、子目录同名文件或 `.tmp` 半成品顶掉唯一完好旧备份；顶层 `dryRun: true` 必须在展开子策略后强制锁死所有分支只读。
  2. 并发备份写入必须采用唯一随机后缀与同级独占 `.staging-*.tmp` 目录单步 `fs.rename` 原子发布；明文落盘与恢复前安全点必须全程按原始 `Buffer` 读写以无损保护非 UTF-8 配置文件；受控恢复严禁盲信元数据 `sourcePath`，必须要求调用方提供独立可信 `targetPath` 或非空 `allowedTargetPaths` 白名单。
  3. 历史残留清理/迁移必须先预览后显式执行：执行期不得信任预览对象中的分类或路径字段，必须按磁盘实时 `lstat`、静止时间阈值与白名单根目录重新分类并核验 TOCTOU（大小/`mtime`/`sha256`），强制硬拒绝受保护归属标记与活跃临时文件；历史备份迁入集中仓库后须经完整性复验再 `unlink` 源文件。
- **原因**：仅凭文件形态/时间戳选安全点会在最新副本损坏、截断或半成品时删光最后一份可恢复副本；共享 `mkdir({ recursive: true })` 会导致并发覆盖；UTF-8 解码会 silently 改写 UTF-16LE BOM 文件字节；盲信元数据或预览入参则会引入跨目录误覆盖与误删在用标记风险。
- **证据**：`packages/core/src/agent-management/agent-config-backup-store.ts`、`packages/core/src/agent-management/agent-config-backup-retention.ts`、`packages/core/src/agent-management/agent-legacy-artifact-migration.ts`、`packages/core/src/skills/skill-conflict-backup-retention.ts`、`apps/desktop/src/main/services/managed-backup-retention.ts` 及对应 Core/Desktop 单元测试（`ISSUE-203` Slice 1 / Slice 2）。
- **Seen**：2

---

## 8. 面向用户的外部链接与远端服务未上线前严禁裸露进正式版，验收必须做无覆盖默认环境真网活检

- **规则**：
  1. 外部仓库或远端服务未真实上线前，严禁将硬编码外链或无后端支撑的在线表单裸露在正式版默认界面中；未就绪或离线态必须隐藏或优雅降级为本地立即可用的路径（如一键复制脱敏内容、本地导出分享包）。
  2. 单元测试不可替代真网验收，严禁在测试中把生产 URL 替换为假域名或主仓地址后直接放行；发版前必须在**空缓存、无任何环境变量或地址覆盖**的默认安装状态下，实测远端默认源返回非空精选与有效封面，并逐一实点公开外链核对 `HTTP 200` 及目标锚点/表单。
  3. 核心面向用户链路在验收结论中标注「线上未测」一律视为发版阻断项；普通用户分享与反馈入口必须默认一步直出，高级工程配置与详细载荷预览默认折叠。
- **原因**：社区市场静态仓与 Cloudflare 边缘服务未上线前即在代码与界面中暴露硬编码链接，而单测又用主仓/假域名替代生产 URL 跑绿，导致真机默认安装态下 Prompt 商店呈空态、投稿指南跳转 404 且分享表单形同死表单。
- **证据**：`packages/shared/types/community-share.ts:72`、`packages/core/src/community-share/package-share.ts:104-105`、`packages/core/src/market/prompt-store-service.ts:727`、`apps/desktop/tests/unit/components/community-package-share-wizard.test.tsx:38-40`、`apps/desktop/tests/unit/main/community-share-ipc.test.ts:33`（`MARKET-UX-070`）。
- **Seen**：1

---

## 9. 规则保存防外部静默覆盖必须采用「内部隔离区原子捕获 + 排他替换 + 迟到写入对账 + 全路径删除识别与回滚」

- **规则**：
  1. 单纯在 `renameSync` 前再读一次盘仍存在外部进程介入间隙，且 POSIX 下 `renameSync` 不会让其他进程已打开的旧文件描述符失效；若发布后直接 `unlink` 隔离原件、恢复原件 A 时直接删除被换下的新文件 B（或在 B 写入同时目标被进程 C 占用时直接删除 B）、或用固定条数上限在宽限期内提前清理原件，旧 fd 的迟到写入都会落入孤儿 inode 被静默销毁。规则保存必须按规范化目标路径串行执行（`AsyncLocalStorage` 同异步栈可重入），先将原件单步原子移入与 `rule-files` 平级的内部数据目录 `<dataDir>/.rule-prior-quarantine/`（同卷保 inode、零项目目录污染、也不混入 SQLite 独占的 `rule-files/`）并紧邻排他放置（`fs.linkSync`/`O_EXCL`），在 `publish` 前与 `finalizeAfterPublish` 均核对原件字节摘要；宽限期（10 分钟）内绝不按条数提前删除未变化原件，恢复/回滚换下目标文件时同样严格遵守错误码回退边界并在归位遇 `EEXIST` 时连同元数据转存 `recovered/` 永久保留（隔离目录非约定异常则原地保留目标并明确报回滚未完成）；同时须如实记录纯 `node:fs` 无单步 `RENAME_SWAP`/`RENAME_EXCHANGE` 时的极端删除改名重叠边界。
  2. 原件原本存在时，准备阶段与临界区任何安全校验或 `accessSync` 遇到 `ENOENT` 均必须转为 `v1:missing` 删除冲突并在写库前退出，严禁吞成 `sync-error` 后仍落库递增版本；落盘后若托管库/SQLite 发布失败，须在核对目标未被第三方改写的前提下无损回退原件与原 inode；发布后须以最终只读快照对齐入库与返回的 `syncStatus`/`targetContent`/`targetFingerprint`，且 `target-missing` 必须弹警告而非“保存成功”。
  3. 桌面端草稿保存弹窗与同步弹窗两入口命中 `v1:missing` 均须统一登记待确认删除状态；「查看冲突」严格只读刷新且不因草稿暂与托管正文一致而误清该状态；默认「差异」视图与「并排」视图均需直接明确展示目标缺失而非伪造新增空白行；取消外部删除冲突后再次普通保存必须重弹确认，仅在外部恢复或用户显式确认重建/部署后清除（保留首次正常创建能力）。
- **原因**：读盘与覆盖 `rename` 间隙可被按路径替换覆盖；POSIX 改名后立即删除原件会销毁已打开 fd 的迟到写入；`accessSync` 的 `ENOENT` 被泛捕获成 `sync-error` 会导致删除原件后仍写入新版本；`generateTextDiff(draft, "")` 会在默认 diff 视图渲染虚假 `+` 空白行并掩盖目标缺失提示。
- **证据**：`packages/core/src/rules-prior-quarantine.ts`、`packages/core/src/rules-target-commit.ts`、`packages/core/src/rules-workspace.ts`、`apps/desktop/src/main/ipc/rules.ipc.ts`、`apps/desktop/src/renderer/stores/rules.store.ts`、`apps/desktop/src/renderer/components/rules/RuleConflictModal.tsx`、`apps/desktop/src/renderer/components/rules/RulesManager.tsx` 及对应 Core/Desktop 单测。
- **Seen**：3（已晋升为内部原件隔离区与全载体并发/迟到写入/删除竞态自动化护栏测试）

---

## 10. 禁止对本地资产导入、托管与分发设置脱离真实规模的过低文件数/体积硬上限

- **规则**：
  1. 本地 Skill、Plugin 与 Agent 资产的导入、扫描、复制托管、目录指纹、文件树读取、编辑保存与分发，本质是管理用户本机文件，**严禁设置 500 文件 / 1,000 项 / 5 MiB / 20 MiB 之类低天花板硬拦截正常大型素材包**（如含数千模板与大型二进制素材的演示文稿/设计类 Skill）。
  2. 只守真正安全底线：符号链接/硬链接逃逸、目录穿越（`..` / 绝对路径 / 控制字符）、非常规目录项（FIFO/socket）拦截，以及远端不可信 ZIP 解压炸弹（Zip-Slip、失控深度、异常膨胀）的独立边界；防内存 OOM 一律通过**按路径流式复制、分块原生 SHA-256 指纹、按需读取单文件**解决，而不是把整包二进制塞入内存或粗暴拒绝导入。
  3. 仅在非核心展示与远端上传环节实施温和边界保护：IPC diff 预览与静态文本安全扫描遇到超大文件、二进制或超出扫描配额时按需跳过正文或截断预览，绝不阻断本地添加、托管与分发；社区在线直传保留服务端存储包体约束并清晰说明。
- **原因**：将面向不可信网络压缩包的 500 文件 / 5–20 MiB 硬上限直接套用到本地目录导入、文件树遍历、托管编辑（全量 base64 读回）与静态安全扫描上，导致包含大量模板与素材文件的真实大型 Skill/Plugin 无法添加或在编辑、扫描时崩溃/静默截断。
- **证据**：`packages/shared/constants/skill-package.ts`、`packages/core/src/skills/file-snapshot.ts`、`packages/core/src/skills/package-mutation.ts`、`packages/core/src/canonical-plugin-library.ts`、`packages/core/src/agent-asset-file-snapshot.ts`、`apps/desktop/src/main/services/skill-safety-scan.ts`、`packages/core/tests/large-local-asset-limits.test.ts` 与 `apps/desktop/tests/unit/main/skill-installer-repository-files.test.ts`。
- **Seen**：1
