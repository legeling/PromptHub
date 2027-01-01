# Prompt 库与编辑工作台（Prompt Library）

本子系统负责多模态 Prompt（文本 / 图像 / 视频）的核心存储、列表投影、全文与标签检索、变量填充复制、版本历史、AI 快速添加分析及关系映射。

---

## 1. 职责与边界

- **结构化数据权威**：Prompt 主记录、版本链（`prompt_versions`）、全文索引（`prompts_fts`）、文件夹、关系映射、输出格式项与测试历史以 SQLite（`data/prompthub.db`）为唯一权威。
- **列表投影与详情按需加载**：Desktop 列表仅加载轻量 `PromptSummary` 投影（`prompt:getAllMeta`），双击编辑或进入详情再按 ID 读取完整正文并写入 `promptDetailCache`，避免大库首屏拉取全部正文。
- **多端边界**：Desktop 与 CLI 共享 `@prompthub/db` 与 `@prompthub/core`；自托管 Web、Cloudflare Worker 与 Mobile 共享 `@prompthub/shared` 类型与校验工具，各自实现持久化适配（详见 [web-mobile.md](web-mobile.md)）。

---

## 2. 核心源码路径与关键符号

| 层级 | 源码路径 | 关键职责与符号 |
| --- | --- | --- |
| 共享契约 | `packages/shared/types/prompt.ts`、`packages/shared/types/folder.ts` | `Prompt`、`PromptSummary`、`PromptVersion`、`Folder`（含 `hideInAll`）、`CreateFolderDTO`、`UpdateFolderDTO`、`CreatePromptDTO`、`UpdatePromptDTO`、`SearchQuery` |
| 共享工具 | `packages/shared/utils/folder-visibility.ts` | `collectFolderSubtreeIds`、`collectHiddenInAllFolderIds`、`collectPrivateFolderIds`、`collectPrivateAncestorChainIds`、`isFolderLockedByPrivatePolicy`、`collectLockedPrivateFolderIds`、`isPromptLockedByPrivatePolicy`、`filterUnlockedPrompts`、`isAllPromptsDefaultView`、`isPromptHiddenInAllView`、`filterPromptsHiddenInAllView`、`countHiddenPromptsInAllView`（文件夹「在全部提示词中隐藏」与私密祖先链/锁定过滤防环路纯逻辑） |
| 共享工具 | `packages/shared/utils/prompt-summary.ts` | `promptToSummary` 轻量投影转换 |
| 共享工具 | `packages/shared/utils/prompt-content.ts` | `assertPromptContent` 正文非空与字段合法性校验 |
| 共享工具 | `packages/shared/utils/prompt-update-condition.ts` | 乐观并发条件判断，防止迟到 AI 分析结果覆盖更新后的手工编辑 |
| SQLite 数据层 | `packages/db/src/prompt.ts`、`packages/db/src/prompt-search-filter.ts` | `PromptDB`（`create` 单事务建主记录与初始版本、`getAllMeta`、`search`、`searchIds`、`buildFtsPhraseQuery`、`rollback`、`incrementUsage`）与共享关键词 SQL 过滤器 `buildPromptKeywordFilterSql` |
| FTS5 索引 | `packages/db/src/prompt-search-index.ts` | `PROMPT_SEARCH_TABLE`、`promptSearchIndexNeedsRecovery`、`recoverPromptSearchIndex` |
| 关联与版本 | `packages/db/src/prompt-relation.ts`、`packages/db/src/prompt-output-format.ts`、`packages/db/src/prompt-version-consistency.ts` | Prompt 关系映射、输出格式绑定与版本链自愈 |
| Desktop IPC | `apps/desktop/src/main/ipc/prompt.ipc.ts`、`apps/desktop/src/main/ipc/index.ts`、`apps/desktop/src/preload/api/prompt.ts` | 桌面主进程 Prompt CRUD、条件更新、全文搜索（含轻量 ID 检索 `prompt:searchIds`，已纳入 `REBINDABLE_DB_CHANNELS`）、版本与媒体引用桥接 |
| 渲染层筛选与检索 | `apps/desktop/src/renderer/services/prompt-filter.ts`、`apps/desktop/src/renderer/services/prompt-highlight.ts`、`apps/desktop/src/renderer/hooks/usePromptFullTextSearchIds.ts`、`apps/desktop/src/renderer/components/layout/usePromptWorkspaceDerived.tsx`、`apps/desktop/src/renderer/components/layout/TopBar.tsx`、`apps/desktop/src/renderer/components/layout/PromptListCard.tsx`、`apps/desktop/src/renderer/components/prompt/PromptListHeader.tsx`、`apps/desktop/src/renderer/components/prompt/PromptTableView.tsx` | 本地零延迟（标题/描述/标签）+ 150ms 防抖防竞态全文 ID 合并、严格分层权重排序、基于摘要投影与全文 ID 的零额外 IPC 命中来源可解释微标签、搜索态相关度排序标识与退搜恢复、IME 保护与跨页/点击双向导航同步、搜索脱出详情清理及文件夹/私密锁/隐藏目录可见性边界 |
| 零后端 Prompt 商店 | `packages/shared/types/market.ts`、`packages/shared/utils/market-security.ts`、`packages/core/src/market/prompt-store-seeds.ts`、`packages/core/src/market/prompt-store-community.ts`、`packages/core/src/market/prompt-store-service.ts`、`apps/desktop/src/main/ipc/prompt-store.ipc.ts`、`apps/desktop/src/preload/api/prompt-store.ts` | 默认空态 L0 兜底 + 静态精选索引（10m SWR + 5s 镜像竞速）并发合并 `GET /v1/community/shares/prompt` 社区公开发布列表（精选保留 `trust: "curated"`，社区上传标为 `trust: "unreviewed"` 仅现于「全部」档）、相对与受控社区媒体 URL 安全解析、SHA-256 媒体校验落盘、`prompthub-store:<id>@<version>` 幂等收藏、匿名点赞/举报及发布/下架即时刷新 |
| Desktop 状态 | `apps/desktop/src/renderer/stores/prompt.store.ts` | `usePromptStore`（列表 `prompts`、`promptDetailCache`、`fetchPrompts`、`getPromptDetail`） |
| 详情与复制流 | `apps/desktop/src/renderer/components/layout/PromptDetailActionBar.tsx`、`apps/desktop/src/renderer/components/layout/PromptWorkspaceDetailRoute.tsx`、`apps/desktop/src/renderer/components/layout/usePromptWorkspaceCopyFlow.ts` | 主按钮「填充并复制」（`Fill & Copy`）/「复制」（`Copy`）状态派生、变量填值弹窗与一次剪贴板写入 |
| 轻量悬浮快速呼出面板 | `apps/desktop/src/main/quick-picker-window.ts`、`apps/desktop/src/main/shortcuts.ts`、`apps/desktop/src/renderer/main.tsx`、`apps/desktop/src/renderer/components/quick-picker/*`、`apps/desktop/src/renderer/components/app/DesktopAppCommandBridge.tsx` | 独立 640×420 无框置顶浮窗（`Alt+Shift+Space`）、显式多窗热键分派、`?window=quick-picker` 懒加载独立分包、2 秒纯键盘搜索与 `Cmd/Ctrl+1–9/0` 视口速选、隐私/`hideInAll` 过滤零泄露、直连统一变量引擎行内填槽与主窗安全定位 |
| 快速添加与分析 | `apps/desktop/src/renderer/components/prompt/QuickAddModal.tsx`、`apps/desktop/src/renderer/components/prompt/PromptDetailModal.tsx`、`apps/desktop/src/renderer/components/prompt/useAnalysisFeedback.ts`、`apps/desktop/src/renderer/components/prompt/quick-add-utils.ts` | 快速保存、AI 标题/标签分析失败分类与重试、含花括号前言 JSON 提取 |

