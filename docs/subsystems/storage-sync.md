# 存储、迁移与多端同步（Storage, Migration & Sync）

本子系统负责本地 SQLite 并发与迁移、原子文件发布、历史快照与升级安全点恢复，以及 WebDAV / S3 / 自托管 Web 的便携备份与因果持续同步。架构依据见 [ADR-20260811-001](../adr/ADR-20260811-001-storage-authority-and-evolution.md)。

---

## 1. 职责与边界

- **本地双存储分工**：客户端结构化业务数据（Prompt、Folder、Version、Rule/Skill/MCP 元数据）以 SQLite（`data/prompthub.db`）为单一权威；实际文件资产（图片/视频、Skill 包、生图清单与原图、外部规则目标）落盘在受管 `data/` 目录下并通过原子发布保护。
- **统一全量快照边界**：本地 ZIP 导出、WebDAV、S3 与自托管桌面备份共享同一套工作区快照契约（涵盖数据库、含 `folders.hide_in_all` / `Folder.hideInAll` 布尔字段的目录元数据——混版本同步中旧端省略该字段时保留同 ID 既有布尔值，仅显式 `false` 清除，全新缺省目录回落 `false`——版本历史、媒体、Skill/MCP/Plugin 与桌面生图资产）；设备凭据（含 `githubToken`、`gitlabToken` 等设备保险库字段，且 `gitlabToken` 归入 `gitlab_token` 跨机迁移凭据类别）、本机 GitLab 实例配置（`gitlabHost`/`gitlabUsername`）、本地部署路径与同步目的地确认标记（`generationTransferApprovals`）留在本机，不落入渲染进程 `localStorage`，亦不随远端快照覆盖其他设备。
- **自动同步目的地确认**：WebDAV / S3 持续同步与自托管自动备份在发送包含生图资产的数据前，必须取得当前设备针对该目标的显式确认；更换目的地须重新确认，选择暂缓则暂停自动发送并保全本地与既有远端备份。

---

## 2. 核心源码路径与关键符号

