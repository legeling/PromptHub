# 媒体资产与生图工作台（Media & Image Generation Workbench）

本子系统负责本地图片/视频媒体的安全落盘与读取协议，以及桌面端多模型批量生图工作台的调度编排、资产持久化、凭据脱敏、分页渲染与传输范围控制。

---

## 1. 职责与边界

- **本地媒体协议安全**：Desktop 主进程通过自定义协议 `local-image://` 与 `local-video://` 提供受控本地媒体访问，严格限制扩展名与媒体目录边界。
- **生图工作台桌面专属**：批量生图工作台目前仅限 Desktop 端；批次清单与原图以 `data/generations/` 下的文件系统为资产真相，SQLite `generation_*` 表为可重建元数据索引。
- **生图资产备份与同步边界**：桌面全量备份（本地 ZIP、WebDAV、S3、自托管桌面快照）包含生图批次、提示词文本与托管原图；所有自动远端传输受目的地维度的用户显式确认门禁控制（详见 [storage-sync.md](storage-sync.md)）。

---

## 2. 核心源码路径与关键符号

| 层级 | 源码路径 | 关键职责与符号 |
| --- | --- | --- |
| 媒体常量与导出契约 | `packages/shared/constants/media-limits.ts`、`packages/shared/types/image-export.ts`、`packages/shared/utils/image-export-filename.ts`、`packages/shared/utils/image-magic.ts` | 媒体写入大小上限、单张原图导出请求/结果契约、安全文件名净化与跨端魔数/严格 Base64 校验 |
| 孤儿媒体引用盘点与回收 | `packages/db/src/prompt-media-parser.ts`、`packages/db/src/prompt-media-references.ts`、`packages/core/src/prompt-media-disk-references.ts`、`packages/core/src/prompt-media-cleanup.ts`、`apps/desktop/src/main/services/prompt-media-cleanup.ts` | 规范媒体解析与 NFC 键比对（`normalizeLocalMediaFileName` / `normalizeMediaComparisonKey`）、全库及多用户作用域引用盘点（`collectReferencedPromptMedia` / `resolveReclaimablePromptMedia` / `readPromptDeleteMediaCandidates`）、Fail-Closed 磁盘配置与 Skill 盘点（`collectDiskPromptMediaReferences`）、跨进程锁兼容回收器（`reclaimUnreferencedPromptMedia` / `reclaimUnreferencedPromptMediaSync`）与 Desktop `shell.trashItem` 适配 |
| 生图核心策略 | `packages/core/src/image-generation-workbench.ts` | `classifyGenerationError`（HTTP 429 限流归类 + 供应商 API Key / Authorization 凭据脱敏）与容量/参数规范化 |
| 生图调度与存储 | `packages/core/src/generation-scheduler.ts`、`packages/core/src/generation-storage.ts`、`packages/core/src/generation-resource-schema.ts` | 有界并发槽位调度、资产路径规划与 schema 校验 |
| SQLite 索引 | `packages/db/src/generation-schema.ts`、`packages/db/src/generation.ts` | 批次、attempt 与 output 的 SQLite 索引表及查询 |
| 主进程媒体与生图 | `apps/desktop/src/main/local-media-protocol.ts`、`apps/desktop/src/main/ipc/image.ipc.ts`、`apps/desktop/src/main/services/image-export.ts`、`apps/desktop/src/main/services/remote-image-download.ts`、`apps/desktop/src/preload/api/image.ts` | `local-image` / `local-video` 协议解析、20 MiB 媒体写入上限、远程图片下载 MIME 校验与 `image:export` 无损原图安全导出 |
| 主进程生图库 | `apps/desktop/src/main/services/generation-library.ts`、`apps/desktop/src/main/ipc/generation.ipc.ts`、`apps/desktop/src/preload/api/generation.ts` | `GenerationLibrary`（`readVerifiedOutput` 长度/MIME/SHA-256 校验、原子写入复制到 Prompt 附件、旧目录兼容迁移） |
| 渲染层生图适配器 | `apps/desktop/src/renderer/services/ai-image.ts`、`apps/desktop/src/renderer/services/ai-image-openai.ts`、`apps/desktop/src/renderer/services/ai-failure.ts`、`apps/desktop/src/renderer/services/generation-workbench-runner.ts` | 多供应商生图适配（从 `ai.ts` 拆分独立模块）、`AIHttpError` 状态透传与 runner 并发编排 |
| 渲染层图片导出工具 | `apps/desktop/src/renderer/utils/export-prompt-image.ts`、`apps/desktop/src/renderer/utils/download-generated-image.ts` | Desktop `window.api.image.export` 优先与 Web 端受控 Blob 下载兜底（统一文件名净化与 `revokeObjectURL` 清理） |
| 工作台界面 | `apps/desktop/src/renderer/components/prompt/ImageGenerationWorkbench.tsx`、`apps/desktop/src/renderer/components/prompt/ImageGenerationReviewStage.tsx`、`apps/desktop/src/renderer/components/prompt/ImageGenerationComposer.tsx`、`apps/desktop/src/renderer/components/prompt/ImageGenerationActionBar.tsx` | 批次队列、有界分页（`BoundedListPager` / `useBoundedPage`）、预览、批量删除与收藏/添加到 Prompt |