---

## 3. 状态流转与核心契约

### 3.1 列表刷新与详情缓存失效

- 调用 `usePromptStore.getState().fetchPrompts()` 刷新列表时，必须使已缓存的 `promptDetailCache` 失效，确保 CLI 或备份恢复改写后的正文在下次 `getPromptDetail(id)` 时读回最新内容，不展示过期缓存。
- 从列表双击打开编辑器时，先拉取完整正文再开放编辑；正文读取失败时保持编辑器关闭，防止空白表单覆盖原文。

### 3.2 详情页主按钮「填充并复制」（Fill & Copy）

- 依据当前显示语言、输出映射计划与用户变量解析结果派生主按钮标签：任一实际输出目标需要填写用户变量时显示「填充并复制」（`Fill & Copy`），否则显示「复制」（`Copy`）。
- 映射目标的正文尚未进入详情缓存时，先默认显示「复制」，且渲染阶段不触发额外后台读库；缓存就绪后自动重算。
- 可见文本、`title` 与无障碍名称在默认、需填值与已复制三态保持一致；取消变量弹窗零剪贴板写入、零使用计数变更，确认后整段仅写一次。

### 3.3 快速添加与防陈旧写覆盖

- 快速添加先落盘 Prompt 正文，再异步触发 AI 分析生成标题与标签；分析失败区分网络/协议错误、解析失败与本地保存失败，并支持基于已保存 Prompt 原地重试。
- 异步 AI 写回携带前置更新时间条件（`prompt-update-condition.ts`）：若用户在分析期间手工修改了标题或标签，陈旧分析结果不得覆盖新编辑。

