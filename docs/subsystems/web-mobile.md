# Web 与 Mobile 客户端（Web, Cloudflare & Mobile）

本子系统涵盖三种非桌面形态：自托管 Node/Hono Web（`apps/web`）、Cloudflare Workers + D1 无服务器版（`apps/web-cloudflare`）与 Expo/React Native 移动端（`apps/mobile`）。架构决策见 [ADR-20260801-001](../adr/ADR-20260801-001-web-agent-server-host-inventory.md) 与 [ADR-20260802-001](../adr/ADR-20260802-001-web-agent-service-parity.md)。

---

## 1. 职责与边界

- **自托管 Web（`apps/web`）**：基于 Hono + SQLite + 服务端本地媒体目录运行，复用桌面渲染层 UI 与 `@prompthub/core`/`@prompthub/db` 契约；提供多用户认证（含图形验证码、限流、受信任反代 HTTPS Cookie）、Prompt/Skill/Rule/MCP/Plugin 管理、工作区手动 JSON 备份导入导出以及接收 Desktop 桌面全量快照。
- **Cloudflare Workers 版（`apps/web-cloudflare`）**：基于 Cloudflare Workers + D1（`sync_snapshots` 表）与 R2 媒体存储运行，提供轻量多端同步与基本 Prompt/资源库 Web API，通过条件写入（CAS）防止并发覆盖。
- **移动端（`apps/mobile`）**：基于 Expo/SQLite 的本地优先移动客户端，聚焦 Prompt 浏览、筛选、编辑与多语言支持；编辑已有 Prompt 前必须先完整读回原记录，避免空表单覆盖。

---

## 2. 核心源码路径与关键符号

| 端 | 源码路径 | 关键职责与符号 |
| --- | --- | --- |
| 自托管 Web 路由 | `apps/web/src/routes/prompts.ts`、`apps/web/src/routes/skills.ts`、`apps/web/src/routes/rules.ts`、`apps/web/src/routes/sync.ts`、`apps/web/src/routes/workspace-backups.ts`、`apps/web/src/routes/settings.ts`、`apps/web/src/routes/resource-libraries.ts` | Hono REST API、列表投影（`GET /api/prompts?view=summary`）、重复 `tag=` 字面筛选、嵌套设置 patch 与工作区备份路由 |
| 自托管 Web 服务 | `apps/web/src/services/prompt.service.ts`、`apps/web/src/services/skill.service.ts`、`apps/web/src/services/sync-snapshot.ts`、`apps/web/src/services/workspace-backup-history.ts`、`apps/web/src/services/desktop-backup-store.ts`、`apps/web/src/services/agent-inventory.service.ts`、`apps/web/src/services/agent-services.service.ts` | 业务服务、`PromptService.listSummaries()` SQL 列裁剪投影、v0.5.2 自定义扫描根兼容（`resolveLegacyCustomAgents`）、备份校验与存储故障区分、Agent 服务对等边界 |
| 自托管 Web 客户端 | `apps/web/src/client/contexts/AuthContext.tsx`、`apps/web/src/client/api/prompts.ts`、`apps/web/src/client/api/endpoints.ts`、`apps/web/src/client/desktop/install-bridge.ts`、`apps/web/src/client/desktop/WebRuntimeBoundary.tsx`、`packages/shared/utils/uuid.ts` | 认证上下文（SVG captcha 载荷校验、防双击重复提交）、`getPromptSummaries`/`getPrompt` 按需加载、URL path segment 编码、桌面渲染桥接与非安全 HTTP 上下文兼容 UUID 工具（`createRandomUuid`） |
| Cloudflare Worker | `apps/web-cloudflare/src/worker.ts`、`apps/web-cloudflare/src/auth.ts`、`apps/web-cloudflare/src/sync.ts`、`apps/web-cloudflare/src/web-data.ts`、`apps/web-cloudflare/src/media.ts`、`apps/web-cloudflare/src/response.ts` | `loadSnapshot`、`saveSnapshot`（D1 CAS 条件更新 + `SnapshotConflictError` 409）、`normalizeSnapshot`（版本与容量严格校验）、注册冲突与数据库故障区分 |
| Mobile 端 | `apps/mobile/src/storage/database.ts`、`apps/mobile/src/storage/mobileSchema.ts`、`apps/mobile/src/storage/repository.ts`、`apps/mobile/src/features/prompts/screens/PromptEditScreen.tsx`、`apps/mobile/src/i18n/resources.ts` | SQLite 本地持久化、读取就绪门禁与移动多语言资源 |

