# Rules 与 MCP 管理（Rules & MCP Management）

本子系统负责各 AI Agent 外部规则文件（如 `CLAUDE.md`、`AGENTS.md`、项目级/作用域规则）的托管副本同步、冲突保留与显式部署，以及 MCP Server 托管库、凭据隔离、版本历史与目标 Agent 配置投影。

---

## 1. 职责与边界

- **Rules 托管副本优先（Managed Copies）**：PromptHub 在受管存储中维护规则正文与版本历史，外部 Agent 目标文件（全局或项目级）视为受保护的外部副本。扫描或查看状态时只读检查，严禁静默覆盖用户的外部手工编辑。
- **空根目录不物化**：当内置平台根目录为空或不存在时，规则发现不自动物化全局规则记录或创建外部目标文件；仅在用户显式触发部署（`rules:deploy`）时才将已保存的托管正文写入缺失目标。
- **MCP 托管库与凭据隔离**：MCP Server 定义、目标绑定与版本历史持久化在 SQLite；敏感环境变量/密钥与非密钥字段分离管理，无密钥 MCP 更新不要求设备加密解锁。

---

## 2. 核心源码路径与关键符号

| 层级 | 源码路径 | 关键职责与符号 |
| --- | --- | --- |
| Rules 共享契约 | `packages/shared/types/rules.ts`、`packages/shared/constants/rules.ts`、`packages/shared/constants/ipc-channels.ts` | `RuleFileId`、`RuleFileDescriptor`（含只读 `overrideRulePath` / `overriddenByFileName`）、`RuleFileContent`、`SaveRuleOptions`、`RuleSaveConflictResult`、`isRuleSaveConflictResult`、`managedExists`、`ScannedProjectRuleCandidate`、`ScanProjectRulesResult`、`ImportScannedProjectRulesInput`、`ImportScannedProjectRulesResult` 与 `IPC_CHANNELS.RULES_DEPLOY` / `RULES_SCAN_PROJECT` / `RULES_IMPORT_SCANNED_PROJECT` |
| Rules 核心逻辑 | `packages/core/src/rules-workspace.ts`、`packages/core/src/rules-workspace-support.ts`、`packages/core/src/rules-target-safety.ts`、`packages/core/src/scoped-rules-registry.ts`、`packages/core/src/claude-scoped-rules.ts`、`packages/core/src/project-rules-scanner.ts`、`packages/core/src/rules-cursor-mdc.ts`、`packages/core/src/rules-alma-profile.ts`、`packages/core/src/rules-context-filename.ts`、`packages/core/src/rules-json-field.ts`、`packages/core/src/rules-workspace-import.ts`、`packages/core/src/cli/rules-command.ts` | 规则工作区扫描、`deployRuleContent` 显式部署、多平台用户级作用域规则注册表（Claude/Cursor/Kilo/Cline）、项目级白名单扫描与原子批量纳管（`scanProjectRules` / `importScannedProjectRules`）、Cursor 默认 `prompthub.mdc` frontmatter 补头与用户作用域 `.mdc` 原样保护、Alma `USER.md` Profile YAML frontmatter 保护读写、Qoder/Qoder CN `settings.json` `context.fileName` 解析、JSON 字段规则、导入合并与保留历史、CLI `rules scan-project` / `rules import-project` |
| Rules 数据层 | `packages/db/src/rule-schema.ts`、`packages/db/src/rule.ts` | 规则元数据与版本快照表 |
| Rules Desktop 链路 | `apps/desktop/src/main/services/rules-workspace.ts`、`apps/desktop/src/main/ipc/rules.ipc.ts`、`apps/desktop/src/preload/api/rules.ts`、`apps/desktop/src/renderer/stores/rules.store.ts`、`apps/desktop/src/renderer/components/rules/RulesManager.tsx`、`apps/desktop/src/renderer/components/rules/RuleConflictModal.tsx` | 主进程 `rules:save`（默认开启外部冲突保护，支持 `{ forceOverwrite?: boolean }` 与结构化 `RuleSaveConflictResult`）/ `rules:deploy` / `rules:scanProject` / `rules:importScannedProject` IPC、preload `window.api.rules`、`saveCurrentRule` / `deployCurrentRule` / `reviewCurrentConflict` 与保存冲突三选一对比弹窗 |
| MCP 核心逻辑 | `packages/core/src/canonical-mcp-library.ts`、`packages/core/src/mcp-library.ts`、`packages/core/src/mcp-zed-jsonc.ts`、`packages/core/src/mcp-goose-yaml.ts`、`packages/core/src/mcp-devin-json.ts`、`packages/core/src/mcp-droid-json.ts`、`packages/core/src/mcp-alma-json.ts`、`packages/core/src/mcp-crush-json.ts`、`packages/core/src/mcp-deveco-json.ts`、`packages/core/src/mcp-pi-desktop-dir.ts`、`packages/core/src/mcp-pi-desktop-ops.ts`、`packages/core/src/mcp-address-resolver.ts`、`packages/core/src/mcp-handshake.ts`、`packages/core/src/mcp-pause.ts`、`packages/core/src/mcp-version-history.ts`、`packages/core/src/mcp-target-projection.ts`、`packages/core/src/mcp-target-sync-policy.ts`、`packages/core/src/mcp-credentials.ts` | MCP 托管库 CRUD、Zed JSONC `context_servers`、Block Goose YAML `extensions`、Devin CLI JSON `mcp_config.json`、Factory Droid JSON `mcp.json`、Alma JSON `mcp.json` 与 Charmbracelet Crush JSON `crush.json` 无损读写、GitHub/npm/PyPI 贴址解析安装、真实 JSON-RPC 协议握手、全局暂停/恢复、版本快照、目标 Agent 配置投影、健康检查与密钥脱敏 |
| MCP 数据层 | `packages/db/src/mcp-schema.ts`、`packages/db/src/mcp.ts`、`packages/db/src/mcp-transfer.ts` | MCP Server、绑定与 SQLite 版本历史存储 |
| MCP Desktop 链路 | `apps/desktop/src/main/services/desktop-mcp-library.ts`、`apps/desktop/src/main/services/mcp-resource-secret-store.ts`、`apps/desktop/src/main/ipc/mcp.ipc.ts`、`apps/desktop/src/main/ipc/mcp-version.ipc.ts`、`apps/desktop/src/renderer/stores/mcp.store.ts`、`apps/desktop/src/renderer/components/mcp/McpManager.tsx` | 桌面 MCP 编排、设备密钥存储、版本历史弹窗与批量部署界面 |

