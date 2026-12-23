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
| 孤儿媒体引用盘点与回收 | `packages/db/src/prompt-media-parser.ts`、`packages/db/src/prompt-media-references.ts`、`packages/db/src/prompt-media-coordination.ts`、`packages/db/src/prompt-media-lock-store.ts`、`packages/core/src/prompt-media-disk-references.ts`、`packages/core/src/prompt-media-cleanup.ts`、`apps/desktop/src/main/services/prompt-media-cleanup.ts` | 统一解析本地引用、核对归属和磁盘配置，使用 SQLite 登记回收并在提交前检查整组新引用。Core 仅派发同盘私有暂存文件，Desktop 调用 `shell.trashItem`。 |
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
  - **文件名长度边界**。自动回收只接受安全单层基名，按解码后的原始拼写计算 UTF-8 长度，最多 240 字节。Web 上传限制不变。盘点存活引用、读取回执和提交前校验保留安全单层长名。例如同一文件的 NFC 写法为 240 字节、NFD 写法为 241 字节时，两者都参与保护，只有前者可成为回收候选。磁盘身份无法核实时保留原件。
  - **广义保守引用保护**：在 DB 主事务提交后、通过 `prompt-media-cleanup` 跨进程锁（兼容 `assertStorageMaintenanceAvailable`）复核现存引用，覆盖：
    - `prompts`（含私密/隐藏目录、`images`/`videos` 列与正文内嵌 `local-image://` / `local-video://` / `/api/media/*` / `assets/*`）、`prompt_versions`、`prompt_test_runs`；
    - `generation_batches.request_json.referenceImages`（非 `generation` 来源）；
    - `settings` / `user_settings` 与历史磁盘设置文件（`config/app.json`、`settings.json`、`config/settings/*.json`）中的 `backgroundImageFileName`；
    - `skills` / `skill_versions` 的数据库列及磁盘实际文档（含托管目录 `data/skills/` 或 Web `data/skill-files/` 下的 `files/`、`SKILL.md`、`.prompthub/versions/` 历史快照 `content.md` 与关联外链包）。
  - **保护与写入校验采用相同的文件名集合**。桌面会将 `local-image://a#1.png` 或 `local-video://v?1.mp4` 的整段名称编码后读取，URI 解析则可能只取分隔符之前的部分。两种读法都要保护。附件、设置与内嵌链接同时保留单层名原文、去首尾空白的拼写、忽略尾部分隔符的拼写和一次解码结果。畸形百分号转义保留字面值，Web API 地址另按浏览器与路由实际能解出的名称核对。禁止把绝对路径、穿越段或多层路径截成基名。
  - **正文中的本地媒体链接**包括 `local-image://`、`local-video://`，以及同源的 `/api/media/{images,videos}/` 和 `/assets/{images,videos}/`。以工作区根页 `/` 为基址，按标准 URL 规则解析完整相对地址。`./api/media/images/a.png`、`/api/media/sub/../images/a.png` 和 `assets/images/a.png` 都会保护 `a.png`。折叠后的路径须直接指向受管目录中的单个文件。跨域绝对地址、`//` 开头的地址、其他目录和非规范的动态拼接不纳入自动保护。
  - **Markdown 链接以原文和渲染结果共同保护**。正文、备注、历史版本和 Skill 中的链接目标可能包含反斜杠转义或 HTML 字符引用。检查时按 CommonMark 一次解码 32 个 ASCII 标点转义、十进制和十六进制码点及命名实体。路径也按两种写法解析，在原文上确定圆括号、尖括号、引号和引用定义的边界。例如 `a\-b.png`、`a&#45;b.png` 和 `a&#x2d;b.png` 都能指向 `a-b.png`，而 `&hyphen;` 对应 `‐`（U+2010）。遇到引用块时，同时检查原文和剥去行首引用标记的内容，覆盖多层引用、列表续行中的跨行链接和引用定义。表格中的链接也按完整目标检查。外站链接不作为本地引用。上述读法仅用于存活盘点和提交前校验，不产生回收候选。
  - **回收范围保持保守**。裸数组值仍按字面名确定候选，带原样 `#` 或 `?` 的受管链接不产生回收候选。不会从多种读法中挑一个文件删除。Markdown 正文、版本和 Skill 支持尖括号目标、引号属性、平衡括号与中英文尾随标点。解析时排除外站 URL，按前缀边界匹配，避免 `local-image://sunflower.png` 误将 `flower.png` 保活。
  - **同一文件的不同拼写**。`normalizeMediaComparisonKey` 的 NFC 与小写转换只用于初筛。未命中时，单项复核在同一库、可见属主范围和同一媒体类型内，按存活引用的原始拼写核对设备号和文件号。例如在把 `Straße.png` 和 `STRASSE.png` 解析到同一文件的卷上，解绑任一记录都不能移除另一条记录的附件。暂存后在同卷私有目录再次核验。硬链接、多义路径或身份读取异常均保留，未受管的缺件裸名仍按原约定处理。
  - **Fail-Closed 策略**：历史磁盘设置文件（影响 `images`）或 Skill 磁盘目录（影响 `images`/`videos`）在扫描中若遇单文件超限、文件数/深度/总文本量超限、软链或读取失败导致盘点不完整，必须标记 `skippedDueToIncompleteInventory: true` 并保守跳过受影响类别的物理删除（记录清晰告警，不阻断 DB 主事务）。