---

## 3. 状态流转与核心契约

### 3.1 自托管 Web 与 Desktop 备份边界

- 自托管浏览器工作区（**Settings → Data**）的导出/导入面向当前账号可见的 Prompt、版本、附件与工作区设置（JSON 文件）；完整桌面快照（含桌面生图资产库）的恢复由 Desktop 客户端执行（用户指南见 [docs/web-self-hosted.md](../web-self-hosted.md)）。
- `workspace-backups.ts` 与 `workspace-backup-history.ts` 显式区分输入校验错误（4xx）、版本冲突（409）与服务端存储故障（5xx），避免把磁盘错误误报为非法输入。
- Web Agent 管理按 ADR-20260802-001 复用共享服务词汇，但在动作层适配或禁用浏览器不可达的本机原生操作（如本地安装到用户主机、系统托盘与原生文件弹窗）。
- **Prompt 列表 SQL 列裁剪投影、全文检索与按需加载**：`GET /api/prompts` 支持可选查询参数 `view=full|summary`（默认 `full` 以兼容全量导出/同步调用方；非法或重复 `view` 返回 HTTP 422 `VALIDATION_ERROR`）。`view=summary` 由 `PromptService.listSummaries()` 在 SQL 层仅投影 `PromptSummary` 所需的 19 个元数据列，不查询也不返回 `userPrompt`、`userPromptEn`、`systemPrompt`、`systemPromptEn`、`variables`、`notes`、`lastAiResponse`，同时复用 `@prompthub/db` 的 `buildPromptKeywordFilterSql` 执行空白多词 `AND` 与 `LIKE` 通配符安全转义，覆盖 `title`、`description`、`system_prompt`、`system_prompt_en`、`user_prompt`、`user_prompt_en`、`notes`、`tags`，严格保持 `scope`（`private`/`shared`/`all`）租户可见域隔离、标签/收藏/文件夹筛选、排序与分页语义一致；`install-bridge.ts` 的 `prompt.getAllMeta()` 请求 `GET /api/prompts?scope=all&view=summary`，`prompt.searchIds(keyword)` 复用 `GET /api/prompts?scope=all&view=summary&keyword=...` 仅提取 ID 数组（不拉正文），详情、编辑（含列表/画廊/看板卡片编辑入口）、变量填充复制、版本历史与导出继续按需经 `GET /api/prompts/:id` 或全量接口读取完整记录。
- **工作区启动偏好持久化与桌面专属设置隔离**：`settingsPreferenceSchema`、`updateSettingsSchema`（`.strict()`）与 `importedSettingsSchema`（含 `sync-snapshot.ts` 桌面 envelope 解包）完整支持 4 项共享工作区偏好（`startupFolderMode`、`pinnedStartFolderId`、`lastActiveFolderId`、`backupGuideCollapsed`），对目录 ID 执行去首尾空白、非空、有界长度（≤128）及拒绝控制字符/`\0` 校验并支持显式 `null` 清空回落为 `null`（与桌面端口径一致）；纯桌面专属字段（`networkProxy`、`closeAction`、本地 GitHub/GitLab 凭据及本地 AI 配置）严禁持久化至 Web `user_settings`，渲染层在 Web 运行时跳过 `networkProxy` 回写且 `install-bridge.ts` 的 `settings.set` 在发往 `PUT /api/settings` 前统一剥离纯桌面字段。

### 3.2 Cloudflare D1 快照 CAS 与严格校验

