import type { CommunityShareDbRow } from "./types";

/**
 * 对不可信文本执行严格 HTML 实体转义，防止落地页 XSS 注入。
 *
 * @param input - 原始字符串
 * @returns 转义后的安全 HTML 文本
 * @throws {Error} 本函数不主动抛出异常
 */
export function escapeHtml(input: string): string {
  return input
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * 渲染 `GET /s/:kind/:id` 社区分享静态 HTML 落地页（含深链唤起与安全声明）。
 *
 * @param row - D1 社区分享记录
 * @returns 带严格 CSP 与 `nosniff` 头的 HTML Response
 * @throws {Error} 本函数不主动抛出异常
 */
export function renderCommunityShareHtmlPage(row: CommunityShareDbRow): Response {
  const safeTitle = escapeHtml(row.title);
  const safeDescription = escapeHtml(row.description);
  let authorDisplay = "Community";
  if (row.author.length > 0) {
    authorDisplay = row.author;
  }
  const safeAuthor = escapeHtml(authorDisplay);
  const safeLicense = escapeHtml(row.license);
  const safeKind = escapeHtml(row.kind.toUpperCase());
  const deepLink = `prompthub://share/${row.kind}/${row.id}`;
  const safeDeepLink = escapeHtml(deepLink);

  let previewText = "";
  try {
    const parsed = JSON.parse(row.payload_json) as Record<string, unknown>;
    if (typeof parsed.content === "string") {
      previewText = parsed.content.slice(0, 4000);
    } else if (typeof parsed.readmeExcerpt === "string" && parsed.readmeExcerpt.trim().length > 0) {
      previewText = parsed.readmeExcerpt.slice(0, 4000);
    } else {
      const sanitized = { ...parsed };
      delete sanitized._archiveObjectKey;
      previewText = JSON.stringify(sanitized, null, 2).slice(0, 4000);
    }
  } catch {
    previewText = "";
  }
  const safePreview = escapeHtml(previewText);

  const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${safeTitle} · PromptHub Community Share</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; margin: 0; padding: 32px 16px; background: #f8fafc; color: #0f172a; }
    main { max-width: 760px; margin: 0 auto; background: #ffffff; border: 1px solid #e2e8f0; border-radius: 14px; padding: 24px; }
    .meta { display: flex; flex-wrap: wrap; gap: 10px; font-size: 13px; color: #475569; margin-bottom: 16px; }
    .badge { display: inline-block; padding: 2px 10px; border-radius: 999px; background: #e2e8f0; color: #0f172a; font-weight: 600; font-size: 12px; }
    .notice { background: #fffbeb; border: 1px solid #fde68a; color: #92400e; border-radius: 10px; padding: 12px 14px; font-size: 13px; margin: 16px 0; }
    .btn { display: inline-block; padding: 10px 18px; border-radius: 10px; background: #0f172a; color: #ffffff; text-decoration: none; font-weight: 600; font-size: 14px; }
    pre { background: #f1f5f9; border: 1px solid #e2e8f0; border-radius: 10px; padding: 14px; overflow-x: auto; white-space: pre-wrap; word-break: break-word; font-size: 13px; line-height: 1.5; }
  </style>
</head>
<body>
  <main>
    <div class="meta">
      <span class="badge">${safeKind}</span>
      <span>v${row.version}</span>
      <span>Author: ${safeAuthor}</span>
      <span>License: ${safeLicense}</span>
    </div>
    <h1>${safeTitle}</h1>
    <p>${safeDescription}</p>
    <p><a class="btn" href="${safeDeepLink}">在 PromptHub 中打开并预览导入</a></p>
    <div class="notice">
      社区未审内容提示：本分享由社区成员自主发布，导入前请在 PromptHub 客户端内人工核对内容与权限需求。MCP 密钥占位符仅保存在你的本机。
    </div>
    <pre>${safePreview}</pre>
  </main>
</body>
</html>`;

  return new Response(html, {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "public, max-age=60",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy":
        "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' https:; base-uri 'none'; frame-ancestors 'none'",
    },
  });
}