---

## 3. 状态流转与核心契约

### 3.1 Rules 双状态展示与显式部署（T-RULES-COPY-019）

- 规则详情界面分离呈现两类独立状态：
  1. **草稿状态**：草稿是否有未保存修改（与 PromptHub 托管副本一致 / 未保存）。
  2. **外部目标状态**：目标文件缺失（`targetMissing`）、与托管副本一致（`targetSynced`）或存在外部修改冲突（`targetDifferent`）。
- **显式部署缺失目标**：在无未保存草稿时，用户可点击「部署已保存规则到目标」触发 `rules:deploy`：按规则 ID 读取当前托管内容，以排他方式写入外部路径并读回状态，不新增冗余历史版本；若部署瞬间外部文件已重新出现，则转为对比/冲突状态而非覆盖。
- **冲突保护与重开比较**：外部目标偏离托管副本时，用户关闭比较弹窗后仍可通过「查看冲突」（`reviewCurrentConflict`）重新打开对比；两个覆盖方向（保留外部内容 / 用托管副本覆盖外部文件）均须显式二次确认。
- **备份导入不静默覆写**：`rules-workspace-import.ts` 恢复或导入规则数据时，只更新托管副本并合并保留可恢复版本历史，不静默改写磁盘上的外部规则文件。
- **Cursor `.mdc` 全局与项目规则契约**：`cursor` 同时声明用户级全局规则 `rules/prompthub.mdc`（落地于 `~/.cursor/rules/prompthub.mdc` / `%USERPROFILE%\.cursor\rules\prompthub.mdc`，注册为 `cursor-global`，通过 Cursor 向上查找机制对用户主目录下的项目自动生效；主目录之外的项目需使用项目级规则）与既有项目级 `.cursor/rules/prompthub.mdc`。向 Cursor `.mdc` 目标写入或部署时，仅识别含合法 YAML `key: value` 键值对的 frontmatter（不将普通 Markdown 水平线 `---` 或空块误判为 frontmatter）：正文自带有效 frontmatter 则原样落盘绝不重复嵌套，纯正文则自动补齐标准 `alwaysApply: true` frontmatter 并完整保留绝对偏移 0 的 UTF-8 BOM 与原始 CRLF/LF 行尾。同步检测核对规范化后的完整落盘内容，外部改写为 `alwaysApply: false` 或自定义 `globs` 等非默认 frontmatter 时必判为 `out-of-sync`，支持拉取完整自定义头入库并随备份与跨目录恢复保留。添加项目规则时拒绝与 `cursor-global` 等已注册全局规则同路径冲突；平台目录已初始化（含仅有用户自建 `custom.mdc` 尚无 `prompthub.mdc`）时返回缺失描述符以便首次一键创建；所有读写与部署均严格忽略同目录其他 `.mdc` 文件，并在创建父目录前对 `.cursor/`、`rules/` 与目标 `.mdc` 执行符号链接 fail-closed 拦截。
- **Antigravity 共享全局规则与软链防护**：`antigravity` 与 `antigravity-cli` 共同指向 `~/.gemini/config/GEMINI.md`（Windows 为 `%USERPROFILE%\.gemini\config\GEMINI.md`），由单一全局规则记录 `antigravity-global` 管理，与 Gemini CLI 的 `gemini-global`（`~/.gemini/GEMINI.md`）严格隔离，避免重复 ID 与双写踩踏；所有普通规则文件读写与部署均对符号链接目标及归属配置目录执行 fail-closed 拦截。
- **Qoder 与 Qoder CN 双版本隔离与动态全局规则文件名**：国际版 `qoder`（默认 `~/.qoder`、环境变量 `QODER_CONFIG_DIR`、CLI `qodercli`、规则 `qoder-global`）与国内版 `qoder-cn`（默认 `~/.qoder-cn`、环境变量 `QODERCN_CONFIG_DIR`、CLI `qoderclicn`、规则 `qoder-cn-global`）在根目录、环境变量、Skills、MCP（`settings.json`）、会话记录与全局规则上完全独立。两者全局规则默认 `AGENTS.md`，并经 `rules-context-filename.ts` 读取各自 `settings.json` 中的 `context.fileName`（支持单字符串或字符串数组首个非空安全项）；遇到路径穿越（`..`）、路径分隔符、绝对路径、软链或损坏 JSON 时一律安全回退默认 `AGENTS.md`。
- **Codex / Pi `AGENTS.override.md` 覆盖检测与 Hermes 缺失 `SOUL.md` 首次新建**：`codex` 与 `pi` 声明只读覆写文件名 `AGENTS.override.md`；当同目录真实存在非软链的 `AGENTS.override.md` 时，`rules-workspace.ts` 在规则描述符上填充 `overrideRulePath` 与 `overriddenByFileName`（无文件、软链或无权限时安全忽略不崩溃）。`hermes` 在 `$HERMES_HOME` / `~/.hermes` 非空（如已有 `config.yaml`）但缺失 `SOUL.md` 时返回 `hermes-global` 占位描述符，支持首次一键创建 `SOUL.md` 且保留同目录 `config.yaml`、拒绝软链写入；空目录不误物化。
- **Cline MCP 环境变量安全覆盖**：`cline` 声明 `mcpPathEnvironmentVariable: "CLINE_MCP_SETTINGS_PATH"`，Core（`getMcpTargetPresets`）、CLI（`buildCliManagedAgentInventory`）与 Desktop（`enrichBuiltinPlatformPaths`）共享 `resolveEnvironmentMcpFilePath` 解析：仅接受非空绝对路径且通过祖先/末级软链安全校验（与 `hasUnsafeEnvironmentRootSymlink` 同源）的非常规目录目标；非法、相对路径或命中软链时安全回退默认 `data/settings/cline_mcp_settings.json`（显式 `mcpRelativePath` 覆盖项优先于环境变量）。
- **Claude Desktop 独立 MCP 归属与全祖先软链防护**：`claude-desktop` 已从 `claude` 附属应用目标迁归为独立内置 Agent（`platformId: "claude-desktop"`、`presetId: "claude-desktop"`），管理 `<rootDir>/claude_desktop_config.json`（macOS `~/Library/Application Support/Claude`、Windows `%APPDATA%\Claude`、Linux `~/.config/Claude`）并支持自定义根与 `mcpRelativePath` 覆盖、无损保留 `preferences` 等非 `mcpServers` 字段；`mcp-target-projection.ts` 与 `mcp-library.ts` 读写目标配置前复用 `hasUnsafeEnvironmentRootSymlink` 对末级与全部祖先软链执行 fail-closed 拦截。
- **Zed 原生 JSONC `context_servers` MCP 目标**：`zed`（`target: "zed"`，`presetId: "zed"`）通过 `packages/core/src/mcp-zed-jsonc.ts` 无损读写 `<rootDir>/settings.json`（macOS 固定 `~/.config/zed`、Windows `%APPDATA%\Zed`、Linux 优先安全校验后的 `$XDG_CONFIG_HOME/zed` 并回退 `~/.config/zed`）中的 `context_servers` 映射；仅输出 Zed 原生 `stdio`（`command`/`args`/`env`）与 `streamable-http`（`url`/`headers`）传输键，拒绝旧式 `sse`、坏 JSONC、非法 UTF-8 字节、只读 `0444` 目标覆写与祖先/末级软链；字段级增量更新对值未变化的属性跳过 AST 改写以完整保留文件注释（`//`、`/* */`、含数组/对象内部块注释）、尾随逗号、编辑器其他配置与单条目扩展字段（`enabled`/`settings`/`timeout`/`oauth` 等），全局暂停撤回时经设备主密钥 AES-256-GCM 加密存入本地 `mcp_secrets` 凭据库（SQLite 绑定表、脱敏 IPC 返回体与 CLI 工作区导出载荷均零明文快照），恢复重投、解绑或删除服务时自动无损合回并清理凭据条目，通用 `mcp import` 同步兼容新式扁平与旧式嵌套 `command.path` 形状。
- **Grok App 独立 `agent-home` Rules 与 TOML MCP 隔离**：`grok-app`（独立模式 `agent-home`：macOS `~/Library/Application Support/com.grokapp.grok-app/agent-home`、Windows `%APPDATA%\grokapp\grok-app\data\agent-home`、Linux `~/.local/share/grok-app/agent-home`，支持全平台安全校验后的 `$GROK_APP_HOME/agent-home` 覆盖并在命中软链时回退默认根）与 `grok`（`~/.grok`）彻底隔离：拥有独立全局规则 `grok-app-global`（`agent-home/AGENTS.md`）与独立 MCP 预设 `grok-app`（`agent-home/config.toml` TOML `[mcp_servers.<name>]`，含 `headers` 字段、只读 `0444` 拒写、严格 UTF-8、全祖先软链拦截与暂停/恢复），且不挂接 `grok` CLI 的 Provider 适配器以免改写 `[models].default` 挤掉 App 登录态。
- **Block Goose 原生 `.goosehints` Rules 与 YAML `extensions` MCP 目标**：`goose`（`target: "goose"`，`presetId: "goose"`）通过 `packages/core/src/mcp-goose-yaml.ts` 无损读写 `<rootDir>/config.yaml`（macOS 固定 `~/.config/goose`、Windows `%APPDATA%\Block\goose\config`、Linux 优先安全校验后的 `$XDG_CONFIG_HOME/goose` 并回退 `~/.config/goose`）中的顶层 `extensions:` 映射：仅支持 `type: stdio`（`cmd`/`args`/`envs`/`env_keys`/`name`/`enabled`/`timeout`）与远端 `streamable_http`（`uri`/`headers`/`env_keys`），应用与预览阶段明确拒绝旧式 `sse` 传输协议（对齐上游 Block Goose v1.35.0；导入路径兼容读取旧式 `sse` 条目），严格跳过并保护同级 `type: builtin`（如 `developer`、`memory`）等内置扩展与顶层 `GOOSE_PROVIDER`/`GOOSE_MODEL`/`providers` 配置及注释；将用户既有 `env_keys` 视为非传输扩展字段，确保同步校验一致并在全局暂停/恢复期间经 `mcp_secrets` 加密快照无损保留；具备坏 YAML fail-closed（报错不回显原密钥片段）、严格 UTF-8、只读 `0444` 拒写并保留权限位、全祖先/末级软链拒写、YAML 旁项及 `envs`/`headers`（含未加引号数字/布尔标量）纯引用脱敏；全局规则 `goose-global` 管理 `<rootDir>/.goosehints`（含严格 UTF-8、软链拒写、版本历史与跨目录恢复）。
- **Devin CLI 原生 `AGENTS.md`/`AGENT.md` Rules 与 JSON `mcp_config.json` MCP 目标**：`devin`（`target: "devin"`，`presetId: "devin"`）通过 `packages/core/src/mcp-devin-json.ts` 无损读写 `<rootDir>/mcp_config.json`（macOS 固定 `~/.config/devin`、Windows `%APPDATA%\devin`、Linux 优先安全校验后的 `$XDG_CONFIG_HOME/devin` 并回退 `~/.config/devin`）中的顶层 `mcpServers` 映射，严格对齐 `devin mcp add --scope user` 格式：`stdio`（`command`/`args`/`env?`/`transport: "stdio"`）、`streamable-http`（`url`/`transport: "http"`/`headers?`）与 `sse`（`url`/`transport: "sse"`/`headers?`），完整保留顶层非 `mcpServers` 旁项键、同级用户服务与单条目非传输扩展字段（如 `timeout`/`oauth`/`tools`/`enabled`），全局暂停撤回时将扩展字段经设备主密钥 AES-256-GCM 存入本地 `mcp_secrets`（SQLite 绑定、脱敏 IPC 与 CLI 导出零明文）并在恢复时无损合回；具备坏 JSON fail-closed（报错不回显原密钥）、严格 UTF-8、只读 `0444` 拒写并保留权限位、全祖先/末级软链拒写、纯引用脱敏（`isStrictMcpEnvReference`）与通用 CLI `mcp import` 准确识别三传输；全局规则 `devin-global` 默认管理 `<rootDir>/AGENTS.md`，并在 `AGENTS.md` 缺失且同目录存在非软链常规 `AGENT.md` 时经 `resolvePlatformGlobalRuleFileName` 平滑兼容读写。
- **Factory Droid 原生 `AGENTS.md` Rules 与 JSON `mcp.json` MCP 目标**：`droid`（`target: "droid"`，`presetId: "droid"`）通过 `packages/core/src/mcp-droid-json.ts` 无损读写 `<rootDir>/mcp.json`（三平台默认 `~/.factory`，Windows `%USERPROFILE%\.factory`，全平台支持经软链校验的 `$FACTORY_HOME_OVERRIDE/.factory` 覆盖并在命中软链时回退默认 `~/.factory`）中的顶层 `mcpServers` 映射，对齐 `docs.factory.ai/cli/configuration/mcp` 格式：`stdio`（`type: "stdio"`/`command`/`args`/`env?`）、`streamable-http`（`type: "http"`/`url`/`headers?`）与 `sse`（`type: "sse"`/`url`/`headers?`），完整保留顶层非 `mcpServers` 旁项键、同级用户服务与单条目非传输扩展字段（如 `disabled`/`oauth`/`timeout`），全局暂停撤回时经设备主密钥 AES-256-GCM 存入本地 `mcp_secrets`（SQLite 绑定、脱敏 IPC 与 CLI 导出零明文）并在两轮 `pause → resume` 中无损合回；具备坏 JSON fail-closed（报错不回显原密钥）、严格 UTF-8、只读 `0444` 拒写并保留权限位、全祖先/末级软链拒写、`isStrictMcpEnvReference` 纯引用脱敏（含数字/布尔标量）与通用 CLI `mcp import` 准确入库；全局规则 `droid-global` 管理 `<rootDir>/AGENTS.md`。
- **Alma Profile 保护型 `USER.md` Rules 与 JSON `mcp.json` MCP 目标**：`alma`（`target: "alma"`，`presetId: "alma"`）根目录三平台统一为 `~/.config/alma`（Windows `%USERPROFILE%\.config\alma`）。全局规则 `alma-global` 通过 `packages/core/src/rules-alma-profile.ts` 管理 `<rootDir>/USER.md` 中的独立受管标记块（`<!-- prompthub:managed-rules:start -->` / `<!-- prompthub:managed-rules:end -->`），绝不将文件头部的 YAML frontmatter（供 Alma Telegram/Discord Bot 读取 owner 身份）或用户自写 Profile 行吸入托管正文，写入/部署/清空均逐字节保留原有 frontmatter、BOM 与行尾风格，遇软链、只读 `0444`、非法 UTF-8 或残缺标记均 fail-closed 拒写。MCP 目标通过 `packages/core/src/mcp-alma-json.ts` 无损读写 `<rootDir>/mcp.json` 顶层 `mcpServers` 映射：对齐 `fmtAlma` 三传输（`stdio` 写 `command`/`args`/`env?` 不写 `type`/`transport`、`streamable-http` 写 `url`/`headers?` 不写 `transport`、仅 `sse` 写 `transport: "sse"`；导入同时含 `url` 与 `command` 时优先识别远程 URL），无损保留顶层旁项键、同级用户服务与单条目非传输扩展字段并在两轮 `pause → resume` 经 `mcp_secrets` AES-256-GCM 加密保管（SQLite/IPC/CLI 零明文），具备坏 JSON fail-closed、严格 UTF-8、只读 `0444` 拒写、全祖先/末级软链拒写与 `isStrictMcpEnvReference` 纯引用脱敏。
- **Charmbracelet Crush 原生 `CRUSH.md` Rules 与 JSON `crush.json` MCP 目标**：`crush`（`target: "crush"`，`presetId: "crush"`）在 macOS/Linux 上配置根为 `$XDG_CONFIG_HOME/crush`（默认 `~/.config/crush`），Windows 上 `crush.json` 与 `skills/` 位于 `%LOCALAPPDATA%\crush`，而全局规则 `crush-global`（`CRUSH.md`）按 Crush 0.14+ 实际读取路径位于 `$XDG_CONFIG_HOME/crush/CRUSH.md`（Windows 默认 `%USERPROFILE%\.config\crush\CRUSH.md`）。MCP 目标通过 `packages/core/src/mcp-crush-json.ts` 无损读写 `<rootDir>/crush.json` 顶层 `"mcp"` 映射：严格对齐 `fmtCrush` 三传输（`type: "stdio" | "http" | "sse"`，支持 `command`/`args`/`env`/`url`/`headers`/`disabled`/`timeout`/`disabled_tools`，导入同时含 `url` 与 `command` 时按 `url` 优先解析并与 CLI `mcp import` 保持单一语义），无损保留顶层 `$schema`/`providers`/`models`/`options` 等旁项键、同级用户服务、UTF-8 BOM 与条目扩展字段，两轮 `pause → resume` 经 `mcp_secrets` AES-256-GCM 加密保管（SQLite/IPC/CLI/预览零明文），具备坏 JSON fail-closed、严格 UTF-8、只读 `0444` 拒写与全祖先/末级软链拒写。
- **MiniMax Code 原生 `AGENTS.md` Rules 与 `<dataDir>/mcp.json` 全局 MCP**：`minimax-code` 经 `packages/core/src/minimax-data-dir.ts` 按 `$MINIMAX_DATA_DIR` → `$MAVIS_DATA_DIR` → MiniMax Code Desktop 迁移目录（macOS `~/Library/Application Support` / Windows `%APPDATA%` 下 `MiniMax/minimax-agent-cn-config.json` 或 `MiniMax Agent/minimax-agent-config.json` 的 `config.localRuntimeDataParentDir` + `/.minimax`）→ 默认 `~/.minimax`（Windows `%USERPROFILE%\.minimax`）解析数据目录（全链路拒绝相对路径、NUL 字符与不安全软链）。全局规则 `minimax-code-global` 管理 `<dataDir>/AGENTS.md`（含严格 UTF-8、只读 `0444` 拒写与软链 fail-closed）；用户级全局 MCP 经 `packages/core/src/mcp-minimax-json.ts` 管理 `<dataDir>/mcp.json`（`@minimax-ai/code 0.8.8` Claude Code `mcpServers` 形状：`stdio` / `http` / `sse` 与毫秒级 `timeout`），无损保留前导 BOM、顶层旁项键、同级用户服务以及桌面端自写的 `enabled`/`configured`/`builtin` 字段（含暂停撤回加密留存与恢复合回），且因运行时不展开 `${NAME}`，对含环境变量引用的服务 fail-closed 抛出 `UNSUPPORTED_ENV_REFERENCE` 拒写。
- **Mistral Vibe 原生 `AGENTS.md` Rules（本期未接入 `config.toml` `[[mcp_servers]]`）**：`vibe` 经 `packages/core/src/vibe-home-dir.ts` 按 `$VIBE_HOME`（POSIX 严禁 `~\`、拒绝相对路径/NUL/已存在普通文件/不安全软链）→ 默认 `~/.vibe`（Windows `%USERPROFILE%\.vibe`）解析主目录。全局规则 `vibe-global` 管理 `<vibeHome>/AGENTS.md`（含严格 UTF-8、只读 `0444` 拒写与软链 fail-closed）；因 Mistral Vibe 原生 MCP 使用 `config.toml` `[[mcp_servers]]` 表数组格式且本期未接入，复用 `mcpSupported: false` 诚实声明不支持，不注册伪造 MCP 预设，CLI `agent configure --mcp-path` 自动拒配。
- **DevEco Code 原生 `AGENTS.md` Rules 与 OpenCode 兼容 `deveco.json` MCP 目标**：`deveco`（`target: "deveco"`，`presetId: "deveco"`）经 `packages/core/src/deveco-config-dir.ts` 按 `$DEVECO_CONFIG_DIR` → `$XDG_CONFIG_HOME/deveco` → 默认 `~/.config/deveco`（Windows `%USERPROFILE%\.config\deveco`）解析配置根（全链路函数回调防 `$&`、POSIX 禁 `~\`、Win 强制盘符/UNC、拒绝相对路径/NUL/普通文件/不安全软链）。全局规则 `deveco-global` 管理 `<devecoDir>/AGENTS.md`（含严格 UTF-8、只读 `0444` 拒写与软链 fail-closed）。MCP 目标通过 `packages/core/src/mcp-deveco-json.ts` 完整复用 OpenCode `toOpenCodeMcpEntry` 与 JSONC 解析器无损读写 `<devecoDir>/deveco.json` 顶层 `"mcp"` 映射（`stdio`→`local`、`streamable-http`/`sse`→`remote`），保留 `$schema`/`provider`/`model`/`small_model` 等顶层旁项、同级用户服务、UTF-8 BOM 与条目扩展字段，两轮 `pause → resume` 经 `mcp_secrets` AES-256-GCM 加密保管（SQLite/IPC/CLI/预览零明文），桌面粘贴导入与 CLI 文件导入语义完全统一，坏 JSON、非法 UTF-8、只读 `0444` 与软链均 fail-closed。
- **StepCode 原生 `<agentDir>/AGENTS.md` Rules 与 `AGENTS.override.md` 覆盖提醒（无用户级全局 MCP）**：`stepcode` 经 `packages/core/src/stepcode-paths.ts` 按 `$STEP_CODING_AGENT_DIR`（严格绝对路径，`configDir = dirname(...)`、`agentDir = ...`）→ `$STEPCODE_CONFIG_DIR`（严格绝对路径或无 `..` 穿越的安全相对目录名拼于主目录下，`agentDir = <configDir>/agent`）→ 默认 `~/.stepcode`（Windows `%USERPROFILE%\.stepcode`）解析配置根与规则目录。全局规则 `stepcode-global` 管理 `<agentDir>/AGENTS.md`（含严格 UTF-8、只读 `0444` 拒写与软链 fail-closed），并复用了与 Codex / Pi 相同的 `globalRuleOverrideFile: "AGENTS.override.md"` 只读覆写检测提醒；基于 `stepfun-ai/Step-Code 3ba89e0c` 实证无用户级 MCP 文件，严格声明 `mcpSupported: false`，不注册伪造 MCP 预设，CLI `agent configure stepcode --mcp-path` 自动拒配。
- **PI-Desktop 共享 `~/.pi/agent/AGENTS.md` Rules 与目录型 `servers/<id>.json` MCP 目标**：`pi-desktop`（`target: "pi-desktop"`，`presetId: "pi-desktop"`）经 `packages/core/src/pi-desktop-paths.ts` 按 `$PI_DESKTOP_AGENTS_DIR` → `~/.agents`（Windows `%USERPROFILE%\.agents`）解析 Agents 根目录。全局规则 `pi-desktop-global` 固定指向 `~/.pi/agent/AGENTS.md`（与 Pi 共享，不受 `PI_CODING_AGENT_DIR` 影响；若 `~/.pi/agent/` 已存在用户自建 `CLAUDE.md` 且无 `AGENTS.md`，新建 `AGENTS.md` 会被 Pi 优先加载）。目录型 MCP 通过 `packages/core/src/mcp-pi-desktop-dir.ts` 与 `packages/core/src/mcp-pi-desktop-ops.ts` 严格读写 `<agentsDir>/servers/<id>.json`（每服务独立文件，支持 `stdio` 与 `streamable-http`→`http`，严格校验服务名 `^[A-Za-z][A-Za-z0-9_-]{0,63}$` 防目录穿越、拒认原生不支持的 SSE，无损保留同目录非受管服务文件及 `label`/`description`/`timeoutSeconds`/自定义扩展字段），两轮 `pause → resume` 经 `mcp_secrets` AES-256-GCM 加密保管（SQLite/IPC/CLI/预览零明文），桌面单文件粘贴与 CLI 目录/文件导入语义统一，坏 JSON、非法 UTF-8、只读 `0444` 文件/目录与软链均 fail-closed 且原子回滚。

### 3.1.1 多平台 Rules 来源兼容性矩阵（GH `#197`）