| 层级 | 源码路径 | 关键职责与符号 |
| --- | --- | --- |
| SQLite 初始化与锁 | `packages/db/src/adapter.ts`、`packages/db/src/init.ts`、`packages/db/src/schema.ts`、`packages/db/src/database-client-lock.ts`、`packages/db/src/database-safety-point.ts` | 数据库初始化、FTS5 自动恢复、跨客户端锁与升级安全点 |
| 原子文件发布与盘点 | `packages/core/src/canonical-entry-publication.ts`、`packages/core/src/canonical-entry-publication-lock.ts`、`packages/core/src/canonical-storage-authority.ts`、`packages/core/src/storage-inventory.ts`、`packages/core/src/journaled-storage-restore.ts`、`packages/core/src/prompt-resource-schema.ts` | `publishCanonicalEntries`（带 `committed` 终态 journal 与跨进程独占发布锁 `acquireCanonicalPublicationLock`）、清单摘要与 `validatePromptMediaReferences` |
| 同步作用域与 URL | `packages/shared/types/causal-sync.ts`、`packages/shared/utils/generation-transfer-scope.ts`、`packages/shared/utils/self-hosted-url.ts`、`packages/core/src/renderer-persistence-policy.ts` | `generationTransferApproved`、`generationTransferTarget`、暂停状态 `paused` 与不导出字段白名单 |
| 升级备份与恢复 | `apps/desktop/src/main/services/upgrade-backup.ts`、`apps/desktop/src/main/services/upgrade-backup-restore.ts`、`apps/desktop/src/main/services/managed-backup-retention.ts`、`apps/desktop/src/main/services/portable-snapshot-archive.ts`、`apps/desktop/src/main/services/portable-snapshot-import.ts`、`apps/desktop/src/main/services/portable-snapshot-restore.ts` | 换库前完整性与媒体引用校验、保险快照回滚、有界保留策略（覆盖升级/恢复/数据库、集中 Agent 配置备份与 Skill 冲突备份）与 ZIP64 便携快照导入导出 |
| 集中 Agent 配置备份仓库 | `packages/shared/types/agent-config-backup.ts`、`packages/shared/constants/ipc-channels.ts`、`packages/core/src/agent-management/agent-config-backup-store.ts`、`packages/core/src/agent-management/agent-config-backup-fs.ts`、`packages/core/src/agent-management/agent-config-backup-retention.ts`、`packages/core/src/agent-management/agent-encrypted-config-backup.ts`、`packages/core/src/agent-management/agent-legacy-artifact-classification.ts`、`packages/core/src/agent-management/agent-legacy-artifact-scan.ts`、`packages/core/src/agent-management/agent-legacy-artifact-migration.ts`、`packages/core/src/skills/skill-conflict-backup-retention.ts`、`apps/desktop/src/main/services/agent-encrypted-config-backup.ts`、`apps/desktop/src/main/services/agent-legacy-artifact-service.ts`、`apps/desktop/src/main/services/agent-config-backup-service.ts`、`apps/desktop/src/main/ipc/agent-config-backup.ipc.ts`、`apps/desktop/src/preload/api/agent.ts`、`apps/desktop/src/main/services/agent-model-config.ts` | 统一加密（`*.enc`）与明文原始字节（`Buffer`）Agent 配置集中备份元数据（`backup-meta.json`）、独占暂存原子发布、同目标 `sha256` 去重、存量无元数据旧目录兼容、只读查询/安全删除/恢复前自动安全点、仅认已验证完好安全点的有界裁剪、历史 `*.prompthub-*` 四态只读扫描与先预览后显式迁移/清理引擎，以及桌面主进程受控 IPC 与 Preload 安全接线 |
| 大媒体库全量备份 | `packages/core/src/zip64-constants.ts`、`packages/core/src/zip64-writer.ts`、`packages/core/src/zip64-reader.ts`、`packages/core/src/workspace-snapshot.ts`、`packages/core/src/workspace-snapshot-direct.ts`、`apps/desktop/src/main/services/workspace-snapshot-service.ts`、`apps/desktop/src/main/services/workspace-snapshot-preflight.ts`、`apps/desktop/src/main/services/workspace-snapshot-log.ts`、`apps/desktop/src/main/services/workspace-snapshot-ipc.ts` | PKWARE APPNOTE ZIP64 异步流式读写（支持 >4 GiB 归档与旧版经典 ZIP 兼容）、零媒体临时拷贝直写、`statfs` 空间预检、`includeMedia` 轻量模式、进度推送与脱敏审计日志 |
| 跨机目录直搬自愈 | `packages/shared/types/cross-device-migration.ts`、`packages/core/src/cross-device-migration.ts`、`packages/core/src/cross-device-migration-secrets.ts`、`apps/desktop/src/main/services/cross-device-migration-service.ts`、`apps/desktop/src/main/services/cross-device-migration-ipc.ts`、`apps/desktop/src/preload/api/cross-device-migration.ts` | 只读诊断跨机启动与凭据门槛（`rootIdentity` 路径漂移、不可解 `vault.enc`/`agent-secrets.json`/MCP SQLite 凭据与悬空引用），区分钥匙串暂不可用与未知新版 vault，受控全原子可回滚自愈 |
| 因果同步主进程 | `apps/desktop/src/main/services/causal-sync-service.ts`、`apps/desktop/src/main/webdav.ts`、`apps/desktop/src/main/s3.ts`、`apps/desktop/src/main/ipc/causal-sync.ipc.ts`、`apps/desktop/src/main/ipc/backup.ipc.ts` | 不可变远端对象与条件清单发布、WebDAV/S3 原生传输与备份 IPC |
| 渲染层备份与同步 | `apps/desktop/src/renderer/services/backup-orchestrator.ts`、`apps/desktop/src/renderer/services/sync-backup-core.ts`、`apps/desktop/src/renderer/services/causal-sync.ts`、`apps/desktop/src/renderer/services/webdav-save-sync.ts`、`apps/desktop/src/renderer/services/self-hosted-sync.ts`、`apps/desktop/src/renderer/services/settings-snapshot.ts`、`apps/desktop/src/renderer/services/database-backup.ts` | 备份编排、增量上传、内容哈希去重、跳过（`skipped`）态静默处理与设置快照隔离 |

---

## 3. 状态流转与核心契约