### 3.4 全文检索（FTS5 与轻量 ID 子串检索）

- **顶栏实时搜索（Desktop + 自托管 Web）**：在不回退 `getAllMeta()` 列表列裁剪投影（不回传大文本正文）的前提下，渲染层先对 `title`、`description`、`tags` 做 0ms 本地即时筛选，再通过 `usePromptFullTextSearchIds` 以 150ms 防抖和单调递增请求序号异步调用 `window.api.prompt.searchIds(keyword)`（Desktop 经 `IPC_CHANNELS.PROMPT_SEARCH_IDS` 调 `PromptDB.searchIds`，仅 `SELECT id FROM prompts WHERE ...`；自托管 Web 复用 `GET /api/prompts?scope=all&view=summary&keyword=...` 仅提取 ID 数组）。
- **多词与中日韩子串口径**：`buildPromptKeywordFilterSql`（`packages/db/src/prompt-search-filter.ts`）对空白拆分后的去重小写词元做多词 `AND` 跨列匹配，纯文本列覆盖 `title`、`description`、`system_prompt`、`system_prompt_en`、`user_prompt`、`user_prompt_en`、`notes`（`LIKE ... ESCAPE '\'` 安全转义 `%` / `_` / `\`），`tags` JSON 数组列通过 `json_valid(tags) AND json_type(tags) = 'array'` + `json_each(tags)` 逐元素匹配真实标签值，避免单独搜索 `[` / `]` / `"` / `,` 误命中序列化 JSON 语法字符，并避免 SQLite FTS5 `unicode61` 导致中日韩任意子串（如 `"赛博朋克"` 搜 `"朋克"`）或符号参数（如 `--ar 16:9`）漏召回。
- **相关性排序、防误命中与可见性隔离**：`filterVisiblePrompts` 默认关闭中日韩（CJK）跳字子序列匹配，仅对长度 `>= 3` 的纯 ASCII 字母数字单关键词保留最低优先级的有界子序列兜底（得分严格低于全部连续命中与正文命中）；单关键词严格按「标题精确 > 标题前缀 > 标题包含 > 描述包含 > 标签精确 > 标签包含 > 正文/备注全文命中 > ASCII 子序列兜底」分级排序；空白分隔多关键词强制严格 `AND`（仅当本地 `title + description + tags` 覆盖全部词元或命中已完成全列多词 `AND` 的 `fullTextMatchedIds` 时入选），并按整语标题、全词标题与各字段命中密度分级排序。`TopBar` 与主工作区统一按当前 `promptTypeFilter`、`filterTags`、目录可见性（未解锁私密目录 / `hideInAll`）与全文 ID 结果派生存量列表、计数、`Tab` / `Shift+Tab` 双向循环与首项选中，确保顶栏与主列表口径完全一致且绝不泄露未解锁私密目录或隐藏目录条目。清空搜索立即复位并丢弃在途旧响应；`prompts` 列表变更自动触发重查，保证新建或编辑正文后立即可搜；旧测试未 mock `searchIds` 时安全回退到本地筛选。
- **DB 全文检索统一与 FTS5 兼容**：`PromptDB.search()` 与 CLI `prompt search` 统一复用 `buildPromptKeywordFilterSql`（含 `\0` 空字节拦截、`%`/`_`/`\` 转义、`tags` JSON `json_each` 匹配与空格多词跨字段 `AND`），全面覆盖中英文标题/正文句中与结尾子串、中英系统/用户提示词与 `notes`；`buildFtsPhraseQuery` 与 `PromptDB.search` 的可选 `matchHanTitlePrefix` 参数保留类型向下兼容。`packages/db/src/init.ts` 启动初始化检测到旧库缺失、空表或部分填充的 `prompts_fts` 时，继续自动调用 `recoverPromptSearchIndex` 维持历史表完整。
- **搜索交互与跨页导航契约**：`TopBar` 键盘事件在输入法合成期（`nativeEvent.isComposing` 或 `keyCode === 229`）屏蔽 `Enter` / `Tab` / `Escape` 避免误确认与失焦；仅在 Prompt 搜索视图操作 Prompt 选中（MCP/Rules/Plugin/Generation/Store 不误调 `selectPrompt`）；搜索结果顺序复用 `flattenPromptTree(..., { siblingOrder: "input" })` 与列表/表格展开后的父子顺序完全一致；规范化查询词（`searchQuery.trim()`）未变且当前 `selectedId` 仍在结果集中时保活当前选中并同步 `activeResultIndex`（避免复制更新 `usageCount` 或异步全文到达重置回首条）；批选模式（`isBatchSelectionActive`）下搜索不调用单选 `selectPrompt`，且全文检索 pending 期间批选裁剪暂缓基于不完整搜索结果永久移出或退出批选（真实删除、私密重锁与 `hideInAll` 生效仍立即排除）；列表/表格手动点击条目同步顶栏序号与 `Tab` / `Shift+Tab` 起点；`PromptTableView` 随 `selectedId` 与 `pageSize` 变化自动计算目标页 `Math.floor(index / pageSize) + 1` 实现跨页导航，结果增量刷新时若当前选中仍在列表中不弹回第 1 页；搜索激活且 `selectedId` 脱出 `visiblePromptIdSet`（非有效批选态）时，`usePromptWorkspaceDerived` 收口 `effectiveSelectedId` 清理右侧详情残留，同时不破坏冷启动 `lastSelectedId` 恢复、未保存草稿、新建弹窗及私密/`hideInAll` 隔离。
- **原文高亮**：列表、表格、画廊、看板、详情与快捷搜索统一由 `splitPromptHighlightSegments` 按筛选器的 NFC、大小写与希腊语词尾规则逐词匹配，合并重叠区间并保留相邻命中。列表与快捷搜索仅高亮查询前 128 个 UTF-16 单元内的完整词，单词不超过 64 个单元，去重后最多 20 词，不影响筛选结果。命中位置按完整字素映射回原文，保留组合音标、原始大小写和字符顺序，渲染时仅使用 React 文本节点与样式标记。
- **搜索命中来源可解释性与相关度排序提示**：`getPromptSearchMatchSources` 与 `getPromptSearchExplainSource`（`apps/desktop/src/renderer/services/prompt-filter.ts`）仅依据渲染层已有的轻量 `PromptSummary`（`title`、`description`、`tags`）与 `fullTextMatchedIds` 纯计算命中来源（`"title" | "description" | "tag" | "content"`），绝不拉取完整正文或发起额外 IPC；仅当本地三字段未能覆盖全部检索词元且依赖 `fullTextMatchedIds` 时才标注合并来源 `"content"`。卡片列表（`PromptListCard`）与表格视图（`PromptTableView`）在激活搜索态且存在标题未直接连续覆盖的检索词元时，按「正文或备注 > 标签 > 描述」优先级克制展示 1 个中性微标签（`"content"` 来源统一标注「正文或备注」并同步 7 语，准确覆盖仅正文、仅系统提示词与仅备注命中，非搜索态或所有词元均已在标题中直接高亮时不展示）。`PromptListHeader` 在激活搜索态时将排序栏显式切换为「相关度排序」状态标识（含清除搜索后恢复原排序的提示，并自动收起已打开的排序下拉），清除搜索后立即恢复用户原有 `sortBy` / `sortOrder` 排序选择。

### 3.5 零后端多模态 Prompt 商店（Prompt Store）

- 生产环境 L0 内置快照默认留空（`[]`，绝不预制编造模板或程序画色块图），全部商店条目由官方社区静态索引或用户配置的市场源驱动，断网且无缓存时诚实展示空态。
- 远端索引采用 10 分钟磁盘 SWR 缓存、进程内 Single-Flight 去重与 5 秒官方宽限镜像竞速（`packages/core/src/market/market-engine.ts`）；发往可信镜像的请求强制剥离认证/Cookie 头，并拒绝不可信第三方代理域名。
- 相对媒体路径（如 `prompts/<slug>/media/cover.png`）在 `list()` 与 `getDetail()` 返回前经 `assertSafeRelativeMediaPath` 校验并基于受控媒体基址解析为完整 `https://` URL；无受控基址或路径非法时安全置空而不抛未捕获异常。
- 一键收藏前执行实时安全预检与媒体字节上限 + SHA-256 校验，先验证再原子落盘至 `images` / `videos` 运行目录，写入 SQLite `source = prompthub-store:<id>@<version>`；重复收藏幂等返回已有 Prompt，校验或落盘失败自动回滚已写媒体文件。
- **社区直传上传直连与即时可见**：`PromptStoreService.list()` 在「全部」视图下并发拉取静态精选索引与 `GET /v1/community/shares/prompt`（按最新优先，社区条目以 `community-<shareId>` 命名、`trust: "unreviewed"` 展示于「全部」并自动排除出「精选」档）；社区接口离线或超时时优雅降级为空列表，不影响官方精选与本地缓存展示。详情弹窗支持正文/变量/媒体预览、免收藏填充试用、一键收藏安装、匿名点赞（`/v1/community/shares/like`）与匿名举报（`/v1/community/shares/report`）；用户通过「发布到社区商店」发布、更新或从商店下架后，通过 `catalogRevisionByKind` 信号立即触发 Prompt 商店刷新。

