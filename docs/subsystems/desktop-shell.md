# Desktop 应用壳与体验（Desktop Shell）

本子系统负责 Electron 桌面应用的主进程生命周期、窗口与安全策略、设置持久化权威、托盘与快捷键、应用内自动更新通道，以及 7 种界面语言体系。设置权威决策见 [ADR-20260820-001](../adr/ADR-20260820-001-desktop-settings-authority.md)。

---

## 1. 职责与边界

- **主进程 / 预加载 / 渲染层隔离**：Electron 主进程独占文件系统、SQLite、原生托盘、快捷键与更新器；`preload` 仅暴露白名单类型化 IPC bridge；渲染层负责 React 视图与内存状态缓存，不得直接访问 Node 原生模块。
- **设置持久化与水合归一**：非敏感耐久设置以 `<PromptHubRoot>/config/` 为目标权威（详见 ADR-20260820-001），渲染层 Zustand `persist` 仅作 UI 缓存；同版本水合（`merge`）与跨版本迁移（`migrate`）共享同一组 normalizer。
- **更新通道默认稳定**：Desktop 默认追踪稳定版（`stable`）通道；预览版（`preview` / prerelease）仅在用户阅读风险与备份提示并显式确认后开启。

---

## 2. 核心源码路径与关键符号

| 层级 | 源码路径 | 关键职责与符号 |
| --- | --- | --- |
| 主进程入口与安全 | `apps/desktop/src/main/index.ts`、`apps/desktop/src/main/security.ts`、`apps/desktop/src/main/window-state.ts`、`apps/desktop/src/main/external-links.ts`、`apps/desktop/src/main/data-path.ts` | 应用生命周期、单实例、窗口状态恢复、外链协议白名单与数据目录切换 |
| 托盘与快捷键 | `apps/desktop/src/main/tray-controller.ts`、`apps/desktop/src/main/tray-menu.ts`、`apps/desktop/src/main/shortcuts.ts`、`apps/desktop/src/main/menu.ts`、`apps/desktop/src/main/native-notifications.ts` | 系统托盘菜单、全局/本地快捷键、原生菜单与通知 |
| 自动更新器 | `apps/desktop/src/main/updater.ts`、`apps/desktop/src/main/updater-release-metadata.ts`、`apps/desktop/src/renderer/components/UpdateDialog.tsx`、`apps/desktop/src/renderer/components/UpdateReleaseNotes.tsx` | `getGenericChannelName`、`getUpdateManifestName`、`selectPreviewRelease`、镜像切换、退出安装错误上报与更新弹窗 |
| IPC 与 Preload 总线 | `apps/desktop/src/main/ipc/index.ts`、`apps/desktop/src/preload/index.ts`、`apps/desktop/src/preload/api/settings.ts` | IPC handler 统一注册与渲染层 `window.api` / `window.electron` 暴露 |
| 设置状态与归一化 | `apps/desktop/src/renderer/stores/settings.store.ts`、`apps/desktop/src/renderer/stores/settings/settings-normalizers.ts`、`apps/desktop/src/renderer/stores/settings/settings-persistence.ts`、`apps/desktop/src/renderer/stores/settings/settings-defaults.ts`、`apps/desktop/src/renderer/stores/settings/settings-sync-actions.ts`、`apps/desktop/src/renderer/stores/settings/settings-agent-actions.ts`、`apps/desktop/src/renderer/stores/settings/settings-agent-persistence.ts`、`apps/desktop/src/renderer/components/agent/AgentSettingsDialog.tsx` | Zustand 设置 store、`merge`/`migrate` 共享归一化、Agent 根目录耐久持久化提交与失败回滚控制器、设备专属字段过滤（如 `githubToken` 永不落 LocalStorage、`generationTransferApprovals` 不外传） |
| 应用壳与多语言 | `apps/desktop/src/renderer/App.tsx`、`apps/desktop/src/renderer/components/ui/Modal.tsx`、`apps/desktop/src/renderer/components/ui/Toast.tsx`、`apps/desktop/src/renderer/i18n/locales/` | 路由外壳、弹窗遮罩交互隔离、Toast 层级与 7 语言文案（`zh`、`zh-TW`、`en`、`ja`、`de`、`es`、`fr`） |

---

## 3. 状态流转与核心契约

### 3.1 自动更新通道与平台清单匹配

- 稳定通道读取 `latest*.yml` 稳定清单；预览通道调用 `selectPreviewRelease(releases, getUpdateManifestName())`，先过滤草稿、非法 SemVer 及缺少当前平台已上传更新清单（如 `latest-mac.yml`）的 Release，再按 SemVer 选最新候选。
- 严格拒绝降级候选（`candidate <= currentVersion` 一律上报 `not-available`），且稳定通道更新说明直接来自稳定清单，不混入 beta 历史记录。
- 镜像策略：自动模式官方源失败时回退镜像；显式选定单一镜像时仅使用该镜像，不静默尝试其他镜像；所有初始与重定向下载 URL 必须解析为 `http:` 或 `https:`。
- 退出安装更新遇到失败时，向渲染层显式报告错误而非静默卡死；`UpdateDialog` 对畸形或缺失字段的运行时状态具备兜底，下载进度裁剪在 `0..100`。