---

## 3. 状态流转与核心契约

### 3.1 批量生成与取消/重试语义

- 单个批次绑定单一模型，支持配置上限内的多槽位并发生成（由 `generation-scheduler.ts` 控制峰值并发，避免压垮本地磁盘与上游接口）。
- 槽位部分失败时保留成功输出与失败摘要；HTTP 429 经 `AIHttpError` 透传至 `classifyGenerationError` 归类为限流错误，由用户显式触发重试，不在后台静默无限重发。
- 取消进行中批次后，已发出的迟到响应被丢弃，不再污染终态批次记录；重开应用后保留已完成输出与收藏状态。

### 3.2 原图完整性校验与复制到 Prompt

- 将生图结果复制为 Prompt 附件时，统一经 `GenerationLibrary.readVerifiedOutput` 校验文件字节长度、实际 MIME 与 SHA-256 摘要，并先写入同目录临时文件再原子重命名。
- 若原图在磁盘上已损坏（即使字节长度相同），拒绝覆盖此前已附着到 Prompt 的完好图片，保护原附件字节完好。

### 3.3 大库分页与按需读取

- 工作台画廊与审核缩略图均通过 `BoundedListPager` 与 `useBoundedPage` 做有界分页（如审核页每页 24 张），支持万级历史元数据列表下仅按需读取被请求的原图字节，不一次性解码全库图片。

### 3.4 Prompt 删除与编辑后的孤儿媒体安全回收

- **不对称零误删契约（严格结构化删除候选 vs 广义保守引用保护）**：
  - **严格结构化删除候选**：Desktop（`prompt:delete` / `prompt:update` / 社区分享 Prompt 覆盖更新）、Self-Hosted Web（`PromptService.delete` / `update`）与 CLI（`prompt delete` / `prompt update`，含 `--images ""` / `--videos ""` 清空）统一复用 `@prompthub/db` + `@prompthub/core` 共享层。`readPromptDeleteMediaCandidates` 与更新解绑逻辑**仅**从结构化附件数组（`prompts.images` / `prompts.videos`，以及扩展 schema 中存在的结构化 `prompt_versions.images` / `prompt_versions.videos` 列）提取规范本地文件名作为回收候选，严格拒绝任何带协议主机的外站 URL（如 `https://example.org/api/media/images/logo.png`），**严禁**从自由文本（正文/备注/历史版本文本/测试历史快照）推断自动删除目标，也严禁全盘扫描 `assets/images/` 或 `assets/videos/`（未保存草稿刚上传文件零误删）；无候选时走零查询快速路径。
  - **广义保守引用保护**：在 DB 主事务提交后、通过 `prompt-media-cleanup` 跨进程锁（兼容 `assertStorageMaintenanceAvailable`）复核现存引用，覆盖：
    - `prompts`（含私密/隐藏目录、`images`/`videos` 列与正文内嵌 `local-image://` / `local-video://` / `/api/media/*` / `assets/*`）、`prompt_versions`、`prompt_test_runs`；
    - `generation_batches.request_json.referenceImages`（非 `generation` 来源）；
    - `settings` / `user_settings` 与历史磁盘设置文件（`config/app.json`、`settings.json`、`config/settings/*.json`）中的 `backgroundImageFileName`；
    - `skills` / `skill_versions` 的数据库列及磁盘实际文档（含托管目录 `data/skills/` 或 Web `data/skill-files/` 下的 `files/`、`SKILL.md`、`.prompthub/versions/` 历史快照 `content.md` 与关联外链包）。
  - **链接语法、前缀边界与裸文件名语义**：内嵌链接解析用于引用保护，支持尖括号目标、引号属性、平衡括号文件名（如 `a(b).png`、`vid(1).mp4`）与中英文尾随标点剥离，并自动跳过带外站 origin 的 URL（如 `https://example.org/api/media/images/logo.png`）；对命中有效本地媒体前缀的文本叠加候选集保守兜底时强制校验前缀分隔边界，避免 `local-image://sunflower.png` 误将 `flower.png` 保活；裸数组值（如 `bare.png?v=1`、`plain%20space.png`）与 Desktop/Web 渲染层保持一致按字面文件名处理，仅对带受管协议或 API 前缀的引用剥离 `?query`/`#hash` 并执行 URI 解码。
  - **Unicode 与大小写等价**：所有集合比对键统一经 `normalizeMediaComparisonKey`（Unicode `NFC` 归一化 + 小写折叠），兼容 macOS APFS/HFS+ 的 NFC/NFD 等价与大小写不敏感特性；物理磁盘 `lstat`/`realpath`/`trashItem`/`unlink` 始终保留原始文件名。
  - **Fail-Closed 策略**：历史磁盘设置文件（影响 `images`）或 Skill 磁盘目录（影响 `images`/`videos`）在扫描中若遇单文件超限、文件数/深度/总文本量超限、软链或读取失败导致盘点不完整，必须标记 `skippedDueToIncompleteInventory: true` 并保守跳过受影响类别的物理删除（记录清晰告警，不阻断 DB 主事务）。