用户级多文件作用域目录（`packages/core/src/scoped-rules-registry.ts`）与项目级白名单扫描/批量纳管（`packages/core/src/project-rules-scanner.ts`）均遵循严格白名单、只读发现、零静默覆写与软链/严格 UTF-8 fail-closed 约束：

| 平台 | 作用域 | 路径模式 | 支持扩展名 / 格式 | 当前状态 | 去重与特殊语义 |
| --- | --- | --- | --- | --- | --- |
| Claude Code (`claude`) | 用户级多文件 | `~/.claude/rules/**/*.md` | `.md` | 已支持 | ID 保持 `custom:claude-rule:<base64url>`（100% 向后兼容存量 DB 与 `claude-scoped-<hash>` 存储目录） |
| Grok Build (Cursor) (`cursor`) | 用户级多文件 | `~/.cursor/rules/**/*.mdc` | `.mdc` | 已支持 | 显式跳过 `prompthub.mdc`（归 `cursor-global` 管理）；用户自建 `.mdc`（含 `globs`/`description`/`alwaysApply: false` 或纯正文）原样保留，绝不强行注入 `alwaysApply: true` |
| Kilo Code (`kilo`) | 用户级多文件 | `~/.kilo/rules/**/*.md` | `.md` | 已支持 | 显式跳过 `global.md`（归 `kilo-global` 管理） |
| Cline (`cline`) | 用户级多文件 | `~/.cline/data/settings/rules/**/*.md` | `.md` | 已支持 | 显式跳过 `AGENTS.md`（归 `cline-global` 管理）；按 `clineAgentDefinition` 实际全局规则目录定义 |
| Claude Code (`claude`) | 项目级白名单 | `CLAUDE.md`、`.claude/rules/**/*.md` | `.md` (`md`) | 已支持 | 按相对路径记录 `canonicalFileName`（如 `.claude/rules/backend/api.md`），命中全局路径时标为 `global-conflict` 并拒绝重复纳管 |
| Grok Build (Cursor) (`cursor`) | 项目级白名单 | `.cursor/rules/**/*.mdc`、`.cursorrules` | `.mdc` (`mdc`)、无后缀 (`cursorrules`) | 已支持 | 项目扫描纳管的 `.mdc` 原样保留原有 frontmatter/纯正文语义；手工 `createProjectRule({ kind: "cursor" })` 保持既有 `prompthub.mdc` 自动补头契约；Grok Build 桌面端沿用 `.cursor/`（`.grok/rules/*.md` 属独立 `grok` TUI 范围，暂不混入 `cursor`） |
| Devin Desktop (Windsurf) (`windsurf`) | 项目级白名单 | `.devin/rules/**/*.md`、`.windsurf/rules/**/*.md`、`.windsurfrules` | `.md` (`md`)、无后缀 (`windsurfrules`) | 已支持 | 首选 `.devin/rules/**/*.md`，同时向下兼容 `.windsurf/rules/**/*.md` 与根级 `.windsurfrules`；递归扫描子目录，仅读入托管副本不改写原文件 |
| Cline (`cline`) | 项目级白名单 | `.clinerules`（常规文件）、`.clinerules/**/*.md`（目录） | 无后缀 / `.md` (`md`) | 已支持 | 自动区分常规单文件与规则目录；软链均 fail-closed 拦截 |
| Kilo Code (`kilo`) | 项目级白名单 | `.kilocode/rules/**/*.md` | `.md` (`md`) | 已支持 | 递归扫描子目录，只读入库 |
| GitHub Copilot (`copilot`) | 项目级白名单 | `<project>/.github/copilot-instructions.md`、`<project>/.github/instructions/**/*.instructions.md` | `.md` (`md`)、`.instructions.md` (`instructions-md`) | 已支持 | `<project>/.github/instructions/` 下严格仅匹配 `.instructions.md` 后缀 |
| 通用工作区 (`workspace`) | 项目级白名单 | `AGENTS.md` | `.md` (`md`) | 已支持 | 与既有 `createProjectRule({ kind: "workspace" })` 共享去重判定 |
| Roo Code (`roo`) | 项目级 | `.roo/rules/` | `.md` | 暂不支持 | 当前内置平台不含 `roo`，本期不伪造空壳 `platformId`，待正式接入平台定义后再纳入白名单 |

