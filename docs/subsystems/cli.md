# CLI 与 Agent 管理（CLI & Agent Management）

本子系统提供独立命令行工具 `prompthub`（npm 包名 `prompthub-cli`），以及跨 Desktop / CLI 共享的 AI Agent 注册表、根目录发现、设置持久化与资产汇总能力。

---

## 1. 职责与边界

- **共享核心业务逻辑**：`apps/cli` 仅作薄入口壳，全部命令解析与业务执行复用 `packages/core/src/cli/*` 与 `@prompthub/db`，确保 CLI 与 Desktop 面向同一套本地数据目录与 SQLite 契约。
- **多 Agent 统一模型**：通过 `packages/shared/constants/agent-definitions/*` 统一声明受支持的内置 Agent（Claude Code、Codex、Grok Build (Cursor)、Devin Desktop (Windsurf)、Devin CLI、Antigravity、Antigravity CLI、Gemini、OpenCode、Kimi、Kiro、Grok Build CLI、Cherry Studio 等）及其规则、Skill、MCP、Plugin 目标路径规则；`cursor` / `windsurf` / `devin` / `grok` 保持原内部 ID 零破坏兼容，在 macOS 探测路径中将新版 `.app` 置于旧路径之前，并通过共享 `searchAliases` / `getPlatformSearchTerms` 统一支撑新旧品牌名检索；当 `agent get` 或 `rules save` 等命令传入具歧义查询（如 `Grok Build`）同时命中多个平台/规则时，统一以退出码 `4`（`CONFLICT`）拒绝并列出候选 ID，避免误写目标。
- **非破坏式探测**：未安装的 Agent 不执行外部 CLI 探测或额度查询，空平台根目录不隐式物化托管配置或全局规则文件。

---

## 2. 核心源码路径与关键符号

| 层级 | 源码路径 | 关键职责与符号 |
| --- | --- | --- |
| CLI 入口与版本 | `apps/cli/src/index.ts`、`packages/core/src/cli/run.ts`、`packages/core/src/cli/types.ts` | 可执行入口、命令分发与 `CLI_VERSION` 运行时版本常量 |
| Prompt 命令 | `packages/core/src/cli/prompt-command.ts`、`packages/core/src/cli/prompt-store-command.ts`、`packages/core/src/cli/prompt-utils.ts` | `prompt` 增删改查、中文标题前缀检索、标签筛选、变量渲染复制、版本 diff 与回滚，以及 `prompt store search\|show\|install` 官方精选与社区公开商店命令（含导入溯源与匿名设备哈希） |
| 资产命令 | `packages/core/src/cli/skill-command.ts`、`packages/core/src/cli/skill-npx-command.ts`、`packages/core/src/cli/rules-command.ts`、`packages/core/src/cli/mcp-command.ts`、`packages/core/src/cli/mcp-version-command.ts`、`packages/core/src/cli/plugin-command.ts` | Skill（含 `npx skills` 双向导入/导出）、Rules、MCP（含版本历史）与 Plugin 命令行管理 |
| 本地只读 MCP 服务 | `packages/core/src/cli/serve-mcp-command.ts`、`packages/core/src/cli/serve-mcp-protocol.ts`、`packages/core/src/cli/serve-mcp-store.ts` | `prompthub serve-mcp` 零外部依赖 JSON-RPC 2.0 over stdio 只读 MCP Server、4 只读工具与 `prompts/list\|get`、私密目录子树强隔离及短生命周期只读 SQLite 访问 |
| 社区投稿命令 | `packages/core/src/cli/share-command.ts`、`packages/core/src/cli/share-assets.ts`、`packages/core/src/community-share/snapshot-builder.ts`、`packages/core/src/community-share/standalone-assets.ts`、`packages/core/src/community-share/store-lock.ts` | `prompthub share` 全 5 类资产一条命令快速投稿与 `list` / `update` / `remove` 管理（共享脱敏快照、直投资产解析、跨进程资产/台账互斥锁与 `secrets/community-shares.json` 双向台账） |
| Agent 与环境命令 | `packages/core/src/cli/agent-command.ts`、`packages/core/src/cli/agent-assets.ts`、`packages/core/src/cli/doctor-command.ts`、`packages/core/src/cli/workspace-command.ts`、`packages/core/src/cli/sync-command.ts` | Agent 列表/配置、健康检查（`doctor`）、工作区导入导出与同步命令 |
| Agent 注册表 | `packages/shared/constants/platforms.ts`、`packages/shared/constants/agent-definitions/index.ts`、`packages/shared/constants/agent-platform-capabilities.ts` | 平台 ID、全局规则文件、Skill/MCP/Plugin 支持能力矩阵 |
| Core Agent 管理 | `packages/core/src/agent-management/agent-inventory.ts`、`packages/core/src/agent-management/agent-root-config.ts`、`packages/core/src/agent-management/agent-settings-repository.ts`、`packages/core/src/agent-management/agent-provider-profile-service.ts` | Agent 发现、自定义根目录解析、4 项设置键读写与供应商配置档案 |
| 历史设置迁移 | `packages/core/src/migrations/agent-settings-v1.ts`、`packages/core/src/migrations/legacy-custom-agents.ts` | v0.5.2 自定义扫描根目录兼容转换与旧字段一次性升级 |
| Desktop CLI 安装 | `apps/desktop/src/main/services/cli-install-source.ts`、`apps/desktop/src/main/services/cli-installer.ts`、`apps/desktop/src/main/ipc/cli.ipc.ts`、`apps/desktop/src/preload/api/cli.ts` | Desktop 内多线路解析已发布 CLI 安装源（R2 镜像/GitHub 最新重定向/Releases API/随包稳定版保底）并安装/检测全局 `prompthub` CLI 可执行入口 |

