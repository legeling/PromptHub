# 存储、迁移与多端同步（Storage, Migration & Sync）

本子系统负责本地 SQLite 并发与迁移、原子文件发布、历史快照与升级安全点恢复，以及 WebDAV / S3 / 自托管 Web 的便携备份与因果持续同步。架构依据见 [ADR-20260811-001](../adr/ADR-20260811-001-storage-authority-and-evolution.md)。

---

## 1. 职责与边界

- **本地双存储分工**：客户端结构化业务数据（Prompt、Folder、Version、Rule/Skill/MCP 元数据）以 SQLite（`data/prompthub.db`）为单一权威；实际文件资产（图片/视频、Skill 包、生图清单与原图、外部规则目标）落盘在受管 `data/` 目录下并通过原子发布保护。
- **统一全量快照边界**：本地 ZIP 导出、WebDAV、S3 与自托管桌面备份共享同一套工作区快照契约（涵盖数据库、版本历史、媒体、Skill/MCP/Plugin 与桌面生图资产）；设备凭据、本地部署路径与同步目的地确认标记（`generationTransferApprovals`）留在本机，不随远端快照覆盖其他设备。
- **自动同步目的地确认**：WebDAV / S3 持续同步与自托管自动备份在发送包含生图资产的数据前，必须取得当前设备针对该目标的显式确认；更换目的地须重新确认，选择暂缓则暂停自动发送并保全本地与既有远端备份。

---

## 2. 核心源码路径与关键符号

| 层级 | 源码路径 | 关键职责与符号 |
| --- | --- | --- |
| SQLite 初始化与锁 | `packages/db/src/adapter.ts`、`packages/db/src/init.ts`、`packages/db/src/schema.ts`、`packages/db/src/database-client-lock.ts`、`packages/db/src/database-safety-point.ts` | 数据库初始化、FTS5 自动恢复、跨客户端锁与升级安全点 |
| 原子文件发布与盘点 | `packages/core/src/canonical-entry-publication.ts`、`packages/core/src/canonical-storage-authority.ts`、`packages/core/src/storage-inventory.ts`、`packages/core/src/journaled-storage-restore.ts`、`packages/core/src/prompt-resource-schema.ts` | `publishCanonicalEntries`（带 `committed` 终态 journal）、清单摘要与 `validatePromptMediaReferences` |
| 同步作用域与 URL | `packages/shared/types/causal-sync.ts`、`packages/shared/utils/generation-transfer-scope.ts`、`packages/shared/utils/self-hosted-url.ts`、`packages/core/src/renderer-persistence-policy.ts` | `generationTransferApproved`、`generationTransferTarget`、暂停状态 `paused` 与不导出字段白名单 |
| 升级备份与恢复 | `apps/desktop/src/main/services/upgrade-backup.ts`、`apps/desktop/src/main/services/upgrade-backup-restore.ts`、`apps/desktop/src/main/services/managed-backup-retention.ts`、`apps/desktop/src/main/services/portable-snapshot-import.ts`、`apps/desktop/src/main/services/portable-snapshot-restore.ts` | 换库前完整性与媒体引用校验、保险快照回滚、有界保留策略与便携快照导入 |
| 因果同步主进程 | `apps/desktop/src/main/services/causal-sync-service.ts`、`apps/desktop/src/main/webdav.ts`、`apps/desktop/src/main/s3.ts`、`apps/desktop/src/main/ipc/causal-sync.ipc.ts`、`apps/desktop/src/main/ipc/backup.ipc.ts` | 不可变远端对象与条件清单发布、WebDAV/S3 原生传输与备份 IPC |
| 渲染层备份与同步 | `apps/desktop/src/renderer/services/backup-orchestrator.ts`、`apps/desktop/src/renderer/services/sync-backup-core.ts`、`apps/desktop/src/renderer/services/causal-sync.ts`、`apps/desktop/src/renderer/services/webdav-save-sync.ts`、`apps/desktop/src/renderer/services/self-hosted-sync.ts`、`apps/desktop/src/renderer/services/settings-snapshot.ts`、`apps/desktop/src/renderer/services/database-backup.ts` | 备份编排、增量上传、内容哈希去重、跳过（`skipped`）态静默处理与设置快照隔离 |

---

## 3. 状态流转与核心契约

### 3.1 原子文件发布与提交终态

- `publishCanonicalEntries` 将多目标写入暂存目录，记录 journal，依次切换目标后立刻标记 `committed`。
- 若提交后清理 `.prior-*` 临时文件遭遇 I/O 错误，保持已提交的新代一致，绝不回滚部分文件制造新旧混合代。

### 3.2 升级安全点与历史快照恢复

- 替换活动 `data/` 前，`upgrade-backup-restore.ts` 按序校验：备份标识与权威标记合法、非外部根目录、无符号链接逃逸、数据库清单摘要一致、Prompt 引用的全部图片/视频文件在快照内存在。
- 任一校验失败立即中止，活动库与既有备份零改动；替换中途故障则自动回滚至保险快照。
- 导出完整 ZIP 后重绑数据库连接，防止继续编辑 Prompt 触发 `Database already closed`；若导入失败且自动安全快照也未能恢复，前端提示核对数据并提供数据设置入口。

### 3.3 增量备份、目的地确认与并发保护

- `incrementalUploadSyncBackup` 在清单发布失败时不破坏远端既有可读快照；当本地数据未发生变化时，不重复上传冗余数据载荷。
- 未获当前目的地确认（`generationTransferApprovals` 不匹配）时，因果同步返回 `{ status: "paused" }` 并由上层归类为 `skipped: true`，不记为错误失败也不静默外传。
- WebDAV 同步端地址须为无 `?query` / `#fragment` 的 HTTPS 集合基址（该约束仅作用于 `webdav` provider，不误拒自托管 `http://` 内网地址）。

---

## 4. 重要约束与故障语义

- **版本轴独立**：`layoutEpoch`、资源 `schemaVersion`、SQLite schema 版本、便携快照版本与同步协议版本各自独立演进，不可由应用版本号反推。
- **有界保留**：所有受管安全点与恢复快照统一由 `managed-backup-retention.ts` 按数量与体积裁剪，禁止在数据目录旁散落 `.backup-*` 副本。
- **已知演进边界**：本地记录删空后的持久化删除墓碑（tombstone）与多设备并发冲突解决、以及文件发布跨进程 writer lease 属待补强项（由对应 GitHub Issue 跟踪，不在现行文档中虚报已完成）。

---

## 5. 定向验证命令

```bash
pnpm typecheck && pnpm typecheck:tests

# Core 文件发布与因果同步测试
pnpm --dir packages/core exec vitest run \
  tests/canonical-entry-publication.test.ts \
  tests/causal-sync.test.ts

# Desktop 升级恢复、历史夹具与同步/备份测试
pnpm --dir apps/desktop exec vitest run \
  tests/unit/main/upgrade-backup-restore.test.ts \
  tests/unit/main/database-historical-fixtures.test.ts \
  tests/unit/services/generation-transfer-scope.test.ts \
  tests/unit/services/backup-orchestrator.test.ts \
  tests/unit/services/settings-snapshot.test.ts \
  tests/unit/services/webdav.test.ts \
  tests/integration/causal-sync-entrypoint.test.ts
```