### 3.6 文件夹在「全部提示词」中隐藏（`hideInAll`）

- `folders.hide_in_all`（SQLite schema v11 `folder-hide-in-all-v11`，`INTEGER NOT NULL DEFAULT 0`，对外布尔字段 `Folder.hideInAll`，缺省 `false`）控制文件夹是否从「全部提示词」默认视图中隐藏。
- `packages/shared/utils/folder-visibility.ts` 统一定义级联规则：任一文件夹 `hideInAll === true` 时，其自身及全部后代子文件夹（使用显式 `visited` 队列防循环父级引用死循环）一并归入隐藏集合。
- 仅在「全部提示词」默认视图（未选定具体文件夹、非收藏/回收站等独立视图，且未开启 `includeHiddenFolders` 临时显示）过滤归属隐藏集合的 Prompt；显式进入该文件夹或其子文件夹时正常展示，无文件夹（`folderId == null`）的 Prompt 不受影响；关联跳转遇到非私密隐藏文件夹中的目标 Prompt 时切入对应文件夹展示。
- **与私密文件夹（`isPrivate`）的互斥口径**：桌面端（`FolderModal`、`SidebarFolderContextMenu`）与 CLI（`packages/core/src/cli/folder-utils.ts`、`packages/core/src/cli/folder-command.ts`）保持一致——私密文件夹及其后代目录默认已从「全部提示词」隐藏，禁止启用 `hideInAll`；CLI 在 `folder create` / `folder update` 同时传入 `--private --hide-in-all`，或对私密文件夹（未同时传 `--public`）及其后代目录传入 `--hide-in-all` 时，均显式抛出 `USAGE_ERROR`（退出码 `2`）且不落库；将已开启 `hideInAll` 的普通文件夹切为 `--private` 或移入私密目录时，与桌面端一致自动清零 `hideInAll` 为 `false`。
- **私密文件夹原子解锁与切换自动重锁**：`useFolderStore.unlockAndSelectFolder(id)`（经 `SidebarOverlays` / `openUnlockedPromptFolder` 调用）在单次原子 `set` 内同步切换 `selectedFolderId` 并仅将目标目录所需的私密祖先链写入 `unlockedFolderIds`，消除先解锁再切换目录时被 `selectFolder` 立即清空解锁态的竞态；切往另一私密目录时原私密目录自动重锁，切回「全部」「收藏」或普通目录时清空全部解锁态；在已解锁私密父目录与其普通子目录间切换时保留父目录解锁态，且直接点击锁定私密父目录下的子目录同样触发密码解锁并整链解锁。
- **关系图谱、侧栏指标与工作区直读点的隐私与可见性对齐**：
  - **关系图谱**：`PromptWorkspaceViewRoutes` 通过 `filterGraphVisiblePrompts` 与 `filterRelationsForVisiblePrompts` 过滤传入 `PromptGraphView` 的节点与关系边（排除所有上锁私密目录及嵌套子目录，任一端不可见的关系边同步剔除，且 `hideInAll` 与「全部」视图及 `showHiddenFoldersInAll` 临时显示开关保持一致）；`onGraphSelectPrompt` 与 `PromptWorkspaceModalDialogs` 均施加 `isPromptLockedByPrivatePolicy` 防御守卫（含异步详情回包后的最新锁态复核），拒绝免密点开上锁私密 Prompt 详情弹窗。
  - **侧栏角标与标签云**：`useSidebarPromptMetrics` 的「全部 / 文本 / 绘图 / 视频」统计复用 `filterVisiblePrompts` 默认全部视图口径（排除私密作用域并联动 `showHiddenFoldersInAll`），「收藏」角标复用 `selectedFolderId: "favorites"` 口径（排除私密目录但保留非私密 `hideInAll` 收藏条目），「关系图谱」角标复用 `filterGraphVisiblePrompts` 与图谱节点数一致；`uniqueTags` 通过 `filterSidebarTagSourcePrompts` 严格排除上锁私密目录（及默认「全部」视图下的 `hideInAll` 目录）并保留用户主动维护的 `promptTagCatalog` 静态标签语义；目录树 `folderPromptCounts` 保持各目录直属条数既有契约。
  - **工作区同源直读收敛**：`usePromptWorkspaceDerived`（含上锁自动清空选中详情）、`PromptDetailMetadataPanels`（关联面板与输出格式候选）、`PromptDetailHeader`（描述 `@`/`[[` 提及补全）、`PromptWorkspaceModalDialogs`、`ImageGenerationWorkbench`（AI 绘图工作台绘图 Prompt 选择与按需详情加载）、`CreatePromptModal`、`EditPromptModal`、`QuickAddModal`、`ImagePromptReverseModal` 与 `TagManagerModal` 统一排除上锁私密目录 Prompt 及其专属标签，确保解锁目标私密目录后立即可见、切离重锁后立即消失。