### 3.1 原子文件发布、跨进程独占锁与提交终态

- `publishCanonicalEntries`（覆盖前置恢复 → 暂存 → 切换 → 提交 → `afterCommit` → `cleanupCommitted` 全生命周期）与 `recoverCanonicalEntryPublication` 统一经 `canonical-entry-publication-lock.ts` 在 `data/operations/journals/<operationKey>-publication.lock` 获取跨进程独占租约锁（写入唯一 `leaseId` 临时文件 + `fsync` + `fs.linkSync` 原子挂载；硬链接成功即确定租约归属，取锁后的临时文件清理与释放阶段的解链均按 `leaseId` 校验且纳入同进程重试清理机制，解锁 I/O 异常不掩盖已提交结果或 `CanonicalPostCommitError` / `CanonicalCommitOutcomeUnknownError`，恢复写权限后同进程可无死锁重试释放主锁、子回收闸门及孤立临时文件），同时保留同进程重入语义（发布期内同进程恢复返回 `"none"`、嵌套发布抛 `"Canonical entry publication is already active"`）。
- 遇到活体持锁（同主机 `process.kill(pid, 0)` 存活或 `EPERM`）、跨主机锁、符号链接/非普通文件、超限、畸形或缺少完整 v1 归属/租约字段的锁与回收闸门记录一律 fail-closed 报错并原样保留现场，绝不触碰对方 journal/stage/prior/target；仅在同主机明确证实原 `pid` 已退出（`ESRCH`）时，经递归专属原子回收闸门（每级陈旧闸门通过下一级 `reclaim-<staleLeaseId>.lock` 互斥接管并复核 `leaseId` 与 `(dev, ino)`，超限深度 fail-closed）安全回收陈旧锁并重试抢锁，确保多层连续崩溃下双进程并发接手依然严格互斥，并在持锁后仅清理归属明确且原进程已退出的孤立 `.tmp` 锁临时文件。
- `publishCanonicalEntries` 将多目标写入暂存目录，记录 journal，依次切换目标后立刻标记 `committed`。
- 若提交后清理 `.prior-*` 临时文件遭遇 I/O 错误，保持已提交的新代一致，绝不回滚部分文件制造新旧混合代。

### 3.2 升级安全点与历史快照恢复