- **Self-Hosted Web 多用户目录隔离与显式保守边界**：
  - Self-Hosted Web 的 `/api/media/{images,videos}/:filename` 路由严格按当前登录用户读写 `data/assets/<userId>/{images,videos}/` 且无跨用户媒体读取接口。Web 侧回收时传入 `ownerUserId`，仅纳入该用户自有记录、`owner_user_id IS NULL` 记录及 `visibility = 'shared'` 共享记录（以及该用户自身的 `user_settings` 与 `config/settings/<userId>.json`），使不同用户私有同名独立副本互不阻塞回收且零误删。
  - **故意不做跨用户删除**：若用户 A 私有 Prompt 与用户 B 共享 Prompt 使用同名文件且按「先删 A 再删 B」顺序操作，删 A 时受共享记录保护保留 A 副本，删 B 时仅回收 B 目录、**绝不**跨用户删除 A 的私有目录文件，严守 Web 多用户存储隔离边界。
  - **纯正文手写链接留存边界**：未绑定在结构化 `images`/`videos` 数组、仅在自由正文中手写的 `local-image://...` 链接在最后一条 Prompt 删除后留存属于预期安全行为，避免从自由文本推断自动删除导致误删，交由后续显式「扫描并确认清理孤立媒体」入口处理。
- **路径安全与非阻断回收策略**：回收前强制校验单层安全文件名、基目录与全祖先无软链、目标 `lstat` 非软链常规文件及 `realpath` 包含关系；Desktop Main 优先经 `shell.trashItem` 移入系统回收站（仅在 `ENOSYS`/`ENOTSUP`/`EOPNOTSUPP` 时记告警并复核非软链后回退 `unlink`），Self-Hosted Web 与 CLI 直接安全 `unlinkSync`。文件已缺失（`ENOENT`）按幂等处理；权限、锁定（`EBUSY`/`EPERM`）或锁繁忙仅记录告警，绝不回滚或阻断主数据库操作。
- **文件夹删除语义**：`folders` 删除外键为 `ON DELETE SET NULL`，仅删除文件夹保留内部 Prompt 及媒体；桌面端选择「删除文件夹及内部 Prompt」时逐条经 `prompt:delete` 删除，自然触发零引用媒体回收。

---

## 4. 重要约束与故障语义

- **零凭据落盘**：`classifyGenerationError(error, apiKey)` 在持久化或展示失败原因前剥离配置的 `apiKey` 及 `Authorization` 头凭据，防止敏感信息写入数据库或界面日志。
- **媒体文件名与协议安全**：
  - 媒体 IPC 拒绝空文件名、路径分隔符、目录穿越片段、控制字符与 NTFS 流分隔符（`:`），并经 `path.resolve` / `path.relative` 二次确认目标位于媒体目录内。
  - 远程图片下载必须能从最终 URL 后缀或响应 `Content-Type` 推断受支持图片类型，拒绝将非图片响应兜底保存为 `.png`。
  - 生成图 URL 进入渲染态前仅放行 `http:`、`https:` 与受支持的 `data:image/*;base64`。
  - 单张原图导出（`IPC_CHANNELS.IMAGE_EXPORT`）仅放行托管本地图（`local-image://` 或裸文件名）、生成图（`local-generation-image://`）、经公网 DNS/SSRF 校验的 `http(s)://` 外链与受支持 `data:image/*;base64`；读取本地文件前强制 `lstat` 非符号链接 + `realpath` 目录边界校验，落盘前校验魔数字节并以同目录临时文件原子 `rename` 写出（拒绝覆盖符号链接或目录），用户取消保存框返回 `{ canceled: true }`。
- **文件行数门禁**：生图适配器已从 `ai.ts` 独立至 `ai-image.ts`，分页测试独立至 `image-generation-workbench-pagination.test.tsx`，新增能力须保持受控规模并通过 `pnpm lint:file-size`。

---

## 5. 定向验证命令

```bash
pnpm typecheck && pnpm typecheck:tests && pnpm lint:file-size

# Core 生图策略、调度、孤儿媒体回收与迁移测试
pnpm --dir packages/core exec vitest run \
  tests/image-generation-workbench.test.ts \
  tests/generation-scheduler.test.ts \
  tests/generation-resource-schema.test.ts \
  tests/prompt-media-cleanup.test.ts

# Desktop 生图库、孤儿媒体回收、传输脱敏、分页与万级容量集成测试
pnpm --dir apps/desktop exec vitest run \
  tests/unit/main/generation-library.test.ts \
  tests/unit/main/prompt-media-cleanup.test.ts \
  tests/unit/services/ai-transport.test.ts \
  tests/unit/services/generation-workbench-runner.test.ts \
  tests/unit/components/image-generation-workbench-pagination.test.tsx \
  tests/integration/image-generation-capacity.test.ts
```
