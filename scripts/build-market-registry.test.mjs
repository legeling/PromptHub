import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  adaptGithubTopicDiscoveryPayload,
  adaptMarketplaceJsonPayload,
  adaptMcpRegistryPayload,
  adaptSkillsShPayload,
  buildMarketRegistryDist,
  computeBufferSha256,
  validatePromptPackageDirectory,
} from "./build-market-registry.mjs";

const TEMP_DIR_PREFIX = "prompthub-registry-builder-test-";

/**
 * 创建隔离的社区注册表临时目录。
 *
 * @returns {string} 临时根目录路径
 * @throws {Error} 当目录创建失败时抛出异常
 */
function createTempRegistryRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), TEMP_DIR_PREFIX));
}

test("validates prompt packages, computes media sha256, and writes dist/prompts-index.json", () => {
  const root = createTempRegistryRoot();

  try {
    const promptDir = path.join(root, "prompts", "studio-shot");
    const mediaDir = path.join(promptDir, "media");
    fs.mkdirSync(mediaDir, {
      recursive: true,
    });

    const coverBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);
    const coverSha = computeBufferSha256(coverBytes);
    fs.writeFileSync(path.join(mediaDir, "cover.png"), coverBytes);

    fs.writeFileSync(
      path.join(promptDir, "prompt.json"),
      JSON.stringify({
        schemaVersion: 1,
        id: "studio-shot",
        promptType: "image",
        title: {
          zh: "静物棚拍",
          en: "Studio Shot",
        },
        description: {
          zh: "电商棚拍模板",
          en: "E-commerce product photo template",
        },
        systemPrompt: {
          zh: "",
          en: "",
        },
        userPrompt: {
          zh: "拍摄 {{产品}}",
          en: "Photo of {{product}}",
        },
        variables: [
          {
            name: "产品",
            defaultValue: "香水瓶",
          },
        ],
        tags: ["product", "photography"],
        recommendedModels: ["gpt-image-1"],
        aspectRatio: "4:5",
        media: {
          cover: "media/cover.png",
          examples: [
            {
              kind: "image",
              path: "media/cover.png",
              sha256: coverSha,
              caption: "默认效果",
            },
          ],
        },
        author: {
          name: "prompthub-team",
          url: "https://github.com/legeling",
        },
        license: "CC-BY-4.0",
        trust: "curated",
      }),
      "utf8",
    );

    const built = buildMarketRegistryDist(root, {
      version: "1.0.0",
    });

    assert.equal(built.promptCount, 1);
    assert.equal(built.copiedMediaCount, 1);
    const indexDoc = JSON.parse(fs.readFileSync(built.promptsIndexPath, "utf8"));
    assert.equal(indexDoc.items.length, 1);
    assert.equal(indexDoc.items[0].coverSha256, coverSha);
    assert.equal(
      indexDoc.items[0].media.cover,
      "prompts/studio-shot/media/cover.png",
    );
    assert.equal(indexDoc.items[0].media.examples[0].sha256, coverSha);

    const distMediaFile = path.join(
      built.mediaDir,
      indexDoc.items[0].media.cover,
    );
    assert.equal(fs.existsSync(distMediaFile), true);
    assert.equal(
      computeBufferSha256(fs.readFileSync(distMediaFile)),
      coverSha,
    );
  } finally {
    fs.rmSync(root, {
      recursive: true,
      force: true,
    });
  }
});