- **Self-Hosted Web 多用户目录隔离与显式保守边界**：
  - Self-Hosted Web 的 `/api/media/{images,videos}/:filename` 路由严格按当前登录用户读写 `data/assets/<userId>/{images,videos}/` 且无跨用户媒体读取接口。Web 侧回收时传入 `ownerUserId`，仅纳入该用户自有记录、`owner_user_id IS NULL` 记录及 `visibility = 'shared'` 共享记录（以及该用户自身的 `user_settings` 与 `config/settings/<userId>.json`），使不同用户私有同名独立副本互不阻塞回收且零误删。
  - **故意不做跨用户删除**：若用户 A 私有 Prompt 与用户 B 共享 Prompt 使用同名文件且按「先删 A 再删 B」顺序操作，删 A 时受共享记录保护保留 A 副本，删 B 时仅回收 B 目录、**绝不**跨用户删除 A 的私有目录文件，严守 Web 多用户存储隔离边界。
  - **纯正文手写链接留存边界**：未绑定在结构化 `images`/`videos` 数组、仅在自由正文中手写的 `local-image://...` 链接在最后一条 Prompt 删除后留存属于预期安全行为，避免从自由文本推断自动删除导致误删，交由后续显式「扫描并确认清理孤立媒体」入口处理。
- **写入和回收如何排序**
  - 解绑提交后，Core 在已有 `prompt-media-cleanup` 互斥下只处理本次已知候选。先做全量引用盘点，再为单个候选短事务登记。沿用 `storage_publication_receipts` 的 `prompt-media/v1/` 键空间，新记录按类型、Unicode 名称索引、属主和原始拼写区分。兼读旧键，按原键更新，不迁移表。记录包含唯一操作号、阶段、文件身份和写方等待标记。每次状态变更都比较旧记录。竞争、登记失败、维护中或盘点不完整时保留文件，不扫描目录寻找更多孤儿。
  - `PromptDB` 的 `create`、`update`、`createVersion`、`insertPromptDirect`、`insertVersionDirect`、`replaceVersionsForRecovery` 在实际写事务的最外层提交前核对整组新增媒体，纯文本跳过状态查询。Web 新建和复制在同一事务绑定属主，扩大可见性时检查正文和历史版本。私有写只查本人和公共键，共享及无属主写检查所有相关同名键，无属主删除不推断所在用户目录。
  - 保存先提交，登记后的盘点会保留该文件。回收先登记，写入遇到未决操作时整笔回滚，再通知回收方让步。可重放的入口在事务外限时等候并重试，Desktop IPC 异步等待，CLI 和 Web 同步写只等其他进程。同线程直接同步调用和未知外层事务向上报告冲突，不阻塞回调或自动重放任意副作用。超时只结束本次保存，不撤销保护。
- **同盘暂存与故障恢复**
  - 核对受管目录、单层文件名、符号链接、硬链接和文件身份。登记后及改名后复核引用、维护态和数据库变化，再授权派发。暂存位置为同一目录下独占的 `.prompt-media-<操作号>/<原文件名>`，跨盘改名失败即保留。慢速盘点、改名、等待和系统处置均在事务外执行。回收站“放回原处”可能指向暂存位置。
  - Desktop 仅把私有路径交给 `shell.trashItem`。仅在 `ENOSYS`、`ENOTSUP` 或 `EOPNOTSUPP` 并且没有等待者、重新核验通过后才回退 `unlink`。CLI 和 Web 同步移除暂存路径。权限错误或主动让步通过独占硬链接复原，不覆盖新发布的同名文件。若系统仍拒绝清理私有别名，须重新确认两端指向同一份原件才允许保存，并保留双链接供人工核对。状态或实物不明时保留保护与剩余文件，不补发删除。
  - 回收成功或确认缺件留下 `removed` 状态，没有时间过期或全库裁剪。终态写失败仍有先前已提交的保护行。后续相关写入只在本进程已知结算中断或同主机确认原进程已退出时，按操作号接管并核对原件和暂存。无实物拒绝写入，未知进程不抢占。不能证明归属的遗留文件须人工核验。
  - **别名写入与重新发布**。Unicode 分解和大小写展开用于查找可能相关的记录，最终由目标卷裁决。先查原路径，再查本操作的暂存路径。两者都已消失且写入拼写不同时，才在同卷独占的 `.prompt-name-<随机串>` 下用空目录核验名称等价性，结束时只尝试收回自己创建的空目录。无法确认时不解禁。区分大小写的卷上，独立文件不能互相清除保护。回收中的别名写入与原名采用相同的等待、让步或拒写规则。旧名在原受管路径有可核验的新实物后，属主写入与清除回收状态同时提交。`packages/core/src/cli/workspace-sync.ts` 对有回收记录且缺件的名称提前独占写回随包实物。其余媒体沿用原导入次序，未被回收的裸文件名保留原约定。冲突仍按现有 CLI 错误契约返回失败。
- **保证范围**。新客户端经上述写入口协调。生成记录、设置、Skill、测试历史、磁盘草稿等旁路仅作保守盘点，复核时命中或无法确认稳定则保留。未参加写协议的来源在最终复核之后新增的引用、旧客户端、外部直接改库或动文件、跨主机共享盘不享有同一保证。SQLite 自身文件锁故障须先按存储维护流程处理，不靠过期时间强行解锁。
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
  tests/prompt-media-cleanup.test.ts \
  tests/prompt-media-coordination.test.ts \
  tests/sqlite-entry-publication.test.ts

# Desktop 生图库、孤儿媒体回收、传输脱敏、分页与万级容量集成测试
pnpm --dir apps/desktop exec vitest run \
  tests/unit/main/generation-library.test.ts \
  tests/unit/main/prompt-media-cleanup.test.ts \
  tests/unit/services/ai-transport.test.ts \
  tests/unit/services/generation-workbench-runner.test.ts \
  tests/unit/components/image-generation-workbench-pagination.test.tsx \
  tests/integration/image-generation-capacity.test.ts
```
