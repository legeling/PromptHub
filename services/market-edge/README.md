# PromptHub Market Edge Worker

零重后端、0 元 Cloudflare Workers 免费额度运行的静态市场边缘缓存与匿名热度计数服务。

## 端点一览

| 方法与路径 | 职责 | 缓存与安全策略 |
| --- | --- | --- |
| `GET /health` | 存活检查 | 无状态 JSON |
| `GET /v1/index/:catalog` | 返回公开静态索引（`prompts`、`skills`、`mcps`、`plugins`、`aggregate`） | 优先读 R2 `dist/<catalog>-index.json`，不可用时自动回退 GitHub `dist` Raw（不透传任何客户端认证头） |
| `GET /v1/media/<path>` | 返回公开静态媒体预览图/封面 | 拦截路径穿越与非媒体扩展名，优先 R2 回退 GitHub `dist` Raw |
| `POST /v1/stats/install` | 匿名安装热度计数 | 仅接受 `{ "domain", "marketId" }`，拒绝任何未知字段，校验 `marketId` 属于公开目录白名单并执行窗口限频，严禁存储任何隐私或 Token |
| `GET /v1/stats/popular?domain=prompt&limit=50` | 读取匿名热门计数榜单 | `Cache-Control: public, max-age=3600` |

## 本地验证（不触及线上环境）

```bash
pnpm --dir packages/core exec tsc --noEmit -p ../../services/market-edge/tsconfig.json
pnpm --dir packages/core exec vitest run tests/market-edge-worker.test.ts
```

## 后续手动部署步骤（需用户显式确认后执行）

1. 复制 `wrangler.toml.example` 为 `wrangler.toml`（勿提交真实 Namespace ID 或账号密钥）。
2. 在 Cloudflare 创建公开 R2 Bucket 与 KV Namespace，回填 `bucket_name` 与 `id`。
3. 通过 `wrangler deploy` 部署 Worker，并在社区静态仓 Actions 中同步 `dist/` 至 R2。