### 3.7 轻量悬浮快速呼出面板（Quick Picker）

- **独立无框置顶浮窗与多窗热键分派**：保留 `Alt+Shift+P` 切换主窗口，新增默认全局热键 `Alt+Shift+Space`（支持在快捷键设置中自定义与清空）懒创建并呼出 640×420 无框置顶浮窗；按光标所在显示器工作区水平居中、距顶 22% 定位，随主题切换动态设置亮/暗不透明背景防闪屏，macOS 开启全屏空间可见，失焦自动隐身携带 120ms 刚呼出防抖，关闭拦截转 `hide()` 复用实例，`before-quit` 销毁，`window-all-closed` 忽略浮窗。`apps/desktop/src/main/shortcuts.ts` 通过 `configureShortcutWindowTargets` 显式绑定主窗口与浮窗回调，彻底消除多窗共存时硬取 `BrowserWindow.getAllWindows()[0]` 的分派错乱。
- **2 秒纯键盘闭环与隐私守卫**：`apps/desktop/src/renderer/main.tsx` 识别 `?window=quick-picker` 并经 `React.lazy` 独立挂载 `QuickPickerApp`，与 `AppWorkspaceShell` 完全解耦。呼出后焦点直落搜索框，空词按「置顶优先 → 高频使用 → 最近更新」排序；搜索复用 `prompt-filter.ts` 归一化口径、150ms `prompt:searchIds` 与命中来源微标签；按住 `Cmd/Ctrl` 叠显当前视口前 10 条 `1–9/0` 角标（随滚动实时重算），按 `Enter` 或 `Cmd/Ctrl + 1–9/0` 触发复用；IME 合成期（`isComposing` / `keyCode === 229`）屏蔽快捷键；始终过滤已锁定私密目录及 `hideInAll` 目录，仅按需调用 `prompt:get(id)`，不拉全库正文。点击「在主窗打开 ↗」隐藏浮窗并通过 `AppCommand`（`prompt:open`）与 `DesktopAppCommandBridge` 聚焦主窗并安全定位当前条目（严格受 `isPromptLockedByPrivatePolicy` 守卫约束）。
- **直连统一变量引擎的行内填槽与竞态防线**：直接复用 `packages/shared/utils/prompt-variables.ts` 的 `resolvePromptVariableDefinitions`、`validateRequiredPromptVariables` 与 `renderPromptTemplate`，以及既有 `app:readClipboardText` IPC。仅含系统变量（含 `{{CLIPBOARD}}`）零弹窗渲染复制并隐身计次；含人工变量时在浮窗内展开行内填槽（全部使用中性胶囊单选或窗内自绘下拉，严禁原生 `<select>` 抢焦点触发失焦误关）。通过单调递增 `clipboardRequestSeqRef` 与稳定内容签名 `buildQuickPickerVariableSignature` 严守两条竞态红线：切换/退出/重开/手动编辑立即清空旧值并阻断过期剪贴板回调覆盖，初次读取完成或手动编辑前禁止提交；父组件无关重渲染不重置已选项、手改/清空内容或触发二次剪贴板读取；必填项缺失或全空白时禁止复制、禁止增加 `usageCount`。