- 收到 `before-quit-for-update` 或 `before-quit` 时执行一次退出清理，在关闭窗口前解除托盘驻留、销毁快捷窗口并释放数据库租约。各项清理独立捕获并记录异常，单项失败不影响后续清理和退出。普通关窗仍遵守托盘偏好。
- 启动时仅在指针文件确实不存在时按无配置选库。显式外部根失联、不可写、为链接或指针无法解析时，保留指针并以 `DATA_ROOT_UNAVAILABLE` 停止启动，即使默认目录仍有旧库。Windows 比较路径忽略大小写与尾分隔符，在已存在的目录中独占创建并清理随机文件以验证创建权限。即使指针显式指向默认根，选库前也会拒绝作为符号链接、目录联接或普通文件的默认根，并以 `DATA_ROOT_UNAVAILABLE` 停止启动。普通默认目录仅有日志或会话缓存时，不能遮蔽 Windows 自定义安装目录中已有的旧库。两代布局分别检查 `prompthub.db` 和 `data/prompthub.db`。两边均有库时保留默认库，不因打开失败而退回旧库。检测到安装器暂存目录时，在恢复事务和选库前中止启动。

### 3.2 设置水合与敏感字段保护

- Windows 首次静默安装允许目标目录和父目录尚未创建。安装器先通过 `GetFullPathNameW` 解析绝对路径，再对已存在的目录或最近的现有父目录展开短名，保留未创建的路径段。解析时不创建目录，拒绝盘符根、共享根、遇到的目录联接、访问失败和路径截断。新装与升级共用保护检查，只有实际存在的目录才进入文件树扫描。
- Windows 打包烟测的自动退出需同时满足窗口就绪、渲染层持久化迁移完成及迁移后首次 `settings:rendererPersistence:get` 读取成功。仅启用隔离烟测时写入 `startup:smoke_ready` 并安排退出，避免渲染层尚未读回设置就关闭数据库。

- `settings-persistence.ts` 在 `persist.merge` 与 `persist.migrate` 中统一复用 `settings-normalizers.ts`，覆盖背景图来源与模糊度、AI 模型协议与默认路由、首页模块、同步延迟（`0..60s`）与周期间隔、快捷键模式、自定义 Agent 与平台可见性（含旧 `trae` → `trae-cn`）。
- 检测到 `localStorage` 中残留旧 `githubToken` 时，水合阶段立即清空内存态并从快照中删除该字段。

### 3.3 退出协调与窗口关闭选择

- 关闭窗口行为（最小化到托盘 / 退出应用）持久化记忆；应用退出时协调关闭 SQLite 数据库连接，防止后台读写继续访问已关闭句柄。

---

## 4. 重要约束与故障语义

- **7 语言完整同步**：新增任何桌面 UI 文本必须同步补齐 `apps/desktop/src/renderer/i18n/locales/` 下全部 7 份 JSON，不可漏键。
- **不篡改用户代理配置**：`network-proxy.ts` 仅在应用自身网络请求层按用户配置路由，严禁修改系统代理设置。
- **Agent 根目录耐久持久化契约**：`settings-agent-actions.ts` 中的 6 项 Agent 根目录写操作（`setCustomAgents`、`addCustomAgent`、`updateCustomAgent`、`removeCustomAgent`、`updateBuiltinAgentOverride`、`resetBuiltinAgentOverride`）经 `settings-agent-persistence.ts` 返回可 `await` 的 `Promise<void>`，严格等待主进程 `settings:set` 校验并原子落盘后才触发规则与 Agent 工作台刷新；其中 Codex 根目录覆盖与身份偏好在单次 `settings:set` 事务中原子提交。主进程持久化失败时，`settings-agent-persistence.ts` 按提交序号与已确认基线精准回滚内存态（不让旧请求覆盖较新状态），`AgentSettingsDialog.tsx` 保持弹窗打开、展示错误提示并保留用户编辑草稿供修正重试。其余非 Agent 设置向主进程原子提交的全面收敛仍按 [ADR-20260820-001](../adr/ADR-20260820-001-desktop-settings-authority.md) 持续推进。

---

## 5. 定向验证命令

```bash
pnpm typecheck && pnpm typecheck:tests

# 更新器、更新弹窗与设置水合/耐久提交单测
pnpm --dir apps/desktop exec vitest run \
  tests/unit/main/updater.test.ts \
  tests/unit/main/updater-real-scenario.test.ts \
  tests/unit/main/release-acceptance-desktop-release-updater-metadata.test.ts \
  tests/unit/services/settings-snapshot.test.ts \
  tests/unit/stores/settings-agent-persistence.test.ts \
  tests/unit/components/agent-settings-dialog.test.tsx
```