- `loadSnapshot` 在 `WeakMap` 中记录该快照对象读取时的 `baselinePayload`；`saveSnapshot` 执行：
  - 首次写入：`INSERT ... ON CONFLICT(user_id) DO NOTHING`；
  - 更新写入：`UPDATE sync_snapshots SET ... WHERE user_id = ? AND payload_json = ?`。
- 若 `meta.changes === 0` 立即抛出 `SnapshotConflictError`（HTTP 409），阻止并发写静默覆盖较先提交的数据；若结果无法确认（`success === false` 或 `changes !== 1`）抛出 `SnapshotOutcomeUnknownError`（HTTP 500）。
- `normalizeSnapshot` 强制校验受支持版本号、50 MiB 字节上限、100,000 条目上限、唯一 ID 与结构类型，畸形或未知未来版本快照抛出 `SnapshotValidationError`（422），绝不规范化为空快照替换存量数据。

### 3.3 Mobile 端编辑加载门禁

- `PromptEditScreen.tsx` 编辑既有 Prompt 时，仅在从本地 SQLite 成功读取原记录后才启用编辑表单与保存动作；读取失败显示可重试状态，防止空白表单覆盖原数据。

---

## 4. 重要约束与故障语义

- **流式请求体上限**：Web JSON 与 multipart 导入在流式读取过程中即强制执行字节上限（默认 1 MiB / 导入 50 MiB），防止缺 `Content-Length` 的分块请求绕过预检。
- **反代安全边界**：仅当显式配置 `TRUST_PROXY_HEADERS=true` 时信任 `x-forwarded-proto: https`，HSTS 响应头与认证 Cookie `Secure` 标志复用同一判断。
- **非安全 HTTP 上下文兼容（GH `#107`）**：局域网 HTTP 部署下浏览器不提供 `crypto.randomUUID()`；渲染层（`apps/desktop/src/renderer/`）与 Web 客户端（`apps/web/src/client/`）严禁直接裸调 `crypto.randomUUID()`，统一通过 `packages/shared/utils/uuid.ts` 的 `createRandomUuid()`（优先 `randomUUID` → 其次 `getRandomValues` RFC 4122 v4 → 安全回退）生成标识，并由 `apps/desktop/tests/unit/services/renderer-uuid-guard.test.ts` 静态守卫防止回退。
- **远程媒体拉取 SSRF 边界与受控局域网图床白名单**：`POST /api/media/*/download` 默认仅允许公网 HTTPS 地址并拒绝所有本机/私网 IP 与 DNS 解析到私网的目标；管理员可通过精确源环境变量 `MEDIA_DOWNLOAD_ALLOWED_ORIGINS`（逗号分隔 `scheme://host[:port]`，禁止路径、通配符与内嵌凭据）显式放行指定局域网或 HTTP 图床源，且每一跳重定向均重新校验精确源白名单或默认公网 HTTPS+SSRF 规则，防止经由白名单源跳转到其他内网主机或云元数据地址。
- **AI 代理错误与防重放**：`POST /api/ai/stream` 遇到上游非 2xx 响应直接透传响应体，不再重发 buffered 请求造成重复计费；buffered 传输异常返回固定脱敏错误信封，不泄露内网 DNS 或堆栈。
- **Cloudflare 注册故障隔离**：`apps/web-cloudflare/src/auth.ts` 区分用户名已存在冲突（409）与底层 D1 数据库不可用故障（503），不将服务故障伪装成用户名冲突。

---

## 5. 定向验证命令

```bash
# 自托管 Web 类型检查、Lint 与单测
pnpm typecheck:web && pnpm lint:web
pnpm --dir apps/web exec vitest run src/routes/settings.test.ts src/routes/import-export-settings-validation.test.ts src/client/desktop/install-bridge.test.ts src/services/prompt.service.test.ts src/routes/prompt-list-projection.test.ts src/services/sync-snapshot.test.ts src/routes/workspace-backups.test.ts

# Cloudflare Worker 单测
pnpm --dir apps/web-cloudflare exec vitest run tests/sync.test.ts tests/auth.test.ts

# Mobile 类型检查与单测
pnpm typecheck:mobile && pnpm test:mobile
```