**统一安全与重扫约束**：
- **严格排除非白名单目录**：项目扫描仅访问上述白名单路径，绝不扫描 `<project>/docs/rules/`、`<project>/rules/`、`node_modules/`、`.git/` 或未声明目录。
- **只读与软链/越界 fail-closed**：发现与扫描阶段绝不自动建目录或改写磁盘文件；全链路拒绝目录/文件软链，使用 `realpathSync` 校验物理路径未逃逸根目录，递归深度上限 `16`、候选上限 `500`。
- **严格 UTF-8 与全局冲突拦截**：纳管与读取对非法 UTF-8 字节立即 fail-closed 拒读；当项目根落在用户主目录导致候选与任意全局规则（含用户级多文件作用域规则）同路径时，扫描标注 `global-conflict` 且批量纳管拒绝重复纳管；同路径已纳管项目规则以及同一导入批次内指向同一物理文件（基于 `dev:ino` 与规范路径 `pathsEqual`）的别名路径（如大小写不敏感卷上的 `Team.mdc` 与 `team.mdc`）均自动去重归入 `skipped`，不产生重复项目记录与重复历史。
- **桌面端与 CLI 保存冲突保护与共享平台别名检索**：`saveRuleContent` 支持可选 `rejectOutOfSync` 保护开关，覆盖全部规则载体（普通 Markdown/文本、Cursor `.mdc`、JSON 字段全局规则、Alma `USER.md` 受管块以及首次保存但磁盘已存在非空手工文件的边界），并在 `RuleOutOfSyncError` 上附带最新磁盘 `targetContent` 与只读描述符；命中外部改动冲突时绝不写入新托管版本或触碰磁盘文件，软链/非 UTF-8/损坏 JSON/残缺 Alma 标记仍保持 fail-closed 拒写。桌面端 `rules:save` IPC 默认启用 `rejectOutOfSync: true`（校验 `ruleId`、`content` 与 `{ forceOverwrite?: boolean }`），命中冲突时返回结构化 `RuleSaveConflictResult`（`conflict: true`、`code: "RULE_OUT_OF_SYNC"`、`syncStatus: "out-of-sync"`、`targetContent`）；渲染层常规保存（含历史版本恢复到草稿后的保存、AI 改写后的保存与首次新建）命中冲突时完整保留 `draftContent`、同步刷新最新磁盘内容并拉起 `RuleConflictModal` 对比「当前待保存编辑（草稿）」与「外部磁盘最新内容」，提供「覆盖外部文件（保存我的修改）」「放弃草稿并采用磁盘最新内容」「取消（保留草稿）」三选一。CLI `prompthub rules save` 同样默认开启该保护，以退出码 `4`（`CONFLICT`）拒绝静默覆盖，仅在显式传入 `--force` 时覆盖写回。CLI `rules list --search` / `rules read` / `rules save` 与桌面端 Rules 搜索统一复用 `getPlatformSearchTerms(platformId)` 将当前平台名称及历史别名纳入匹配（不篡改旧库项目规则原名），且在双品牌入口并存命中歧义查询（如 `Grok Build`）时以退出码 `4`（`CONFLICT`）拦截并列出候选 ID。
- **删除/改名重扫语义**：磁盘文件删除或改名后，既有已纳管记录刷新保持 `target-missing`（可由 `removeMissingProjectRules` 清理），新路径在下次 `rules:scanProject` / `prompthub rules scan-project` 中以 `new` 暴露，不留幽灵候选。

