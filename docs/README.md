# PromptHub Docs 索引

`docs/` 集中存放面向用户、部署者、贡献者与研发的文档与架构参考。

仓库根目录保留平台约定与唯一事实源入口：

- `README.md`
- `CONTRIBUTING.md`
- `CHANGELOG.md`
- `AGENTS.md` / `CLAUDE.md`
- `LESSONS.md`
- `release-channels.json`

其中根 `CONTRIBUTING.md` 只是 GitHub 的发现入口，当前有效的贡献指南见 [docs/contributing.md](./contributing.md)。

## 目录地图

`0.6.3` 的 Desktop、独立 CLI、自托管 Web 和 Cloudflare 能力边界见各语言 README；
Web 的资源保存、完整包管理及不提供 Agent 分发的范围见
[自托管部署说明](./web-self-hosted.md) 和 [Cloudflare 说明](./cloudflare-workers.md)。

```text
docs/
├── README.md                    # 本索引
├── contributing.md              # 贡献指南
├── code-standards.md            # 编码、架构与存储演进规范（含 6 条风格红线）
├── testing-standards.md         # 测试与验收标准
├── testing-playwright-agents.md # Playwright Test Agents 使用指南
├── adr/                         # 长期架构决策记录（ADR）
├── subsystems/                  # 9 份子系统现状活文档
├── web-self-hosted.md           # 自托管 Web 部署与备份说明
├── cloudflare-workers.md        # Cloudflare Workers 部署说明
├── README.en.md                 # English README
├── README.zh-TW.md              # 繁體中文 README
├── README.ja.md                 # 日本語 README
├── README.de.md                 # Deutsch README
├── README.es.md                 # Español README
├── README.fr.md                 # Français README
└── imgs/
```

## 工程与架构入口

- **子系统现状活文档**：[docs/subsystems/README.md](./subsystems/README.md)
- **编码与架构规范**：[docs/code-standards.md](./code-standards.md)
- **测试与验收标准**：[docs/testing-standards.md](./testing-standards.md)
- **长期架构决策（ADR）**：[docs/adr/README.md](./adr/README.md)
- **Playwright Test Agents 使用指南**：[docs/testing-playwright-agents.md](./testing-playwright-agents.md)
- **工程踩坑录**：[LESSONS.md](../LESSONS.md)

## 版本与更新说明

当前公开稳定版为 [v0.6.3](https://github.com/legeling/PromptHub/releases/tag/v0.6.3)（发布于 2026-11-21），公开预览版为 [v0.6.4-beta.1](https://github.com/legeling/PromptHub/releases/tag/v0.6.4-beta.1)（macOS arm64 手动预览）。显式已发布渠道元数据统一维护在 [release-channels.json](../release-channels.json)。

升级前可创建全量备份；使用自部署 Web 备份的用户请同步升级服务器至 0.6.3。

- [主 README](../README.md) 区分最新稳定下载、已发布预览版和当前开发版本。
- [CHANGELOG.md](../CHANGELOG.md#unreleased) 的 Unreleased 区域记录尚未随新发行包发布的主线改动；合并贡献分支不等于发布其版本号。
- [发布与 CI 契约](./subsystems/release-ci.md) 定义版本对齐、签名公证、打包启动与官网同步规则。