---

## 3. 状态流转与核心契约

### 3.1 数据目录与退出码约定

- CLI 通过 `--data-dir` 或默认平台应用数据目录绑定单一 PromptHub 根目录，并与 Desktop 共用 `data/prompthub.db` 与资产目录。
- 所有命令支持结构化输出（如 `--json`）与明确的用法错误返回码（如缺少必填参数、互斥参数同时传入时非零退出，不写入脏数据）。

### 3.2 Agent 设置持久化与历史迁移

- Desktop 与 CLI 将 Agent 相关设置持久化在 SQLite 四个键中：`builtinAgentOverrides`、`customAgents`、`disabledPlatformIds`、`skillPlatformOrder`（通过 `agent-settings-repository.ts` 读写）。
- 升级或导入旧备份中的 `customSkillScanPaths`、`customPlatformRootPaths`、`customAgentRootPaths` 等历史字段时，统一经 `legacy-custom-agents.ts` 与 `agent-settings-v1.ts` 解析，保留顺序且不丢弃冲突或未识别的旧数据。
- Antigravity 桌面端与 Antigravity CLI 作为独立平台身份区分（`antigravity` 根目录 `~/.gemini/config` vs `antigravity-cli` 根目录 `~/.gemini/antigravity-cli`），CLI 专属 `settings.json` 与会话 transcripts 保留在 `~/.gemini/antigravity-cli`，两者共享用户级 `~/.gemini/config/{skills,mcp_config.json,plugins,GEMINI.md}`（全局规则由单一 `antigravity-global` 记录管理，与 Gemini CLI 的 `~/.gemini/GEMINI.md` 严格隔离）。
- WorkBuddy 家族按发行版区分国内版（`workbuddy`，`$WORKBUDDY_CONFIG_DIR` / `~/.workbuddy`，macOS bundle `com.tencent.workbuddy.mac`）与国际版（`workbuddy-ai`，`~/.workbuddy-ai`，macOS bundle `com.workbuddy.workbuddy-ai`）：macOS 安装探测校验 `.app` 的 `Contents/Info.plist` `CFBundleIdentifier` 以避免卸载残留目录误报；全局指令通过 JSON 字段同步（`app/app-config.json` 的 `personalization.customPrompt`）无损保留应用其余键并在损坏 JSON 或非字符串字段时 fail-closed 拒绝覆写。
- CodeBuddy（`codebuddy`）配置根目录按 `$WORKBUDDY_CONFIG_DIR` → `$CODEBUDDY_CONFIG_DIR` → 默认 `~/.codebuddy`（Windows `%USERPROFILE%\.codebuddy`）优先级解析（兼容保留单变量 `rootEnvironmentVariable: "CODEBUDDY_CONFIG_DIR"` 声明）：空串/纯空白、含控制字符、非法相对路径及命中不安全软链的高优先级候选均自动跳过并安全降级至下一候选；Skills、全局规则（`CODEBUDDY.md`）、用户级 MCP 多路径发现（`.mcp.json` → `mcp.json` → `.codebuddy.json`）、Agent 探测与配置备份白名单统一复用 `resolvePlatformEnvironmentRootDir` 保持单一路径口径。
- Qoder 按发行版区分国际版（`qoder`，`$QODER_CONFIG_DIR` / `~/.qoder`，CLI `qodercli`）与国内版（`qoder-cn`，`$QODERCN_CONFIG_DIR` / `~/.qoder-cn`，CLI `qoderclicn`）：两者根目录、环境变量、Skills、MCP（`settings.json`）、会话记录与全局规则（默认 `AGENTS.md`，支持安全读取 `settings.json` 的 `context.fileName`）彼此独立；`cli-only` 诚实探测与空目录防误报由桌面端探测链路提供，CLI 轻量盘点沿用目录存在性扫描基线。
- 深度 Provider / 模型配置与配额（Usage）能力按单平台定义文件的 `capabilities.{providerModel,usage}.enabled` 统一门控：当前已启用并经适配验证的 `providerModel` 平台包括 `claude`、`codex`、`opencode`、`pi`、`antigravity-cli`（`model-config-only`）、`gemini`、`qwen`、`kimi`、`grok` 与 `copilot`（`model-config-only`）；已启用的 `usage` 平台包括 `claude`、`codex`、`kimi`、`antigravity`、`gemini`、`grok` 与 `copilot`（其中桌面端 `agent-provider-runtime.ts` 为完整 Provider 平台挂载专属读写与探活适配器，为 `antigravity-cli` 与 `copilot` 挂载通用模型配置适配器并在表单中收起不适用的 Endpoint 与密钥输入）。
- Claude Desktop（`claude-desktop`）作为独立内置 Agent 与 Claude Code（`claude`）彻底解耦：拥有独立根目录（macOS `~/Library/Application Support/Claude`、Windows `%APPDATA%\Claude`、Linux `~/.config/Claude`）、独立 MCP 预设归属（`claude_desktop_config.json`）与 Cowork 多账号 copy 模式 Skills 支持（Desktop 通用扫描、Agent 专页与 CLI 默认 `skill scan` 统一仅发现已初始化账号内合法非软链技能）；防误报 `.app` Bundle ID / 实质配置探测由桌面端探测链路提供，CLI 轻量盘点沿用目录存在性扫描基线；无文件级 Rules、开放 Provider/Model 或 Sessions/Usage 适配器，均按真实能力诚实声明。
- Zed（`zed`）作为独立内置 Agent 接入：根目录为 macOS `~/.config/zed`、Windows `%APPDATA%\Zed`、Linux `$XDG_CONFIG_HOME/zed`（缺失或命中软链回退 `~/.config/zed`），核心能力为 `settings.json` JSONC `context_servers` 原生 MCP；Zed 无本地文件级 Skills 目录（`skillsSupported: false`，Desktop/CLI Skills 扫描与分发均优雅跳过/拒绝不触盘）、无单文件全局 Rules，且 API Key 存系统钥匙串，均诚实声明 `unsupported` 不造假壳；防误报 macOS `dev.zed.Zed` `.app` / 真实 `zed` CLI（`cli-only`）/ 非软链 `settings.json` 探测由桌面端探测链路提供，CLI 轻量盘点沿用目录存在性基线。
- Grok App（`grok-app`）作为独立内置 Agent 与 Grok Build CLI（`grok`，`~/.grok`）彻底解耦：根目录指向独立模式 `agent-home`（macOS `~/Library/Application Support/com.grokapp.grok-app/agent-home`、Windows `%APPDATA%\grokapp\grok-app\data\agent-home`、Linux `~/.local/share/grok-app/agent-home`，支持经全祖先/末级软链校验的 `$GROK_APP_HOME/agent-home` 覆盖），独立管理 `skills/`、`AGENTS.md`（`grok-app-global`）与 `config.toml`（TOML `[mcp_servers.<name>]`）；不复用 `grok` CLI 的 Provider/Sessions/Usage 适配器（避免改写 `[models].default` 挤掉 App 登录态）；防误报 macOS `com.grokapp.grok-app` `.app` / 非软链可执行文件 / 实质 `agent-home` 配置探测由桌面端探测链路提供，CLI `agent` / `rules` / `mcp` / `skill` 均准确识别并独立操作 `grok-app`。
- Block Goose（`goose`）作为独立内置 Agent 接入：根目录为 macOS `~/.config/goose`、Windows `%APPDATA%\Block\goose\config`、Linux `$XDG_CONFIG_HOME/goose`（缺失或命中软链回退 `~/.config/goose`），完整支持 `<rootDir>/skills` Skills、`<rootDir>/.goosehints` 全局规则（`goose-global`）与 `<rootDir>/config.yaml` YAML `extensions:` MCP；Provider/Sessions/Usage 诚实保持 `planned`/`unsupported` 不造空壳；桌面端探测链路核验 macOS `com.electron.goose` `.app`、非软链 `config.yaml`/`.goosehints`/实质 `skills/` 以及经 `verifyGooseExecutableIdentity` 排除 Go `pressly/goose` 数据库迁移工具后的真实 Block Goose CLI（`cli-only`），拒绝空目录、软链与 Go 迁移工具误报；CLI `agent` / `rules` / `mcp` / `skill` 全链路一致操作 `goose`。
- Devin CLI（`devin`）作为独立内置 Agent 接入：根目录为 macOS `~/.config/devin`、Windows `%APPDATA%\devin`、Linux `$XDG_CONFIG_HOME/devin`（缺失或命中软链回退 `~/.config/devin`），完整支持 `<rootDir>/skills` Skills、`<rootDir>/AGENTS.md`（无 `AGENTS.md` 时平滑兼容已有非软链 `AGENT.md`）全局规则（`devin-global`）与 `<rootDir>/mcp_config.json` JSON `mcpServers` MCP（`stdio` / `http` / `sse`）；Provider/Sessions/Usage 诚实保持 `planned`/`unsupported` 不造空壳；桌面端探测链路核验非软链 `config.json`/`mcp_config.json`/`AGENTS.md`/`AGENT.md`/实质 `skills/` 判 `installed`，仅 `devin` CLI 可解析判 `cli-only`，拒绝空目录与软链误报；CLI `agent` / `rules` / `mcp` / `skill` 全链路一致操作 `devin`。
- Factory Droid（`droid`）作为独立内置 Agent 接入：三平台默认根目录 `~/.factory`（Windows `%USERPROFILE%\.factory`），支持经软链校验的 `$FACTORY_HOME_OVERRIDE/.factory` 环境变量覆盖并在命中软链时回退默认 `~/.factory`，完整支持 `<rootDir>/skills` Skills、`<rootDir>/AGENTS.md` 全局规则（`droid-global`）与 `<rootDir>/mcp.json` JSON `mcpServers` MCP（`type: "stdio" | "http" | "sse"`）；Provider/Sessions/Usage 诚实保持 `planned`/`unsupported` 不造空壳；桌面端探测链路核验非软链 `settings.json`/`mcp.json`/`AGENTS.md`/实质 `skills/` 判 `installed`，仅 `droid` CLI 可解析判 `cli-only`，拒绝空目录与软链误报；CLI `agent` / `rules` / `mcp` / `skill` 全链路一致操作 `droid`。
- Alma（`alma`）作为独立内置 Agent 接入（内置 Agent 计数达到 48）：三平台资产根目录统一为 `~/.config/alma`（Windows `%USERPROFILE%\.config\alma`），完整支持 `<rootDir>/skills` Skills、`<rootDir>/USER.md` Profile 保护型全局规则（`alma-global`，仅管理末尾受管标记块以完整保留顶部 YAML frontmatter 与用户 Profile）与 `<rootDir>/mcp.json` JSON `mcpServers` MCP（`fmtAlma` 三传输）；Provider/Sessions/Usage 与运行时 HTTP Secrets API 诚实保持 `planned`/`unsupported` 不造空壳；桌面端探测链路（`apps/desktop/src/main/services/alma-platform-detection.ts`）核验 macOS `com.yetone.alma` `.app`、Windows/Linux 启动路径、非软链 `mcp.json`/`USER.md`/实质 `skills/` 与数据目录 `chat_threads.db` 判 `installed`，仅 Linux 上 `alma-server` 可解析判 `cli-only`，拒绝空目录、残留缓存目录与软链误报；CLI `agent` / `rules` / `mcp` / `skill` 全链路一致操作 `alma`。
- Charmbracelet Crush（`crush`）作为独立内置 Agent 接入（内置 Agent 计数达到 49）：macOS/Linux 根目录为 `$XDG_CONFIG_HOME/crush`（默认 `~/.config/crush`，支持软链校验回退），Windows 上 `crush.json` 与 `skills/` 位于 `%LOCALAPPDATA%\crush`（且 `win32` 强制 `copy-only` 规避 NTFS junction 不可见问题），全局规则 `crush-global`（`CRUSH.md`）位于 `$XDG_CONFIG_HOME/crush/CRUSH.md`（Windows 默认 `%USERPROFILE%\.config\crush\CRUSH.md`）；原生 MCP 通过 `packages/core/src/mcp-crush-json.ts` 无损读写 `<rootDir>/crush.json` 顶层 `"mcp"`（`type: "stdio" | "http" | "sse"`，`disabled`/`timeout`/`disabled_tools` 与扩展字段加密暂停恢复）；Provider/Sessions/Usage 诚实保持 `planned`/`unsupported` 不造空壳；桌面端探测链路（`apps/desktop/src/main/services/crush-platform-detection.ts`）核验非软链 `crush.json`/`CRUSH.md`/实质 `skills/` 与 POSIX 数据目录 `crush.json` 判 `installed`，仅非软链、非空、具可执行权限的 `crush` CLI 判 `cli-only`，拒绝空目录、仅缓存/日志、`.DS_Store`、软链与不可执行 0644 文件误报；CLI `agent` / `rules` / `mcp` / `skill` 全链路一致操作 `crush`。
- MiniMax Code（`minimax-code`）作为独立内置 Agent 接入：经 `packages/core/src/minimax-data-dir.ts` 按 `$MINIMAX_DATA_DIR` → `$MAVIS_DATA_DIR` → MiniMax Code Desktop 迁移目录（CN/Global electron-store `config.localRuntimeDataParentDir` + `/.minimax`）→ 默认 `~/.minimax`（Windows `%USERPROFILE%\.minimax`）统一解析数据根目录（全链路拒绝相对路径、NUL 与不安全软链），完整支持 `<dataDir>/skills` Skills、`<dataDir>/mcp.json` 用户级全局 MCP（`@minimax-ai/code 0.8.8` `mcpServers` 契约，无损保留桌面端 `enabled`/`configured`/`builtin` 并对 `${NAME}` 环境变量引用 fail-closed 拒写）与 `<dataDir>/AGENTS.md` 全局规则（`minimax-code-global`），Provider/Sessions/Usage 诚实保持 `planned`/`unsupported`；桌面端探测链路（`apps/desktop/src/main/services/minimax-code-platform-detection.ts`）核验 macOS `MiniMax Code.app`（`com.minimax.agent.cn` / `com.minimax.agent` 非软链包）、Windows `MiniMax Code.exe` 及非软链 `config.yaml`/`mcp.json`/`AGENTS.md`/实质 `skills/` 判 `installed`，仅非软链非空具可执行权限的 `mcode` CLI 判 `cli-only`，拒绝空目录、残留缓存、软链、相对路径环境变量与不可执行 0644 文件误报；CLI `agent` / `mcp` / `rules` / `skill` 全链路一致操作 `minimax-code`。
- Mistral Vibe（`vibe`）作为独立内置 Agent 接入（内置 Agent 计数达到 51）：经 `packages/core/src/vibe-home-dir.ts` 按 `$VIBE_HOME`（按平台区分波浪号展开——POSIX 严禁 `~\`、全链路拒绝相对路径、NUL、已存在普通文件与不安全软链）→ 默认 `~/.vibe`（Windows `%USERPROFILE%\.vibe`）统一解析主目录，完整支持 `<vibeHome>/skills` Skills 与 `<vibeHome>/AGENTS.md` 全局规则（`vibe-global`）；因 Mistral Vibe 原生 MCP 位于 `config.toml` `[[mcp_servers]]` 表数组且本期未接入，严格复用 `mcpSupported: false` 诚实声明不支持（不造假 MCP 预设、CLI `agent configure --mcp-path` 自动拒配），Provider/Sessions/Usage 诚实保持 `planned`/`unsupported`；桌面端探测链路（`apps/desktop/src/main/services/vibe-platform-detection.ts`）核验 macOS `Vibe.app`（非软链包 + 非软链 `Info.plist` + Bundle ID `ai.mistral.lechat.desktop`）、Windows `%LOCALAPPDATA%\Programs\le-chat-desktop\Vibe.exe` 及非软链 `config.toml`/`AGENTS.md`/实质 `skills/` 判 `installed`，仅合法可执行且经 `isAvibeBinaryPath` 排除同名 `avibe` 的 `vibe` CLI 判 `cli-only`，拒绝空目录、空 `skills/`、残留缓存、软链 `.app`、错误 Bundle ID、非法 `$VIBE_HOME` 与不可执行 0644/空文件误报；CLI `agent` / `rules` / `skill` 全链路一致操作 `vibe`。
- DevEco Code（`deveco`）作为独立内置 Agent 接入（内置 Agent 计数达到 52）：经 `packages/core/src/deveco-config-dir.ts` 按 `$DEVECO_CONFIG_DIR` → `$XDG_CONFIG_HOME/deveco` → 默认 `~/.config/deveco`（Windows `%USERPROFILE%\.config\deveco`）统一解析配置根目录（函数回调防 `$&` 转义、POSIX 禁 `~\`、Win 强制盘符/UNC、拒绝相对路径/NUL/普通文件/不安全软链），完整支持 `<devecoDir>/skills` Skills、`<devecoDir>/AGENTS.md` 全局规则（`deveco-global`）与 `<devecoDir>/deveco.json` 原生 MCP（经 `packages/core/src/mcp-deveco-json.ts` 复用 OpenCode `local`/`remote` 格式，无损保留顶层旁项、UTF-8 BOM 与条目扩展字段并支持两轮加密暂停/恢复）；Provider/Sessions/Usage 诚实保持 `planned`/`unsupported`；桌面端探测链路（`apps/desktop/src/main/services/deveco-platform-detection.ts`）核验非软链 `deveco.json`/`deveco.jsonc`/`config.json`/`AGENTS.md`/实质 `skills/` 与数据目录 `$XDG_DATA_HOME/deveco/auth.json`（非绝对回退 `~/.local/share/deveco/auth.json`）判 `installed`，仅合法可执行 `deveco` CLI（兼容 Homebrew/`npm -g` 软链，拒绝 0 字节与 `0644`）判 `cli-only`；CLI `agent` / `rules` / `mcp` / `skill` 全链路一致操作 `deveco`。
- StepCode（`stepcode`，阶跃星辰）作为独立内置 Agent 接入（内置 Agent 计数达到 53）：经 `packages/core/src/stepcode-paths.ts` 按 `$STEP_CODING_AGENT_DIR`（严格绝对路径，`configDir = dirname($STEP_CODING_AGENT_DIR)`、`agentDir = $STEP_CODING_AGENT_DIR`）→ `$STEPCODE_CONFIG_DIR`（严格绝对路径或无 `..` 路径穿越的相对目录名拼于主目录下，`agentDir = <configDir>/agent`）→ 默认 `~/.stepcode`（Windows `%USERPROFILE%\.stepcode`）统一解析配置根与规则目录（全链路函数回调防 `$&`、POSIX 禁 `~\`、Win 强制盘符/UNC、拒绝 NUL/普通文件/不安全软链）。基于 `stepfun-ai/Step-Code 3ba89e0c` 实证，全局规则 `stepcode-global` 管理 `<agentDir>/AGENTS.md` 并复用 `globalRuleOverrideFile: "AGENTS.override.md"` 只读覆写提醒，无实证用户级 Skills/MCP 文件故诚实声明 `skillsSupported: false` 与 `mcpSupported: false`（CLI `agent configure stepcode --skills-path` / `--mcp-path` 均以 `UNSUPPORTED_AGENT_OPTION` 退出 2 拒配，不进入 Skills/MCP 目标），原生配置列出 `config.toml`、`models.json`、`agent/AGENTS.md`（存在 `$STEP_CODING_AGENT_DIR` 时自动同步为 `<$STEP_CODING_AGENT_DIR>/AGENTS.md`），CLI 命令为 `step`；桌面端探测链路（`apps/desktop/src/main/services/stepcode-platform-detection.ts`）核验非软链 `config.toml`/`models.json`/`<agentDir>/AGENTS.md`/`<agentDir>/AGENTS.override.md` 判 `installed`，仅 PATH 存在真实非空具可执行权限的 `step` CLI（兼容 Homebrew/`npm -g` 软链，拒绝断链、0 字节与 `0644`；若宿主机安装有同名非 StepCode `step` 工具如 Smallstep CLI 且未初始化配置目录，仅会归入可区分的 `cli-only` 而不会误判 `installed`）判 `cli-only`；CLI `agent` / `rules` 全链路一致操作 `stepcode`。
- PI-Desktop（`pi-desktop`，`vastsa/pi-desktop`）作为独立内置 Agent 接入（内置 Agent 计数达到 54，Wave 5 7 刀收官）：经 `packages/core/src/pi-desktop-paths.ts` 按 `$PI_DESKTOP_AGENTS_DIR`（严格绝对路径、函数回调防 `$&`、POSIX 禁 `~\`、Win 强制盘符/UNC、拦截 `~/../` 穿越/NUL/普通文件/不安全软链）→ 默认 `~/.agents`（Windows `%USERPROFILE%\.agents`）解析 Agents 根目录；Skills 位于 `<agentsDir>/skills`；全局规则 `pi-desktop-global` 固定指向 `~/.pi/agent/AGENTS.md`（Windows `%USERPROFILE%\.pi\agent\AGENTS.md`，与 Pi 共享且不受 `PI_CODING_AGENT_DIR` 影响；若 `~/.pi/agent/` 已存在用户自建 `CLAUDE.md` 且无 `AGENTS.md`，新建 `AGENTS.md` 会被 Pi 优先加载），经 `globalRuleRootDirByOs` / `resolvedGlobalRulePath` / `externalFileOverrides` 保证桌面概览、配置编辑器、Rules 工作台与 CLI `agent get` 100% 统一；原生目录型 MCP 位于 `<agentsDir>/servers/<id>.json`（经 `packages/core/src/mcp-pi-desktop-dir.ts` 与 `mcp-pi-desktop-ops.ts` 支持 `stdio` 与 `streamable-http`→`http`，拒绝 SSE 与非法/穿越服务名，支持两轮加密暂停/恢复与坏 JSON/非 UTF-8/0444/软链 fail-closed）；Provider/Sessions/Usage 诚实保持 `planned`/`unsupported`；桌面端探测链路（`apps/desktop/src/main/services/pi-desktop-platform-detection.ts`）严禁将通用 `~/.agents`、其他助手写入的 `~/.agents/skills` 或 Pi 独有的 `~/.pi/agent/AGENTS.md` 误判为已安装，仅在核验非软链 macOS `PI-Desktop.app`（Bundle ID `net.aiuo.pi-desktop`）、Windows `PI-Desktop.exe`、专属数据目录 `pi.sqlite`（`$PI_DESKTOP_DATA_DIR` → `storage-location.json` → `~/.pi-desktop`）或合法 `<agentsDir>/servers/*.json` 时判 `installed`；CLI `agent` / `rules` / `mcp` / `skill` 全链路一致操作 `pi-desktop`。

### 3.3 Prompt 全文子串检索与 `--` 终结符

- `prompt search` 经 `PromptDB.search` 统一复用 `buildPromptKeywordFilterSql`，覆盖标题、描述、中英系统/用户提示词、备注与 `tags` JSON 元素，支持中日韩任意子串（含句中与结尾）、英文大小写不敏感子串、LIKE 特殊字符安全转义（`%` / `_` / `\`）、空字节拦截、多词跨字段严格 `AND`（支持引号包裹或空格分隔多位置词）以及 `--tags` / `--scope` / `--folder-id` / `--favorite` 等结构化过滤组合。
- 全局选项解析（`run.ts`）与子命令帮助检测（`prompt-command.ts`）遇到首个 `--` 终结符即停止消费其后参数并原样透传；`prompt search` 将 `--` 后的全部字面量与前半段普通位置词按空格合并为多词 `AND` 关键词（例如 `prompthub prompt search -- --full`、`prompthub prompt search --tags 晚班 -- --ar 16:9`），避免以 `--` 开头的关键词被误解析为选项或静默丢失。

### 3.4 `npx skills` 命令行导入与反向导出

- `prompthub skill import-npx [--lock <path>] [--project <dir>] [--strategy skip|overwrite|rename] [--skills <names>] [--include-remote] [--dry-run] [--json]` 复用 Core `npx skills` 引擎，支持受管目录复制导入、三种冲突策略、`--dry-run` 预览与可选安全远端拉取；未传 `--lock` 与 `--project` 时，若当前工作目录存在非软链普通文件 `skills-lock.json` 会自动将其与全局锁一并扫描（Desktop Core API 不隐式读取 `cwd`）。显式传入空 `--skills` 过滤按用法错误退出；当存在失败条目（`summary.failed > 0`）时，先输出完整结构化结果再返回非零退出码。
- `prompthub skill export-npx [--out <path>] [--skill <name>] [--overwrite] [--json]` 将受管 Skill 导出为对齐上游 `vercel-labs/skills` v1 SHA-256 规范的 `skills-lock.json`（排除 `.git`、`node_modules` 与托管元数据，绝不泄露凭据或本机私密路径），显式传入空 `--skill` 过滤按用法错误退出，目标文件已存在且未传 `--overwrite` 时返回冲突退出码。

### 3.5 Desktop 内置 CLI 安装源解析与降级契约

- `apps/desktop/src/main/services/cli-install-source.ts` 解除对匿名 `api.github.com/repos/legeling/PromptHub/releases` 的单点强依赖，按以下顺序解析稳定版 `prompthub-cli-<ver>.tgz`（全链路严格校验官方域名白名单并拦截草稿、预发布与 shell 元字符）：
  1. 当 `release-channels.json` 开启 R2 镜像（`mirrors.cdnMirrorOptIn === true`）且域名匹配白名单时，优先查询 R2 `latest/latest.json` 并指向对应版本归档 `v<ver>/prompthub-cli-<ver>.tgz`；
  2. 轻量查询 `https://github.com/legeling/PromptHub/releases/latest` 重定向并通过 `HEAD` 校验 tarball 存在性，绕开匿名 GitHub API 60 次/小时限流；
  3. 当最新 Release 未附带 CLI 包或重定向受限时，回退查询 GitHub Releases API 检索最近包含 CLI 资产的稳定版；
  4. 若全部在线探测均触发 403 限流、超时或断网，保底返回随应用打包的 `release-channels.json` 中已发布稳定版（`published === true` 且 `>= 0.7.0`）的确定性 tarball 地址，同时标记 `releaseLookupFallback: true` 与分类提示码（不写入 24 小时成功缓存，也不清空 `installSource`）。
- `apps/desktop/src/renderer/components/settings/CLISettings.tsx` 严格分离「本地环境探测失败」与「远端版本检查降级」：当本地已检出 `pnpm`/`npm` 或旧版桌面包装器时，绝不再笼统报「加载 PromptHub CLI 状态失败」，而是展示清晰的 7 语降级提示并保留「使用 pnpm/npm 安装或替换」按钮可点击、手动安装命令始终展示可复制与刷新重试入口；仅在本机确实未检测到 `pnpm`/`npm` 时才禁用一键安装按钮。

### 3.6 Prompt Store 两档筛选口径与社区导入溯源

- `prompthub prompt store search [query] [--type all|text|image|video] [--trust all|curated] [--tag <tag>] [--refresh]`、`show <id>` 与 `install <id> [--locale zh|en] [--folder-id <id>]` 复用 Core `createPromptStoreService`，与桌面端社区商店保持一致的两档主口径：`all`（默认，合并官方精选 `curated` 与社区公开分享 `community-<shareId>`）与 `curated`（仅官方精选）；为不破坏既有脚本，解析器仍向后兼容旧值 `upstream` 与 `unreviewed`，非法 `--trust` 值返回 `USAGE_ERROR`（退出码 `2`）。
- 社区公开条目未经人工审核，帮助文案提醒用户在 `install` 前先使用 `prompthub prompt store show <id>` 核验正文与安全告警。
- `--output table` 视图标题按 `title.zh || title.en || id` 自动回退，并显式输出 `source`（`curated` / `community`）与 `curated`（`yes` / `no`）列；`--json`（默认）继续输出完整 `PromptStoreListResponse` / `PromptStoreEntryDetail` / `PromptStoreInstallResult`，保持向后兼容。
- `install` 接入 `createCommunityShareLocalStore()`（绑定当前 `--data-dir` 下的隔离 `secrets/community-shares.json`，不触碰宿主机真实用户目录）：收藏社区条目 `community-<shareId>` 时自动校验媒体 SHA-256、写入 `source = prompthub-store:community-<shareId>@<version>`（重复安装幂等），同步落盘本地 `imported` 溯源记录与持久化匿名 `deviceId` 派生的 `deviceHash`，与桌面端共享安装记录及社区使用去重统计。

### 3.7 社区分享与一条命令快速投稿（`prompthub share`）

- 顶级资源 `prompthub share` 支持全 5 类资产零必填附加参数直投社区商店（默认 `visibility = public`；协议按显式 `--license` > Skill/Plugin 源包声明的 `MIT|Apache-2.0|CC-BY-4.0|CC0-1.0` > 默认 `CC-BY-4.0` 解析），并配套 3 个管理子命令：
  - `prompthub share prompt <id|标题|关键词>`：复用既有 `prompt` 选择器与 `buildCommunityShareSnapshot`（加载最多 4 张样例图并校验魔数与 2 MiB 上限）。
  - `prompthub share mcp <id|名称>`：经 `sanitizeMcpServerForShare` 自动剥离 `env`/`headers`/`args`/URL 明文密钥转 `${PLACEHOLDER}` 与 `inputSpecs`，绝不在网络请求或输出中泄露真实凭据。
  - `prompthub share rule <id|名称|文件路径>`：同时支持工作区纳管规则与直接传入本地 `.md`/`.mdc` 规则文件路径（经 `standalone-assets.ts` 拒绝符号链接与二进制文件，本地文件以 `file:<绝对路径>` 记入本地台账，桌面端可直接列出、检测变更并更新）。
  - `prompthub share skill <id|名称|本地目录路径>` 与 `prompthub share plugin <id|名称|本地目录路径>`：复用 `packages/core/src/community-share/` 的 `standalone-assets.ts`、`inspectPackageDirectoryForShare`、`parseGitHubRepoForShare` 与 `buildCommunityPackagePublishInput`，自动判定 GitHub 公开源登记或安检后 ZIP 直传，用户无需手工选择模式（直接目录以 `path:<绝对目录>` 记入本地台账，桌面端可直接更新 GitHub 与 ZIP 两种模式）。
  - `prompthub share list [--kind all|prompt|skill|mcp|plugin|rule]`、`prompthub share update <shareId>` 与 `prompthub share remove <shareId>`：读写与桌面端完全共享的 `secrets/community-shares.json`（`0600` 权限，对外输出强制剥离 `manageToken`）；`update` 自动按本地记录重新扫描原资产、保留上次发布或显式清空（`--description ""` / `--tags ""`）后的展示元数据并校验同源后更新版本（仅在旧版记录缺失字段时回退到源资产默认值），桌面端同时基于同源内容摘要实时检测 Rule、Prompt、MCP、Skill 与 Plugin（含 `file:` / `path:` 直投）本地变更漂移；`remove` 校验同源后携带本机 `manageToken` 下架并清理本地记录。
- 可选参数全部可选：`--title`、`--description`、`--author`、`--tags`、`--license`（`MIT|Apache-2.0|CC-BY-4.0|CC0-1.0`）、`--unlisted` / `--public`、`--dry-run`（仅执行脱敏与安全预检并输出摘要，不发网络请求也不写本地台账）与 `--service-url`；`--help`/`-h` 与 `share list` 均不初始化 SQLite、不创建锁目录。
- 并发互斥、本地写盘保障与安全底线：
  - CLI 与桌面端共用同一套跨进程资产锁与台账锁（支持有界递归回收闸门，持锁进程与前序回收进程先后异常中止时仍可复核归属后安全接管，遇活体锁、跨主机锁或畸形锁文件 fail-closed 保留现场）；两端发布路径均在资产锁内二次查重，整份 `secrets/community-shares.json` 的读写修改受台账锁序列化，避免跨端或双进程并发重复公开与覆盖丢失管理记录。
  - 发远端请求前先校验 `secrets/` 与台账真实可写；若目录只读或在远端创建成功后落盘突发失败，立即返回 `SHARE_LOCAL_STORE_ERROR`（退出码 `5`），后者自动使用刚返回的管理 Token 撤回远端条目并在错误详情中如实报告回滚状态（绝不泄露明文 Token）。
  - 命中明文 API Key、私钥、广告外链、本机隐私路径或越界软链一律返回 `SHARE_SECURITY_BLOCKED`（退出码 `4`）并附可读修复建议；若同一本地资产已发布，重复执行 `share <kind>` 返回 `CONFLICT`（退出码 `4`）并提示改用 `prompthub share update <shareId>`；更新/下架时目标服务源不匹配返回 `SHARE_ORIGIN_MISMATCH`（退出码 `4`），绝不向错源发送管理 Token。

### 3.8 本地只读 stdio MCP Server（`prompthub serve-mcp`）

- 顶级命令 `prompthub serve-mcp`（支持全局 `--data-dir` / `--app-data-dir` 与 `prompthub serve-mcp --help`，与 `prompthub mcp <crud>` 互不冲突）采用零第三方 SDK 依赖的 JSON-RPC 2.0 over stdio（NDJSON，兼容 `\r\n`）实现，供 Claude Code、Cursor、Codex、Claude Desktop 等外部 AI 客户端按需拉起并检索/渲染本机 PromptHub 资产库。
- 支持协议方法：`initialize`（协商兼容 `2025-03-26` / `2024-11-05`，返回 `capabilities: { tools: {}, prompts: {} }` 与 `serverInfo: { name: "prompthub", version: CLI_VERSION }`）、`notifications/initialized`（通知不回包）、`ping`、`tools/list`、`tools/call`、`prompts/list` 与 `prompts/get`。
- 严格暴露 4 个只读工具，禁止任何写入、删除、分享或公开发布能力：
  - `search_prompts`：按多词关键词（复用 `#31` 跨字段严格 `AND` 检索）、标签、目录或类型检索，返回有界摘要（默认 20、上限 50）；
  - `get_prompt`：按精确 ID 或标题返回完整 Prompt 与变量定义，绝不暴露本机绝对文件路径；
  - `render_prompt`：复用 `@prompthub/shared/utils/prompt-variables` 统一变量引擎渲染（默认值、内联选项、系统变量与 `{{CLIPBOARD}}`），缺失必填变量返回结构化错误 `MISSING_REQUIRED_VARIABLES`；
  - `list_folders`：列出全部非私密、非隐藏目录及可见 Prompt 数量。
- 安全、隐私与并发防锁边界：
  - **私密目录 100% 强制隔离**：任何 `isPrivate` 目录及其嵌套子目录下的 Prompt 在 `list_folders`、`search_prompts`、`get_prompt`、`render_prompt`、`prompts/list`、`prompts/get` 中均彻底不可见；直接按 ID 或标题查询私密项统一返回 `Prompt not found`，绝不泄露存在性、名称或数量。
  - **短生命周期只读 SQLite**：每次请求按需校验 `storage-maintenance.json` 并以 `{ readOnly: true }` 打开数据库、查询完毕立即 `close()`，不长期持有写锁或 `.clients` 租约，不阻塞桌面端写入且下次调用即可读到最新变更；收到 `stdin` EOF、`SIGINT` 或 `SIGTERM` 时优雅退出且零残留锁文件。
  - **输出纯净与防 DoS**：运行期间屏蔽 `console.log`/`info`/`warn`/`debug`，确保 `stdout` 仅输出单行合法 JSON-RPC 响应，诊断日志全部走 `stderr`；支持非空 JSON-RPC 批量请求数组（单批上限 100 项，空数组与超限批次返回 `-32600`，纯通知批次不回包）；请求 `id` 严格按 MCP 规范仅接受字符串或整数；4 个工具按 `additionalProperties: false` 严格拒绝未知字段（`-32602`）；单行正文上限 1 MiB（不含行尾 `\r\n` / `\n`，流式丢弃超限字节并回 `-32600`），对非法 JSON（`-32700`）、未知方法（`-32601`）与非法参数（`-32602`）均安全返回规范错误且不崩溃。
  - **请求 ID 保真**：单条请求和批量中的每个请求独立关联响应，超出 JavaScript 安全整数范围、但仍能解析为有限数值的整数 ID 在成功和错误响应中均按原数字字面量回写，不改写参数中的同名字段。负零统一为 0，溢出或非整数 ID 返回 `-32600`。

---

### 3.9 Skill 文本检查与跳过提示

- `prompthub skill scan-safety <id 或 name>` 与桌面静态扫描共用引用判断。若说明里用到本次未检查的文件，JSON 的 `skipped-referenced-file` 条目给出目标 `filePath` 和引用位置 `evidence`，表格也展示路径与提示。仅有此类提示时返回 `warn` 和 `allow`，不计入已检查文件数，不降低已有高风险结论，不阻止导入或分发。

## 4. 重要约束与故障语义

- **版本强对齐**：`packages/core/src/cli/types.ts` 中的 `CLI_VERSION` 必须与根 `package.json` 及 `apps/cli/package.json` 保持完全一致（由 `scripts/version-alignment.test.mjs` 强制门禁）。
- **跨平台路径隔离**：CLI 测试与运行路径解析必须兼顾 POSIX `HOME` 与 Windows `USERPROFILE`，禁止硬编码 `/` 分隔符或穿透写入宿主机真实用户目录。
- **工作区导入保护**：`workspace import` 与 `sync pull` 只读检查目标库及待迁移的规则历史，不扫描宿主 Agent 目录，不纳管外部规则。空的全局规则模板不算用户数据。已有提示词、文件夹、Skill、项目规则、规则正文或版本、MCP 服务或 Plugin 时，未传 `--force-clear` 的导入返回 `CONFLICT`（退出码 4）。
- **不隐式创建空目标**：`agent-root-distribution` 等分发流程在未显式部署前，不得在空的 Agent 根目录下生成未请求的规则或配置文件。
- **供应商档案同名支持**：`agent_provider_profiles` 允许同一平台下存在同名配置档案（以稳定 ID 区分），更新或切换配置时不影响未安装 Agent 的运行环境。

---

## 5. 定向验证命令

```bash
pnpm typecheck:cli && pnpm build:cli

# CLI 核心命令与分发测试
pnpm --dir apps/cli exec vitest run \
  tests/prompt.test.ts \
  tests/prompt-store.test.ts \
  tests/share.test.ts \
  tests/serve-mcp.test.ts \
  tests/workspace-import-guard.test.ts \
  tests/agent-root-distribution.test.ts

# Core Agent 设置升级、迁移与 serve-mcp 协议测试
pnpm --dir packages/core exec vitest run \
  tests/agent-settings-upgrade.test.ts \
  tests/agent-resource-schema.test.ts \
  tests/serve-mcp.test.ts
```
