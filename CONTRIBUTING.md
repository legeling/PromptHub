# Contributing to PromptHub

GitHub 的贡献入口文件保留在仓库根目录，便于仓库访客和潜在贡献者快速找到协作说明。

详细指南请查看：

- [docs/contributing.md](./docs/contributing.md)
- [docs/README.md](./docs/README.md)
- [docs/subsystems/README.md](./docs/subsystems/README.md)

开始前建议先确认：

- 你要修改的是 `apps/desktop`、`apps/cli`、`apps/web`、`apps/web-cloudflare`、`apps/mobile` 还是 `packages/*`
- 先阅读受影响子系统的现状活文档 [docs/subsystems/README.md](./docs/subsystems/README.md) 与 [编码规范](./docs/code-standards.md)
- 提交 PR 前同步测试、用户文档及受影响的子系统活文档，并运行 `pnpm docs:check`