### 3.2 MCP 贴址即装、真实协议握手、全局暂停与版本历史

- **任意地址贴址即装**：`mcp-address-resolver.ts` 支持解析公开 GitHub（含 `/tree/` 与 `#subdirectory=`）、npm 与 PyPI 地址，通过 HTTPS 安全边界（拒私网与路径穿越）读取包清单与 README，自动推断启动草稿、标注敏感环境变量并生成静态安全摘要；经 `mcp:resolveAddress` / `mcp:installResolved` 暴露至桌面端。
- **真实 MCP 协议握手探活**：`mcp-handshake.ts` 与 `mcp:probeHandshake` 对 `stdio` 临时拉起进程发送 JSON-RPC 2.0 `initialize` + `tools/list`（含严格超时与 `SIGTERM`/`SIGKILL` 子进程回收），对 `streamable-http`/`sse` 发起远端握手并识别 HTTP 401/403 + `WWW-Authenticate` OAuth 鉴权需求，无需内置代理网关。
- **全局暂停/恢复与外部同名冲突保护（SQLite schema v10 `mcp-server-paused-v10`）**：`mcp:setPaused` 持久化 `mcp_servers.paused` 标记并支持可选 `{ forceBindingIds?: string[] }`；暂停撤回前统一按 `McpTargetBinding.entryDigests`（无基线的历史旧绑定按当前预期投影摘要）校验磁盘条目，若外部已修改或同名键值为非对象等不可比较形态且未显式强制覆盖，则原样保护目标文件与加密暂停扩展字段并返回 `action: "conflict"`（`conflictKind: "external-modified"`）；恢复重投前移除无条件强制覆盖，若目标中存在内容不一致或不可比较的同名条目且未显式强制覆盖则返回 `action: "conflict"`（`conflictKind: "external-added"` / `"external-modified"`），与预期一致且无待合回扩展字段时仅刷新绑定摘要而不重写磁盘文件（保留 BOM 与 JSONC 注释）。当零目标完成切换且存在冲突或失败时保持原 `paused` 状态（避免全冲突或全失败时错误翻转状态或卡死），桌面端命中冲突时复用确认弹窗提供「保留外部配置（跳过冲突目标）」与「覆盖冲突目标」二选一确认，并按实际结果状态准确区分全部失败、全部保留、部分失败与混合（成功/保留/失败）提示。
- MCP 修改通过 SQLite `mcp-version-history.ts` 记录版本快照，支持在 `McpVersionHistoryModal.tsx` 中预览与回滚；向各 Agent 投影配置（`mcp-target-projection.ts`）时保留原生非 PromptHub 字段与 OAuth 脱敏边界，防止清除用户手动配置的其他 MCP 条目。

