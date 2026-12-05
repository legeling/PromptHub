# PromptHub Agent Guide

本文件是 PromptHub 公开开源仓库的唯一 AI 协作入口地图。修改任何代码、文档或测试前，请先定位对应子系统活文档与工程规范，不再使用历史 `spec-init` / 一次性变更目录流程。

---

## 1. 仓库地图

```text
PromptHub/
├── apps/
│   ├── desktop/            # Electron + React + Vite 桌面端主应用
│   ├── cli/                # 独立 CLI（复用 packages/core 与 packages/db）
│   ├── web/                # 自托管 Hono + SQLite Web 端
│   ├── web-cloudflare/     # Cloudflare Workers + D1 + R2 无服务器版
│   └── mobile/             # Expo / React Native 移动端
├── packages/
│   ├── shared/             # 共享类型、常量与纯工具（无宿主副作用）
│   ├── db/                 # SQLite schema、迁移、适配器与各领域 DB
│   └── core/               # 跨端业务编排、文件发布事务与 CLI 命令
├── docs/
│   ├── subsystems/         # 9 份子系统现状活文档（唯一事实源）
│   ├── adr/                # 4 份长期架构决策记录
│   ├── code-standards.md   # 编码、架构、存储演进与 6 条风格硬红线
│   ├── testing-standards.md # 测试分层、回归与验收标准
│   └── README.*.md         # 多语言用户文档与使用指南
├── website/                # Astro 官网与文档站
├── scripts/                # 发布校验、文件行数门禁与文档隐私护栏
├── release-channels.json   # 唯一显式已发布版本状态源（stable / preview）
├── CHANGELOG.md            # 公开更新日志唯一正文源
└── LESSONS.md              # 脱敏工程踩坑录（Seen >= 3 晋升规范）
```

---

## 2. 必读权威文档

- **子系统现状活文档**：[docs/subsystems/README.md](docs/subsystems/README.md)（按任务只读相关子系统）
- **编码与架构规范（含 6 条风格硬红线）**：[docs/code-standards.md](docs/code-standards.md)
- **测试与验收标准**：[docs/testing-standards.md](docs/testing-standards.md)
- **长期架构决策**：[docs/adr/README.md](docs/adr/README.md)
- **工程踩坑录**：[LESSONS.md](LESSONS.md)
- **显式发布状态源**：[release-channels.json](release-channels.json)（开发版本号 ≠ 已发布版本）

---

## 3. 工程与协作铁律

1. **严格分层**：`packages/shared` 不依赖应用层；渲染层不直接读写磁盘或拥有耐久权威；结构化数据权威在 SQLite，文件资产在 `data/`，桌面耐久配置收敛至 `config/`。
2. **代码风格 6 条硬红线**：零三元表达式、零魔法值、完整中文 JSDoc（含 `@throws`）与“为什么”注释、禁止省花括号/单行挤压、禁止多字段横排挤一行、保留逻辑分段空行与浅嵌套（详见 [docs/code-standards.md](docs/code-standards.md)）。
3. **测试先真后广**：先证明正常流程可用再补边界与故障注入；禁止 `as any`、`@ts-ignore`、空 `catch` 或失控快照；Electron E2E 默认隐藏窗口，严禁触碰真实用户配置目录。
4. **活文档随契约更新**：改动子系统职责、接口、状态流转或失败语义时，在同一提交中原地更新对应 `docs/subsystems/*.md`；纯内部重构保持契约不变则无需改文档。
5. **公私隔离与零泄露**：公开仓严禁写入本机绝对路径、真实密钥/Token 或内部协作过程流水；所有改动提交前必须通过 `pnpm docs:check`。
6. **发布与版本边界**：面向用户的稳定版下载链接始终以 `release-channels.json` 中显式 `stable.published === true` 为准；未经明确授权不执行 `git push`、打 tag 或发布动作。

---

## 4. 常用开发与验证命令

| 场景 | 命令 |
| --- | --- |
| 文档链接与隐私防泄露门禁 | `pnpm docs:check` |
| 文件行数门禁 | `pnpm lint:file-size` |
| CI 配置与版本对齐校验 | `pnpm test:ci-config` |
| 官网发布元数据校验 | `node --test website/scripts/release-metadata.test.mjs scripts/version-alignment.test.mjs` |
| 官网发布元数据同步 | `pnpm --dir website sync:release` |
| Desktop 类型检查（源码 + 测试） | `pnpm typecheck && pnpm typecheck:tests` |
| Desktop 单元与集成回归 | `pnpm test:run` |
| CLI 类型检查、构建与测试 | `pnpm typecheck:cli && pnpm build:cli && pnpm test:cli` |
| 自托管 Web 全量验证 | `pnpm verify:web` |
| Cloudflare Worker 验证 | `pnpm --filter @prompthub/web-cloudflare lint && pnpm --filter @prompthub/web-cloudflare typecheck && pnpm --filter @prompthub/web-cloudflare test` |
| Mobile 类型检查与测试 | `pnpm typecheck:mobile && pnpm test:mobile` |
| 快速发布诊断门禁 | `pnpm verify:release:quick` |
| 完整发布候选门禁 | `pnpm verify:release` |

---

## 5. 内置工作流与辅助工具

- 发布同步流程：`.agents/skills/release-sync/SKILL.md`
- Playwright E2E 辅助 Agent：`.codex/agents/playwright_test_{planner,generator,healer}.toml`（详见 [docs/testing-playwright-agents.md](docs/testing-playwright-agents.md)）