test("rejects mismatched sha256, path traversal, and missing video cover", () => {
  const root = createTempRegistryRoot();

  try {
    const badVideoDir = path.join(root, "prompts", "bad-video");
    fs.mkdirSync(badVideoDir, {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(badVideoDir, "prompt.json"),
      JSON.stringify({
        schemaVersion: 1,
        id: "bad-video",
        promptType: "video",
        title: {
          zh: "缺少封面视频",
          en: "Missing Cover Video",
        },
        description: {
          zh: "测试拒绝",
          en: "Test rejection",
        },
        userPrompt: {
          zh: "航拍镜头",
          en: "Aerial shot",
        },
        author: {
          name: "tester",
        },
      }),
      "utf8",
    );

    assert.throws(
      () => validatePromptPackageDirectory(badVideoDir, "bad-video"),
      /must declare media\.cover/,
    );

    const traversalDir = path.join(root, "prompts", "bad-path");
    fs.mkdirSync(traversalDir, {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(traversalDir, "prompt.json"),
      JSON.stringify({
        schemaVersion: 1,
        id: "bad-path",
        promptType: "image",
        title: {
          zh: "越界测试",
          en: "Traversal",
        },
        description: {
          zh: "越界测试",
          en: "Traversal",
        },
        userPrompt: {
          zh: "测试",
          en: "Test",
        },
        media: {
          cover: "../outside.png",
        },
        author: {
          name: "tester",
        },
      }),
      "utf8",
    );

    assert.throws(
      () => validatePromptPackageDirectory(traversalDir, "bad-path"),
      /Path traversal/,
    );

    const outsideDir = createTempRegistryRoot();
    try {
      const outsidePng = path.join(outsideDir, "cover.png");
      fs.writeFileSync(
        outsidePng,
        Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
      );

      const symlinkMediaPromptDir = path.join(
        root,
        "prompts",
        "symlink-media-parent",
      );
      fs.mkdirSync(symlinkMediaPromptDir, {
        recursive: true,
      });
      fs.symlinkSync(outsideDir, path.join(symlinkMediaPromptDir, "media"));
      fs.writeFileSync(
        path.join(symlinkMediaPromptDir, "prompt.json"),
        JSON.stringify({
          schemaVersion: 1,
          id: "symlink-media-parent",
          promptType: "image",
          title: {
            zh: "软链父目录测试",
            en: "Symlink Media Parent",
          },
          description: {
            zh: "测试拒绝软链父目录",
            en: "Reject symlinked media dir",
          },
          userPrompt: {
            zh: "测试",
            en: "Test",
          },
          media: {
            cover: "media/cover.png",
          },
          author: {
            name: "tester",
          },
        }),
        "utf8",
      );

      assert.throws(
        () =>
          validatePromptPackageDirectory(
            symlinkMediaPromptDir,
            "symlink-media-parent",
            root,
          ),
        /symlink|escapes/i,
      );
    } finally {
      fs.rmSync(outsideDir, {
        recursive: true,
        force: true,
      });
    }
  } finally {
    fs.rmSync(root, {
      recursive: true,
      force: true,
    });
  }
});

test("adapts upstream registries and filters archived/fork repos in GitHub Topic discovery", () => {
  const mcpItems = adaptMcpRegistryPayload({
    servers: [
      {
        name: "io.github.modelcontextprotocol/filesystem",
        description: "Local filesystem MCP server",
        repository: {
          url: "https://github.com/modelcontextprotocol/servers",
        },
        tags: ["filesystem"],
      },
      {
        name: "io.github.unsafe/js-link",
        description: "Unsafe homepage",
        repository: {
          url: "javascript:alert(1)",
        },
      },
    ],
  });
  assert.equal(mcpItems.length, 2);
  assert.equal(mcpItems[0].trust, "upstream");
  assert.equal(mcpItems[0].domain, "mcp");
  assert.equal(mcpItems[1].homepageUrl, undefined);

  const skillItems = adaptSkillsShPayload({
    skills: [
      {
        slug: "frontend-design",
        name: "Frontend Design",
        description: "UI design guidance",
        url: "file:///etc/passwd",
        installs: 1200,
      },
    ],
  });
  assert.equal(skillItems.length, 1);
  assert.equal(skillItems[0].trust, "upstream");
  assert.equal(skillItems[0].installCount, 1200);
  assert.equal(skillItems[0].homepageUrl, undefined);

  const pluginItems = adaptMarketplaceJsonPayload(
    {
      plugins: [
        {
          name: "Codex Starter Pack",
          description: "Official plugin pack",
          homepage: "data:text/html,<script>alert(1)</script>",
          keywords: ["codex"],
        },
      ],
    },
    "openai/codex-marketplace",
  );
  assert.equal(pluginItems.length, 1);
  assert.equal(pluginItems[0].trust, "upstream");
  assert.equal(pluginItems[0].homepageUrl, undefined);

  const topicItems = adaptGithubTopicDiscoveryPayload(
    {
      items: [
        {
          full_name: "community/active-prompts",
          description: "Active community prompts",
          archived: false,
          fork: false,
          html_url: "https://github.com/community/active-prompts",
          topics: ["prompthub-prompt"],
        },
        {
          full_name: "community/archived-repo",
          archived: true,
          fork: false,
        },
        {
          full_name: "community/forked-repo",
          archived: false,
          fork: true,
        },
      ],
    },
    "prompt",
  );
  assert.equal(topicItems.length, 1);
  assert.equal(topicItems[0].trust, "unreviewed");
  assert.equal(topicItems[0].name, "community/active-prompts");
});