- 替换活动 `data/` 前，`upgrade-backup-restore.ts` 按序校验：备份标识与权威标记合法、非外部根目录、无符号链接逃逸、数据库清单摘要一致、Prompt 引用的全部图片/视频文件在快照内存在。
- 任一校验失败立即中止，活动库与既有备份零改动；替换中途故障则自动回滚至保险快照。
- 导出完整 ZIP 后重绑数据库连接，防止继续编辑 Prompt 触发 `Database already closed`；若导入失败且自动安全快照也未能恢复，前端提示核对数据并提供数据设置入口。
- **ZIP64 大媒体库直写与轻量保底契约**：工作区全量备份采用标准 ZIP64 异步流式读写（支持 >4 GiB 归档体积、>4 GiB 单文件偏移与 >65,535 条目，同时 100% 兼容 `v0.6.4` 及更早经典 ZIP 与正好 65,535 项经典归档）；已压缩媒体格式走 Store（0 级）单遍直读源盘写入目标 `.zip.tmp`（临时目录仅暂存净化后的 SQLite、快照头与外链 Skill 副本，零媒体临时拷贝），文本/DB 走 Deflate。规划期在 DB 维护锁内冻结每个直读源文件的 `size`/`mtimeMs`/`ctimeMs`/`ino`，`Zip64FileWriter.addFile` 在打开句柄后与读取结束前双重核对 `fstat`/`lstat`，检测到并发修改/替换/删除立即抛出 `SNAPSHOT_CONCURRENT_MODIFICATION` 并清理 `.zip.tmp`；导出与恢复严格共享 `PORTABLE_SNAPSHOT_MAX_ENTRIES`（含 `portable-manifest.json`）与 `PORTABLE_SNAPSHOT_MAX_MANIFEST_BYTES`（16 MiB）契约上限；Core 解包 API（`extractZip64Sync`/`extractZip64Archive`）对目标目录执行独占创建（已存在即抛 `EEXIST` 且绝不误删既有内容），读端解析中央目录前先按 `maxEntries` 提前止损、校验精确消费 `cdSize`、目录项计入边界护栏并交叉核对 LFH/CD 关键元数据。
- **空间预检、轻量模式与可观测性**：导出前先统计待导出体量（含外链 Skill 副本估算）并以 `fs.promises.statfs` 预检目标盘与缓存盘可用空间，恢复前同步预检活动工作区盘与缓存解压盘（同盘合并、异盘分算），不足时立即 fail-closed 返回 `INSUFFICIENT_DISK_SPACE` / `Insufficient space` 与差值建议；支持 `includeMedia: false`（跳过 `data/assets/{images,videos,objects}` 与 `data/generations/assets`）导出与恢复且不误报缺图；导出阶段与字节进度通过 `data:workspaceSnapshot:progress` 推送至渲染进程，同时向 `<userData>/logs/workspace-snapshot.jsonl` 写入脱敏日志（`backup.failed` 仅持久化白名单安全字段与脱敏帧，所有结构化对象按敏感键名递归遮盖，严禁原始堆栈或凭据落盘）。
- **磁盘缺失本地媒体的跨沙箱恢复与安全阻断契约**：在 `materializePromptCanonicalGraph`、`prepareCanonicalPortableCandidate`（`restoreFromBackup`）与 `projectCanonicalStorageShadow` 建立 canonical 快照时，经 `resolveManagedPromptMediaSource` 校验逻辑相对路径合法且沿途目录均在受管根内、无软链逃逸后，仅当目标本地图片或视频确认在磁盘上不存在（`ENOENT`）时跳过该条内容寻址对象写入，保留 Prompt 原有 `images`/`videos` 引用（便于界面继续展示缺失删除线降级），在 `prompt.json` 中记录互斥互补的 `missingMediaReferences`（正常无缺失时省略以保持逐字节兼容）并输出不含宿主机绝对路径的结构化跳过告警；符号链接（含悬空软链）、目录、越界路径穿越、读权限拒绝（`EACCES`）、真实读取 I/O 故障及 canonical 对象校验和/清单计数篡改一律保持严格 fail-closed 抛错阻断。
- **跨机目录直搬诊断与受控自愈契约**：用户手动复制数据目录至新设备/新路径时，默认保持 fail-closed 绝不静默删改文件。`diagnoseCrossDeviceMigration` 以严格只读方式（零磁盘/日志写入，兼容 epoch 1 `data/prompthub.db` 与 epoch 0 根目录 `prompthub.db`）识别 `data/.layout-state.json` / `data/.authority-state.json` 的 `rootIdentity` 不匹配、不可被当前设备解密的 v1/v2 `secrets/vault.enc`、`agent-secrets.json`、MCP SQLite 加密凭据及 `settings`/`mcp_version_secrets`/`agent_provider_profiles` 悬空引用，仅输出脱敏故障码、失效引用计数、相对路径摘要与需重填凭据类别；并严格将系统钥匙串暂不可用（`ENCRYPTION_UNAVAILABLE`）、凭据文件读权限/I/O 异常（`SECRET_FILE_UNREADABLE`）、受影响 MCP 已登记历史文件缺失或损坏（`MCP_HISTORY_INCOMPLETE`，严禁用当前版本覆盖旧版本摘要）、未知更高版本凭据库（`UNSUPPORTED_VAULT_VERSION`）、活跃客户端持锁（`DATABASE_IN_USE`）、SQLite `integrity_check`/`foreign_key_check`/缺列损坏（`DATABASE_CORRUPT`）、未来 schema 版本（`DATABASE_NEWER_SCHEMA`）及符号链接逃逸（`UNSAFE_STORAGE_PATH`）拦为不可自愈 blocker。主进程启动失败进入恢复分流前先调用 `closeAndClearDatabase()` 释放本进程刚登记的自身客户端租约（严格保留其他外部进程租约的 `DATABASE_IN_USE` 拦截）；只要诊断结果可修复（`canRepair === true`）或命中已知存储/跨机阻断（`summaryCode !== "HEALTHY"` 且存在 `blockers`），即保持零文件修改打开 `startupRecovery=cross-device-migration` 恢复引导窗口（`canRepair === false` 时严格维持只读禁修护栏），仅在诊断异常、存储健康却因非存储原因崩溃或窗口无法打开时回落 `fatal`。用户显式经 `crossDeviceMigration:repair`（仅授权主窗口 `mainFrame`，所有跨机 IPC 含 `diagnose`/`repair`/`restart` 失败均返回固定安全摘要）触发 `repairCrossDeviceMigration` 后，在单个未提交 SQLite 事务内完成 `settings`、MCP 凭据（同步重写受影响的 `data/mcp/<serverId>/versions/*.json` 磁盘历史版本文件并更新 `mcp_versions.semantic_digest`/`content_sha256`，重绑定 `mcp_storage_state`）与 `agent_provider_profiles` 引用清理及完整性复核，并于 `COMMIT` 前完成旧 `vault.enc` / `agent-secrets.json` 原子 `.bak` 备份重建与两份标记文件重绑定；任一步失败即 `ROLLBACK` SQLite 并按逆序逐字节还原全部磁盘文件（含 MCP 历史版本文件）；仅状态变更动作在通过 `lstat` 软链校验后向 `<userData>/logs/startup.log` 写入脱敏记录。同时 `AgentProviderProfileService` 在替换/清除/删除凭据时对不可解密旧密文做尽力读取降级，避免死锁。

