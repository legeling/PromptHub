import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { UpdateReleaseNotes } from "../../../src/renderer/components/UpdateReleaseNotes";
import { extractReleaseSection } from "../../../src/utils/release-notes";
import { renderWithI18n } from "../../helpers/i18n";

const publishedNotes = extractReleaseSection(
  readFileSync(resolve(__dirname, "../../../../../CHANGELOG.md"), "utf8"),
  "0.6.0",
);

const bilingualNotes = `### 新功能 / Features

- **搜索**：支持 [说明](https://example.com/help) 和 \`搜索代码\`。
  - **Search**: Supports [Guide](https://example.com/help) and \`search code\`.

### 问题修复 / Fixes

- **保存**：保留数据。
  - **Save**: Preserve data.

### 优化 / Improvements

- **性能**：更快。
  - **Performance**: Faster.
`;

describe("UpdateReleaseNotes language projection", () => {
  it("presents category icons and separate titles without losing inline Markdown", async () => {
    await renderWithI18n(<UpdateReleaseNotes notes={bilingualNotes} />);
    const category = screen.getByRole("heading", { name: "New features" });
    expect(category.querySelector('svg[aria-hidden="true"]')).not.toBeNull();
    const title = screen.getByText("Search").closest("p");
    expect(title?.textContent).toBe("Search");
    const body = screen.getByRole("link", { name: "Guide" }).closest("p");
    expect(body?.textContent).toBe("Supports Guide and search code.");
    expect(screen.getByText("search code").tagName).toBe("CODE");
  });

  it.each([
    {
      language: "zh",
      category: "新功能",
      body: "完整数据同步与冲突处理",
      hidden: "Complete Data Sync And Conflict Handling",
    },
    {
      language: "zh-TW",
      category: "新功能",
      body: "完整数据同步与冲突处理",
      hidden: "Complete Data Sync And Conflict Handling",
    },
    {
      language: "en",
      category: "New features",
      body: "Complete Data Sync And Conflict Handling",
      hidden: "完整数据同步与冲突处理",
    },
    {
      language: "ja",
      category: "新機能",
      body: "Complete Data Sync And Conflict Handling",
      hidden: "完整数据同步与冲突处理",
    },
    {
      language: "fr",
      category: "Nouveautés",
      body: "Complete Data Sync And Conflict Handling",
      hidden: "完整数据同步与冲突处理",
    },
    {
      language: "de",
      category: "Neue Funktionen",
      body: "Complete Data Sync And Conflict Handling",
      hidden: "完整数据同步与冲突处理",
    },
    {
      language: "es",
      category: "Nuevas funciones",
      body: "Complete Data Sync And Conflict Handling",
      hidden: "完整数据同步与冲突处理",
    },
  ] satisfies Array<{
    language: "zh" | "zh-TW" | "en" | "ja" | "fr" | "de" | "es";
    category: string;
    body: string;
    hidden: string;
  }>)(
    "renders the published 0.6.0 notes for $language",
    async ({ language, category, body, hidden }) => {
      expect(publishedNotes).toBeTruthy();
      const { container } = await renderWithI18n(
        <UpdateReleaseNotes notes={publishedNotes} />,
        { language },
      );
      expect(screen.getByRole("heading", { name: category })).toBeVisible();
      expect(screen.getByText(body)).toBeVisible();
      expect(screen.queryByText(hidden)).not.toBeInTheDocument();
      expect(screen.getAllByRole("heading", { level: 3 })).toHaveLength(3);
      expect(screen.getAllByRole("listitem")).toHaveLength(16);
      expect(container.querySelector("li ul")).toBeNull();
    },
  );

  it("updates categories and bodies when the open dialog's language changes", async () => {
    const { i18n } = await renderWithI18n(
      <UpdateReleaseNotes notes={bilingualNotes} />,
    );
    expect(screen.getByRole("heading", { name: "Bug fixes" })).toBeVisible();
    expect(screen.getByRole("heading", { name: "Improvements" })).toBeVisible();
    expect(screen.getByRole("link", { name: "Guide" })).toHaveAttribute(
      "href",
      "https://example.com/help",
    );
    await act(async () => {
      await i18n.changeLanguage("zh");
    });
    expect(screen.getByRole("heading", { name: "问题修复" })).toBeVisible();
    expect(screen.getByRole("heading", { name: "优化" })).toBeVisible();
    expect(screen.getByText("搜索")).toBeVisible();
    expect(screen.queryByText("Search")).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "说明" })).toHaveAttribute(
      "href",
      "https://example.com/help",
    );
    expect(screen.getByText("搜索代码").tagName).toBe("CODE");
    await act(async () => {
      await i18n.changeLanguage("en");
    });
    expect(screen.getByText("Search")).toBeVisible();
    expect(screen.queryByText("搜索")).not.toBeInTheDocument();
  });

  it("retains unpaired notes, ordinary lists, shared blocks and Markdown safety", async () => {
    const notes = `### 新功能 / Features

- **中文独有**：保留原文。
- **English only**: Keep this item.
- **操作步骤**：按顺序执行。
  - First step
  - Second step
- **图像**：查看示例。
  - **Images**: View example.

  ![Safe badge](https://img.shields.io/badge/release-stable-blue)

  ![Blocked image](https://example.com/tracker.png)

  \`\`\`md
  ### 新功能 / Features
  - **原始代码**：不应翻译。
    - **Raw code**: Do not translate.
  \`\`\`

[Unsafe link](javascript:alert(1))

### Custom section

- **原始内容**：保留。
  - **Original content**: Retain.
`;
    const { container } = await renderWithI18n(
      <UpdateReleaseNotes notes={notes} />,
    );
    expect(screen.getByText("中文独有")).toBeVisible();
    expect(screen.getByText("English only")).toBeVisible();
    expect(screen.getByText("First step")).toBeVisible();
    expect(screen.getByText("Second step")).toBeVisible();
    expect(screen.getByText("Images")).toBeVisible();
    expect(screen.queryByText("图像")).not.toBeInTheDocument();
    expect(screen.getByRole("img", { name: "Safe badge" })).toHaveAttribute(
      "referrerpolicy",
      "no-referrer",
    );
    expect(
      screen.queryByRole("img", { name: "Blocked image" }),
    ).not.toBeInTheDocument();
    expect(screen.getByText("Blocked image")).toBeVisible();
    expect(container.querySelector("pre code")).toHaveTextContent("原始代码");
    expect(container.querySelector("pre code")).toHaveTextContent("Raw code");
    expect(
      screen.queryByRole("link", { name: "Unsafe link" }),
    ).not.toBeInTheDocument();
    expect(screen.getByText("原始内容")).toBeVisible();
    expect(screen.getByText("Original content")).toBeVisible();
  });

  it.each([
    ["Added", "New features"],
    ["Fixed", "Bug fixes"],
    ["Changed", "Improvements"],
    ["Maintenance", "Maintenance"],
    ["Security", "Security"],
    ["Upgrade Notes", "Upgrade notes"],
    ["Architecture", "Architecture"],
  ])(
    "localizes the existing %s category without removing single-language content",
    async (source, label) => {
      await renderWithI18n(
        <UpdateReleaseNotes
          notes={`### ${source}\n\n- Original release item`}
        />,
      );
      expect(screen.getByRole("heading", { name: label })).toBeVisible();
      expect(screen.getByText("Original release item")).toBeVisible();
    },
  );

  it("localizes v0.6.4 legacy variant headings cleanly in both Chinese and English", async () => {
    const legacyV064Notes = `### 新功能与改进 / Features and improvements

- **多模态 Prompt 商店**：新增独立 Prompt 商店。
  - **Multimodal Prompt Store**: Added a dedicated Prompt Store.

### 性能优化 / Performance

- **全链路读写与列表响应提速**：减少整库重写。
  - **Faster storage writes and UI responsiveness**: Reduced redundant rewrites.

### 问题修复 / Fixes

- **更新器可靠性**：先校验平台更新清单。
  - **Updater reliability**: Verified platform update manifests first.
`;

    const zhRender = await renderWithI18n(
      <UpdateReleaseNotes notes={legacyV064Notes} />,
      { language: "zh" },
    );
    expect(screen.getByRole("heading", { name: "新功能" })).toBeVisible();
    expect(screen.getByRole("heading", { name: "优化" })).toBeVisible();
    expect(screen.getByRole("heading", { name: "问题修复" })).toBeVisible();
    expect(screen.getByText("多模态 Prompt 商店")).toBeVisible();
    expect(screen.getByText("全链路读写与列表响应提速")).toBeVisible();
    expect(screen.queryByText("Multimodal Prompt Store")).not.toBeInTheDocument();
    expect(
      screen.queryByText("Faster storage writes and UI responsiveness"),
    ).not.toBeInTheDocument();
    expect(zhRender.container.querySelector("li ul")).toBeNull();

    zhRender.unmount();

    const enRender = await renderWithI18n(
      <UpdateReleaseNotes notes={legacyV064Notes} />,
      { language: "en" },
    );
    expect(screen.getByRole("heading", { name: "New features" })).toBeVisible();
    expect(screen.getByRole("heading", { name: "Improvements" })).toBeVisible();
    expect(screen.getByRole("heading", { name: "Bug fixes" })).toBeVisible();
    expect(screen.getByText("Multimodal Prompt Store")).toBeVisible();
    expect(
      screen.getByText("Faster storage writes and UI responsiveness"),
    ).toBeVisible();
    expect(screen.queryByText("多模态 Prompt 商店")).not.toBeInTheDocument();
    expect(
      screen.queryByText("全链路读写与列表响应提速"),
    ).not.toBeInTheDocument();
    expect(enRender.container.querySelector("li ul")).toBeNull();
  });

  it("renders the published 0.6.4 whitelisted CHANGELOG section without mixed-language leaks", async () => {
    const v064Notes = extractReleaseSection(
      readFileSync(resolve(__dirname, "../../../../../CHANGELOG.md"), "utf8"),
      "0.6.4",
    );
    expect(v064Notes).toBeTruthy();

    const zhRender = await renderWithI18n(
      <UpdateReleaseNotes notes={v064Notes} />,
      { language: "zh" },
    );
    expect(screen.getAllByRole("heading", { level: 3 })).toHaveLength(3);
    expect(screen.getAllByRole("listitem")).toHaveLength(11);
    expect(zhRender.container.querySelector("li ul")).toBeNull();
    expect(screen.getByText("多模态 Prompt 商店")).toBeVisible();
    expect(screen.queryByText("Multimodal Prompt Store")).not.toBeInTheDocument();

    zhRender.unmount();

    const enRender = await renderWithI18n(
      <UpdateReleaseNotes notes={v064Notes} />,
      { language: "en" },
    );
    expect(screen.getAllByRole("heading", { level: 3 })).toHaveLength(3);
    expect(screen.getAllByRole("listitem")).toHaveLength(11);
    expect(enRender.container.querySelector("li ul")).toBeNull();
    expect(screen.getByText("Multimodal Prompt Store")).toBeVisible();
    expect(screen.queryByText("多模态 Prompt 商店")).not.toBeInTheDocument();
    expect(/\p{Script=Han}/u.test(enRender.container.textContent ?? "")).toBe(
      false,
    );
  });

  it("projects unbolded bilingual nested list items cleanly in both Chinese and English", async () => {
    const unboldedBilingualNotes = `### 新功能 / Features

- 桌面端可选择视频模型，添加参考素材并生成视频提示词。
  - Select a video model, add reference media and generate video prompts on desktop.
- 在 WebDAV 设置的“备份版本”中，可按时间和版本标识恢复工作区备份。
  - In WebDAV settings, open **Backup versions** to restore a workspace backup by timestamp and version ID.
- 仅中文嵌套说明：
  - 这是中文子项，不应被误判为英文译文。
`;

    const zhRender = await renderWithI18n(
      <UpdateReleaseNotes notes={unboldedBilingualNotes} />,
      { language: "zh" },
    );
    expect(
      screen.getByText("桌面端可选择视频模型，添加参考素材并生成视频提示词。"),
    ).toBeVisible();
    expect(
      screen.queryByText(/Select a video model/),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByText(/In WebDAV settings/),
    ).not.toBeInTheDocument();
    expect(
      screen.getByText("这是中文子项，不应被误判为英文译文。"),
    ).toBeVisible();

    zhRender.unmount();

    await renderWithI18n(
      <UpdateReleaseNotes notes={unboldedBilingualNotes} />,
      { language: "en" },
    );
    expect(
      screen.getByText(
        "Select a video model, add reference media and generate video prompts on desktop.",
      ),
    ).toBeVisible();
    expect(screen.getByText("Backup versions")).toBeVisible();
    expect(
      screen.queryByText(/桌面端可选择视频模型/),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByText(/在 WebDAV 设置的/),
    ).not.toBeInTheDocument();
  });

  it("splits v0.6.5+ block-separated notes by <!-- lang:zh --> without relying on category whitelists", async () => {
    const blockSplitNotes = `## [0.6.5] - 2026-12-20

### Community Ecosystem

- **Community Store**: Browse and import shared prompts, rules, and MCP configs.
- Plain English highlight without bold prefix.

### Bug Fixes

- **Updater Dialog**: Fixed mixed-language headings cleanly.

---

<!-- lang:zh -->

### 社区生态

- **社区商店**：浏览并一键导入社区分享的 Prompt、Rules 与脱敏 MCP。
- 无加粗前缀的中文亮点条目。

### 问题修复

- **更新弹窗**：彻底修复更新日志中英混排问题。
`;

    const zhRender = await renderWithI18n(
      <UpdateReleaseNotes notes={blockSplitNotes} />,
      { language: "zh" },
    );
    expect(screen.getByRole("heading", { name: "社区生态" })).toBeVisible();
    expect(screen.getByRole("heading", { name: "问题修复" })).toBeVisible();
    expect(screen.getByText("社区商店")).toBeVisible();
    expect(screen.getByText("无加粗前缀的中文亮点条目。")).toBeVisible();
    expect(screen.getByText("更新弹窗")).toBeVisible();
    expect(
      screen.queryByRole("heading", { name: "Community Ecosystem" }),
    ).not.toBeInTheDocument();
    expect(screen.queryByText("Community Store")).not.toBeInTheDocument();
    expect(
      screen.queryByText("Plain English highlight without bold prefix."),
    ).not.toBeInTheDocument();
    expect(zhRender.container.querySelector("hr")).toBeNull();
    // Custom heading still receives card styling for bold entries
    expect(
      screen.getByText("社区商店").closest("p")?.className,
    ).toContain("font-semibold");

    zhRender.unmount();

    const enRender = await renderWithI18n(
      <UpdateReleaseNotes notes={blockSplitNotes} />,
      { language: "en" },
    );
    expect(
      screen.getByRole("heading", { name: "Community Ecosystem" }),
    ).toBeVisible();
    expect(screen.getByRole("heading", { name: "Bug Fixes" })).toBeVisible();
    expect(screen.getByText("Community Store")).toBeVisible();
    expect(
      screen.getByText("Plain English highlight without bold prefix."),
    ).toBeVisible();
    expect(screen.getByText("Updater Dialog")).toBeVisible();
    expect(
      screen.queryByRole("heading", { name: "社区生态" }),
    ).not.toBeInTheDocument();
    expect(screen.queryByText("社区商店")).not.toBeInTheDocument();
    expect(enRender.container.querySelector("hr")).toBeNull();
    expect(/\p{Script=Han}/u.test(enRender.container.textContent ?? "")).toBe(
      false,
    );
  });

  it("does not mis-split single-language notes or code blocks containing <!-- lang:zh -->", async () => {
    const singleLanguageNotes = `### 新功能

- **纯中文说明**：这段日志没有切分标记，应完整保留。

\`\`\`md
<!-- lang:zh -->
示例注释位于代码块内，不应触发切分。
\`\`\`
`;

    const { container } = await renderWithI18n(
      <UpdateReleaseNotes notes={singleLanguageNotes} />,
      { language: "en" },
    );
    expect(screen.getByRole("heading", { name: "新功能" })).toBeVisible();
    expect(screen.getByText("纯中文说明")).toBeVisible();
    expect(container.querySelector("pre code")).toHaveTextContent(
      "<!-- lang:zh -->",
    );
  });
});