---

## 4. 重要约束与故障语义

- **失败不误报成功**：外部规则文件写入或部署失败时停留在明确错误状态，不得弹出成功 Toast 或误标为已同步。
- **目标路径校验**：项目规则名称与 `rootPath` 拒绝空白、超长与控制字符（含 NUL/换行），防止在后续外部写入链路产生不可用路径。
- **无密钥免加密门禁**：更新不含敏感凭据的 MCP Server 配置时，不得阻塞在设备加密密钥库（`mcp-resource-secret-store.ts`）解锁门禁上。

---

## 5. 定向验证命令

```bash
pnpm typecheck && pnpm typecheck:tests && pnpm typecheck:cli

# Rules 单元、组件与集成回归
pnpm --dir apps/desktop exec vitest run \
  tests/unit/main/rules-workspace.test.ts \
  tests/unit/components/rules-manager.test.tsx \
  tests/unit/components/agent-rules-workspace.test.tsx \
  tests/integration/release-acceptance-agents-assets-rules.test.ts \
  tests/integration/release-acceptance-agents-assets-rule-aliases.test.ts

# Core MCP 与 CLI 分发校验
pnpm --dir packages/core exec vitest run \
  tests/canonical-mcp-library.test.ts \
  tests/mcp-distribution-upgrades.test.ts
pnpm --dir apps/cli exec vitest run tests/agent-root-distribution.test.ts
```