---

## 4. 重要约束与故障语义

- **建表与初始版本单事务原子性**：`PromptDB.create` 在同一 SQLite 事务内插入 `prompts` 与 `prompt_versions`（v1）；若初始版本写入失败，主记录同步回滚，不留无版本孤儿行。
- **批量标签容错**：`QuickTagModal` 批量写入标签发生部分失败时，保留失败条目选择与输入，允许只重试失败项，并在单条结果中同时报告成功与失败计数。
- **详情弹窗交互隔离**：打开 `PromptDetailModal` 时锁定底层背景交互（`Modal.tsx`），Toast 反馈层级高于详情底部操作栏，避免遮挡操作或误点穿透。
- **Markdown 外链协议白名单**：Prompt 预览与来源字段仅允许 `http:`、`https:`、`mailto:`、`tel:` 与片段链接，危险协议降级为不可点击文本，外链统一 `rel="noopener noreferrer"`。

---

## 5. 定向验证命令

```bash
# DB 与 CLI 中文前缀检索 / Prompt Store
pnpm typecheck:cli
pnpm --dir apps/cli exec vitest run tests/prompt.test.ts tests/prompt-store.test.ts
pnpm --dir packages/core exec vitest run tests/prompt-store-service.test.ts tests/market-engine.test.ts tests/market-edge-worker.test.ts

# Desktop Prompt 列表、复制计划、快速添加、Prompt Store IPC 与历史恢复单测
pnpm typecheck && pnpm typecheck:tests
pnpm --dir apps/desktop exec vitest run \
  tests/unit/main/prompt-search-ids.test.ts \
  tests/unit/main/ipc-index.test.ts \
  tests/unit/services/prompt-filter.test.ts \
  tests/unit/hooks/use-prompt-fulltext-search-ids.test.tsx \
  tests/unit/components/top-bar-folder-visibility-search.test.tsx \
  tests/unit/components/prompt-copy-plan.test.ts \
  tests/unit/components/prompt-copy-action-parity.test.tsx \
  tests/unit/components/main-content-inline-edit.test.tsx \
  tests/unit/components/quick-add-analysis.test.tsx \
  tests/unit/components/quick-tag-modal.test.tsx \
  tests/unit/main/prompt-store-ipc.test.ts \
  tests/unit/main/database-historical-fixtures.test.ts
```