### 3.3 增量备份、目的地确认与并发保护

- `incrementalUploadSyncBackup` 在清单发布失败时不破坏远端既有可读快照；当本地数据未发生变化时，不重复上传冗余数据载荷。
- 未获当前目的地确认（`generationTransferApprovals` 不匹配）时，因果同步返回 `{ status: "paused" }` 并由上层归类为 `skipped: true`，不记为错误失败也不静默外传。
- WebDAV 同步端地址须为无 `?query` / `#fragment` 的 HTTPS 集合基址（该约束仅作用于 `webdav` provider，不误拒自托管 `http://` 内网地址）。

### 3.4 集中 Agent 配置备份仓库与受控保留契约（`ISSUE-203` Slice 1）

- **统一清单、独占原子发布与无损字节去重**：加密备份（`createEncryptedConfigBackup`）与明文模型配置备份（`createBackup` / `createPlainConfigBackupFromFile`）统一经 `createManagedAgentConfigBackup` 落盘于 `<userData>/agent-config-backups/<agentId>/<timestamp>-<random>/`。写入前先在同级独占 `.staging-*.tmp` 目录完成载体（`0o600`）与不含凭据正文的 `backup-meta.json` 落盘，再单步 `fs.rename` 原子发布（碰撞自动重试），避免并发撞目录与半成品暴露；明文读写与哈希校验全程按原始 `Buffer` 处理以无损保留 UTF-16LE/BOM 等非 UTF-8 文件，加密通道对原始 `Buffer` 启用严格 UTF-8 校验失败即中止；写入前对同一 `(agentId, sourcePath)` 最近一条同模式已完成备份执行 `sha256` 比对并实读核验磁盘载体完整可读（损坏或含 `.tmp` 目录绝不复用），命中即复用并返回 `deduplicated: true`，平滑兼容存量无元数据旧目录（`legacy: true`）。
- **只读查询、安全删除与受控恢复**：`parsePersistedMetadata` 严格校验 `sourcePath` 为无 `..` 遍历段的规范绝对路径且 `fileName` 与 `path.basename(sourcePath)`（加密模式附 `.enc`）完全一致，不符直接标 `corrupt` 拒绝列出与恢复；`listManagedAgentConfigBackups` 对损坏元数据、超界旧时间戳目录、越界路径与软链单条跳过并计入 `skippedCorruptCount` 而不阻断查询与新建，对顶层或嵌套 `.tmp` 活动目录统一跳过；`deleteManagedAgentConfigBackup` 删除前复用完整目录安全检查，发现顶层/嵌套 `.tmp`、软链载体或异常子项时拒绝删除并报错；`restoreManagedAgentConfigBackup` 强制要求调用方提供独立可信 `targetPath` 或非空 `allowedTargetPaths` 白名单（两者皆缺直接拒绝自动写回），核验规范路径、文件名/元数据一致性与软链逃逸，再以原始 `Buffer` 为目标当前文件自动创建最新安全点（失败即中止覆盖，存量旧目录缺省 `sourcePath` 时强制要求显式传入 `targetPath`）。
- **已验证安全点优先的三道边界保留裁剪**：`managed-backup-retention.ts` 正式纳入 `<userData>/agent-config-backups`（默认每目标 10 份 / 30 天 / 总量 64 MiB）与 `<userData>/backups/skill-conflicts`（默认每目标 5 份 / 30 天 / 总量 128 MiB），顶层 `dryRun: true` 强制锁死所有子策略只读。裁剪保护只认已验证完好且已完成的最新安全点：Agent 明文实测 `sha256` 与 `contentBytes`（损坏计入 `skippedCorruptCount` 且不顶替安全点，无元数据摘要的旧版明文返回 `unverifiable` 保守跳过自动裁剪），Agent 加密在传入可用 `encryption` 时实测解密校验，无可用解密器时对该目标保守跳过自动裁剪；Skill 冲突备份仅将非空、无活动 `.tmp` 且根级 `SKILL.md` 为非空有效 UTF-8 可解析文件的目录视为最新安全点，子目录同名文件、空/乱码根入口、断链记录与活动 `.tmp` 目录均单独保守保留且绝不顶掉唯一完好副本。单家族异常隔离不阻断其他家族。
- **历史 `*.prompthub-*` 残留只读扫描与先预览后执行迁移引擎（`ISSUE-203` Slice 2）**：`previewLegacyPromptHubArtifacts` 与桌面包装 `previewDesktopLegacyPromptHubArtifacts` 仅在受控内置 Agent 平台目录（严禁将自定义 Agent 混标为内置、外部 MCP 如 `~/.claude.json` 仅非递归同级前缀扫描、严禁将用户 `HOME` 或其祖先作为项目目录递归）与显式传入的规范项目目录内做有界只读扫描（默认深度 6 / 条目 10,000，深度或条数触顶均置 `truncated: true`，跳过 `node_modules`、`.git` 与全部软链），精准分为 `protected-marker`、`migrate-to-central`、`cleanup-stale-temp` 与 `active-in-progress`。超过 2 MiB 且未计算摘要的过期临时文件统一标为 `actionable: false`（`reason: "exceeds_size_limit"`，仅展示供用户知晓、不可自动勾选）并在 Core/主进程执行层同步硬拒绝删除（同时禁止任何缺少合法 `sha256` 的临时文件绕过删除）。桌面主进程缓存不可变预览快照并返回 `previewId`（带 TTL 与容量上限），支持直接凭 `previewId` 与勾选 ID 执行；Core `executeLegacyPromptHubArtifactPlan` 强制要求独立非空可信白名单、`entryId` 与路径绑定、排除目录段（`.git`/`node_modules`）拦截、忽略预览内被压低的 `staleTempAgeMs`（仅取可信执行选项或默认 15 分钟下限）并硬拒绝所有 `actionable !== true` 条目；`migrate-to-central` 强制核验非空 `sha256`、迁入时跳过集中仓库无摘要旧明文去重以产出带完整 `sha256` 元数据的新副本，并在 `unlink` 删除原件前再次复核原文件 `dev:ino` 非软链与实时字节 `sha256`（`cleanup-stale-temp` 同步复核文件身份、摘要与静止时间），任一窗口期改写或失败均原样保留源文件。
- **桌面主进程 IPC 与 Preload 安全契约（`ISSUE-203` Slice 3A）**：经 `agent-config-backup.ipc.ts`、`agent-config-backup-service.ts` 与 `preload/api/agent.ts` 暴露 5 条受控通道（`agent:configBackups:list`、`agent:configBackups:restore`、`agent:configBackups:delete`、`agent:legacyArtifacts:preview`、`agent:legacyArtifacts:execute`），并纳入 `REBINDABLE_DB_CHANNELS`。① 列表逐条复用 `verifyManagedAgentConfigBackupIntegrity` 实读校验载体（接入 `safeStorage` 判定密文可读性），仅返回脱敏元数据、统计总字节、损坏跳过计数、`restorable` 与 `isLatestForTarget`，严禁暴露密文、凭据正文或内部存储路径；损坏（`corrupt`）副本跳过并计入 `skippedCorruptCount`，无法验证（`unverifiable`，如加密器暂不可用的密文或无摘要旧明文）副本 `restorable: false` 且不顶替同目标下已验证完好副本，`isLatestForTarget: true` 严格落于同目标最新一份已验证完好（`valid`）副本；② 受控恢复仅接收 `{ backupId }`（拒绝渲染层传入任何路径或白名单），主进程按该 `agentId` 的内置平台定义独立推导非空 `allowedTargetPaths` 白名单（覆盖配置、模型配置、MCP、全局规则与扩展 Hooks）并接入 `safeStorage` 加密服务，返回脱敏恢复回执（含 `safetyBackupCreated` 与 `safetyBackupId`，不含内部路径）；③ 删除严格校验 `backupId` 格式，并在删除前实时重算该目标下各副本完整性（防列表打开后新副本损坏窗口），未显式确认 `allowDeleteLatest: true` 时拒绝删除每个目标最后一份已验证完好（或无法验证）安全点并返回 `AGENT_CONFIG_BACKUP_LATEST_PROTECTED`；④ 残留扫描预览仅允许传入经规范路径与 `HOME`/祖先/软链复验的可选 `projectDirs`，剥离内部 inode/摘要字段返回 `previewId`；⑤ 残留执行严格仅接受 `{ previewId, selectedItemIds, dryRun }`（拒绝任何额外字段覆盖路径/阈值/摘要），全部异常在 IPC 边界收敛为规范错误码而不泄露内部堆栈或凭据。

