# 子系统现状活文档索引（Subsystem References）

本目录记录 PromptHub 各核心子系统的**当前职责边界、核心源码路径与关键符号、状态流转、约束与故障语义，以及定向验证命令**。修改任何代码前，先阅读对应子系统文档，并顺着源码路径核对当前实现。

| 子系统 | 覆盖范围 | 文档入口 |
| --- | --- | --- |
| Prompt 库与编辑工作台 | 多模态 Prompt（文/图/视频）、列表投影、搜索与 FTS5、变量填充、版本历史与快速添加 | [prompt-library.md](prompt-library.md) |
| 媒体资产与生图工作台 | 本地图片/视频安全协议、批量生图编排、结果持久化、凭据脱敏与容量分页 | [media-workbench.md](media-workbench.md) |
| CLI 与 Agent 管理 | 独立 CLI 命令体系、中文前缀检索、多 Agent 根目录发现与配置管理 | [cli.md](cli.md) |
| Skill 与 Plugin 生态 | Skill/Plugin 托管库、多端分发、远程商店、安全扫描与跨平台软链/复制适配 | [skills-plugins.md](skills-plugins.md) |
| Rules 与 MCP 管理 | 外部规则托管副本、显式部署与冲突保留、MCP 版本历史与目标配置投影 | [rules-mcp.md](rules-mcp.md) |
| 存储、迁移与多端同步 | SQLite 权威与文件事务、历史快照/安全点恢复、WebDAV/S3/自托管因果同步 | [storage-sync.md](storage-sync.md) |
| Desktop 应用壳与体验 | Electron 进程安全边界、设置权威与水合、托盘/快捷键、自动更新通道与多语言 | [desktop-shell.md](desktop-shell.md) |
| Web 与 Mobile 客户端 | 自托管 Hono Web、Cloudflare Worker/D1 与 Expo Mobile 持久化及能力边界 | [web-mobile.md](web-mobile.md) |
| 发布、签名与 CI 门禁 | `release-channels.json`、版本对齐、稳定下载、macOS 签名公证、Windows 安装验收与防泄露门禁 | [release-ci.md](release-ci.md) |

关联工程文档：

- 编码与架构规范（含 6 条风格红线）：[docs/code-standards.md](../code-standards.md)
- 测试与验收标准：[docs/testing-standards.md](../testing-standards.md)
- 长期架构决策记录：[docs/adr/README.md](../adr/README.md)
- 工程踩坑录：[LESSONS.md](../../LESSONS.md)

---

## 维护活文档规则

- **随契约变化原地更新**：当变更修改了子系统的职责边界、公开接口、IPC/API 契约、状态流转、兼容性规则或故障语义时，必须在同一提交/PR 中更新对应子系统文档。
- **内部重构不强行改文案**：若内部重构完全保持既有契约不变，无需修改子系统文档。
- **单一事实与只写现状**：每个事实只在一份归属文档维护，其他文档用相对链接引用；引用真实源码路径与关键符号，不抄大段易漂移的实现细节，不写一次性排期或过程流水账。
- **拟议方案不写进现状文档**：未实现的设计方案、待办与缺陷跟踪归属 GitHub Issue 或 PR，不在活文档中把计划描述成已实现能力。

---

## 描述变更的语义说明（PR / Commit）

涉及跨模块或行为变化的 PR / Commit 应说明：

1. **受影响子系统与触发条件**：改动影响哪条真实运行路径、在什么状态下触发。
2. **变更前后行为差异**：接口、持久化状态、兼容性或失败处理的前后变化。
3. **验证证据与未覆盖边界**：关联受影响的子系统文档、实际执行的命令与结果，并明确标注未运行的平台或 GUI 验收项。

---

## 变更审查清单

1. 确认受影响子系统与实际运行入口（Desktop / CLI / Web / Cloudflare / Mobile）。
2. 对照变更前后实现，追踪调用方与状态转换，确认未绕过分层边界或留下竞争数据权威。
3. 核对涉及契约变化的子系统文档已同步更新，且引用的源码路径与相对链接全部有效。
4. 核对回归测试真实执行了目标行为（而非过度 mock），并符合 [docs/testing-standards.md](../testing-standards.md) 与 [docs/code-standards.md](../code-standards.md)。

---

## 历史规格档案只读回查入口

PromptHub 已从旧一次性规格目录迁移至本活文档体系。旧归档原文随 Git 历史永久保留，清退基线提交（`pre-retire-sha`）：`e6826c687a58cc14664e7345e2de7d5f76bf02c1`。可通过以下只读命令按需回查任意历史原文：

```bash
git show e6826c687a58cc14664e7345e2de7d5f76bf02c1:spec/<relative-path>
```
