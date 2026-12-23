import { describe, expect, it } from "vitest";
import type { Folder, PromptSummary } from "@prompthub/shared/types";
import {
  filterVisiblePrompts,
  getPromptSearchExplainSource,
  getPromptSearchMatchSources,
} from "../../../src/renderer/services/prompt-filter";

const folders: Folder[] = [
  {
    id: "folder-a",
    name: "Folder A",
    parentId: null,
    order: 0,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  },
];

function createPromptSummary(
  id: string,
  overrides: Partial<PromptSummary> = {},
): PromptSummary {
  return {
    id,
    title: `Prompt ${id}`,
    description: null,
    promptType: "text",
    tags: [],
    folderId: "folder-a",
    parentId: null,
    order: 0,
    images: [],
    videos: [],
    isFavorite: false,
    isPinned: false,
    version: 1,
    currentVersion: 1,
    usageCount: 0,
    source: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("prompt-filter Unicode NFC/NFD and non-ASCII case normalization (#31)", () => {
  it("normalizes Unicode NFC/NFD and non-ASCII case across filtering, ranking, match sources, and explain labels", () => {
    const cafeTitlePrompt = createPromptSummary("cafe-title", {
      title: "CAFÉ 夏季菜单",
      description: "冷萃新品",
      tags: ["FAÇADE"],
    });
    const cafeNfdTitlePrompt = createPromptSummary("cafe-nfd-title", {
      title: "CAFE\u0301 NFD 档案",
      description: "U\u0308BER 描述",
      tags: ["N\u0303OÑO"],
    });
    const cafeBodyPrompt = createPromptSummary("cafe-body", {
      title: "法文校对",
      description: "品牌校对",
      tags: ["МОСКВА"],
    });

    const allPrompts = [cafeTitlePrompt, cafeNfdTitlePrompt, cafeBodyPrompt];
    const cafeFullTextIds = new Set([
      cafeTitlePrompt.id,
      cafeNfdTitlePrompt.id,
      cafeBodyPrompt.id,
    ]);

    for (const query of ["CAFÉ", "café", "Café", "CAFE\u0301", "cafe\u0301"]) {
      const visible = filterVisiblePrompts({
        prompts: allPrompts,
        selectedFolderId: null,
        folders,
        unlockedFolderIds: new Set<string>(),
        searchQuery: query,
        promptTypeFilter: "all",
        fullTextMatchedIds: cafeFullTextIds,
      });
      expect(visible.map((item) => item.id)).toEqual([
        "cafe-title",
        "cafe-nfd-title",
        "cafe-body",
      ]);

      // NFD 标题用 NFC 词查询必须识别为标题命中，绝不误标为 content
      expect(
        getPromptSearchMatchSources(cafeNfdTitlePrompt, query, cafeFullTextIds),
      ).toEqual(["title"]);
      expect(
        getPromptSearchExplainSource(
          cafeNfdTitlePrompt,
          query,
          cafeFullTextIds,
        ),
      ).toBeNull();

      // 纯正文命中准确标注为 content
      expect(
        getPromptSearchExplainSource(cafeBodyPrompt, query, cafeFullTextIds),
      ).toBe("content");
    }

    // 多词跨字段 AND（CAFÉ 原文）与非 ASCII 描述/标签解释来源一致性
    const multiFullTextIds = new Set([cafeBodyPrompt.id]);
    expect(
      filterVisiblePrompts({
        prompts: allPrompts,
        selectedFolderId: null,
        folders,
        unlockedFolderIds: new Set<string>(),
        searchQuery: "CAFÉ 原文",
        promptTypeFilter: "all",
        fullTextMatchedIds: multiFullTextIds,
      }).map((item) => item.id),
    ).toEqual(["cafe-body"]);
    expect(
      getPromptSearchExplainSource(
        cafeBodyPrompt,
        "CAFÉ 原文",
        multiFullTextIds,
      ),
    ).toBe("content");

    // 德语 ÜBER（NFD 描述）、西语 ÑOÑO（NFD 标签）及西里尔 МОСКВА（大写标签）解释来源准确
    expect(
      getPromptSearchExplainSource(
        cafeNfdTitlePrompt,
        "über",
        new Set([cafeNfdTitlePrompt.id]),
      ),
    ).toBe("description");
    expect(
      getPromptSearchExplainSource(
        cafeNfdTitlePrompt,
        "ñoño",
        new Set([cafeNfdTitlePrompt.id]),
      ),
    ).toBe("tag");
    expect(
      getPromptSearchExplainSource(
        cafeBodyPrompt,
        "москва",
        new Set([cafeBodyPrompt.id]),
      ),
    ).toBe("tag");
  });

  it("folds Greek final sigma consistently across filtering, ranking, match sources, explain labels, and multi-field AND", () => {
    const greekTitlePrompt = createPromptSummary("greek-title", {
      title: "ΚΟΣΜΟΣ 标题",
      description: "标题专属描述",
      tags: ["希腊标题"],
    });
    const greekTagPrompt = createPromptSummary("greek-tag", {
      title: "希腊标签样本",
      description: "标签专属描述",
      tags: ["ΚΟΣΜΟΣ"],
    });
    const greekBodyPrompt = createPromptSummary("greek-body", {
      title: "希腊正文样本",
      description: "正文专属描述",
      tags: ["希腊正文"],
    });
    const cafeGuardPrompt = createPromptSummary("cafe-guard", {
      title: "CAFÉ 重音保留对照",
      description: "仅包含带重音 CAFÉ",
      tags: ["CAFÉ"],
    });

    const allPrompts = [
      greekBodyPrompt,
      greekTagPrompt,
      greekTitlePrompt,
      cafeGuardPrompt,
    ];
    const greekFullTextIds = new Set([
      greekTitlePrompt.id,
      greekTagPrompt.id,
      greekBodyPrompt.id,
    ]);
    const sigmaQueries = [
      "ΚΟΣΜΟΣ",
      "κοσμος",
      "ΚΟΣ",
      "κοσ",
      "κος",
      "ΚοΣ",
      "κοΣ",
      "ΟΣ",
      "Σ",
      "ς",
      "σ",
    ];

    for (const query of sigmaQueries) {
      const visible = filterVisiblePrompts({
        prompts: allPrompts,
        selectedFolderId: null,
        folders,
        unlockedFolderIds: new Set<string>(),
        searchQuery: query,
        promptTypeFilter: "all",
        fullTextMatchedIds: greekFullTextIds,
      });
      expect(visible.map((item) => item.id)).toEqual([
        "greek-title",
        "greek-tag",
        "greek-body",
      ]);

      expect(
        getPromptSearchMatchSources(greekTitlePrompt, query, greekFullTextIds),
      ).toEqual(["title"]);
      expect(
        getPromptSearchExplainSource(greekTitlePrompt, query, greekFullTextIds),
      ).toBeNull();

      expect(
        getPromptSearchMatchSources(greekTagPrompt, query, greekFullTextIds),
      ).toEqual(["tag"]);
      expect(
        getPromptSearchExplainSource(greekTagPrompt, query, greekFullTextIds),
      ).toBe("tag");

      expect(
        getPromptSearchMatchSources(greekBodyPrompt, query, greekFullTextIds),
      ).toEqual(["content"]);
      expect(
        getPromptSearchExplainSource(greekBodyPrompt, query, greekFullTextIds),
      ).toBe("content");
    }

    // 多词跨字段 AND 命中与来源解释一致性
    expect(
      filterVisiblePrompts({
        prompts: allPrompts,
        selectedFolderId: null,
        folders,
        unlockedFolderIds: new Set<string>(),
        searchQuery: "ΚΟΣ 标题专属描述",
        promptTypeFilter: "all",
        fullTextMatchedIds: new Set([greekTitlePrompt.id]),
      }).map((item) => item.id),
    ).toEqual(["greek-title"]);
    expect(
      getPromptSearchExplainSource(
        greekTitlePrompt,
        "ΚΟΣ 标题专属描述",
        new Set([greekTitlePrompt.id]),
      ),
    ).toBe("description");

    expect(
      filterVisiblePrompts({
        prompts: allPrompts,
        selectedFolderId: null,
        folders,
        unlockedFolderIds: new Set<string>(),
        searchQuery: "κος 标签专属描述",
        promptTypeFilter: "all",
        fullTextMatchedIds: new Set([greekTagPrompt.id]),
      }).map((item) => item.id),
    ).toEqual(["greek-tag"]);
    expect(
      getPromptSearchExplainSource(
        greekTagPrompt,
        "κος 标签专属描述",
        new Set([greekTagPrompt.id]),
      ),
    ).toBe("tag");

    for (const multiQuery of ["ΚοΣ 正文暗词", "κοΣ 正文暗词"]) {
      const bodyOnlyIds = new Set([greekBodyPrompt.id]);
      expect(
        filterVisiblePrompts({
          prompts: allPrompts,
          selectedFolderId: null,
          folders,
          unlockedFolderIds: new Set<string>(),
          searchQuery: multiQuery,
          promptTypeFilter: "all",
          fullTextMatchedIds: bodyOnlyIds,
        }).map((item) => item.id),
      ).toEqual(["greek-body"]);
      expect(
        getPromptSearchExplainSource(greekBodyPrompt, multiQuery, bodyOnlyIds),
      ).toBe("content");
    }

    // 保留重音区分：无重音 cafe 仍不误召 CAFÉ
    expect(
      filterVisiblePrompts({
        prompts: allPrompts,
        selectedFolderId: null,
        folders,
        unlockedFolderIds: new Set<string>(),
        searchQuery: "cafe",
        promptTypeFilter: "all",
        fullTextMatchedIds: new Set<string>(),
      }),
    ).toEqual([]);
  });
});