---

## 4. 重要约束与故障语义

- **版本轴独立**：`layoutEpoch`、资源 `schemaVersion`、SQLite schema 版本、便携快照版本与同步协议版本各自独立演进，不可由应用版本号反推。
- **有界保留**：所有受管安全点与恢复快照统一由 `managed-backup-retention.ts` 按数量与体积裁剪，禁止在数据目录旁散落 `.backup-*` 副本。
- **已知演进边界**：本地记录删空后的持久化删除墓碑（tombstone）与多设备并发冲突解决属待补强项（由对应 GitHub Issue 跟踪，不在现行文档中虚报已完成）。

---

## 5. 定向验证命令

```bash
pnpm typecheck && pnpm typecheck:tests

# Core 文件发布、ZIP64 流式归档、集中 Agent 配置备份、跨机直搬自愈与因果同步测试
pnpm --dir packages/core exec vitest run \
  tests/agent-config-backup-store.test.ts \
  tests/agent-legacy-artifact-migration.test.ts \
  tests/canonical-entry-publication.test.ts \
  tests/canonical-entry-publication-multiprocess.test.ts \
  tests/causal-sync.test.ts \
  tests/cross-device-migration.test.ts \
  tests/zip64-streaming.test.ts \
  tests/workspace-snapshot.test.ts

# Desktop 升级恢复、跨机直搬自愈、大媒体库 ZIP64 备份、集中配置备份 IPC、历史夹具与同步/备份测试
pnpm --dir apps/desktop exec vitest run \
  tests/unit/main/agent-config-backup-ipc.test.ts \
  tests/unit/main/agent-legacy-artifact-service.test.ts \
  tests/unit/preload/agent-config-backup-api.test.ts \
  tests/unit/main/upgrade-backup-restore.test.ts \
  tests/unit/main/cross-device-migration.test.ts \
  tests/unit/main/workspace-snapshot-large-backup.test.ts \
  tests/unit/main/workspace-snapshot-ipc.test.ts \
  tests/unit/main/portable-snapshot-archive.test.ts \
  tests/unit/main/portable-snapshot-import.test.ts \
  tests/unit/main/database-historical-fixtures.test.ts \
  tests/unit/services/generation-transfer-scope.test.ts \
  tests/unit/services/backup-orchestrator.test.ts \
  tests/unit/services/settings-snapshot.test.ts \
  tests/unit/services/webdav.test.ts \
  tests/integration/causal-sync-entrypoint.test.ts
```
