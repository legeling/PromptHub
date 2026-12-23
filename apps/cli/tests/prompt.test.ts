import fs from "fs";
import path from "path";

import { afterEach, describe, expect, it } from "vitest";

import { closeDatabase, resetRuntimePaths } from "@prompthub/core";

import { execCli, makeTempRoot, withDataDir } from "./helpers/cli-harness";

describe("prompt CLI commands", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    closeDatabase();
    resetRuntimePaths();
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("supports CJK arbitrary substrings across title/body/notes, English fields, LIKE escaping, JSON tag safety, and multi-word cross-field AND", async () => {
    const args = [...withDataDir(makeTempRoot(tempDirs)), "prompt"];
    const early = "灯具盘点早班";
    const late = "灯具盘点晚班";
    for (const [title, body, tag] of [
      [early, "检修 当日 记录", "早班"],
      [late, "检修 夜间 记录", "晚班"],
      ["其他清单", "灯具盘点备用", "其他"],
      ["其他班次", "库存盘点", "其他"],
    ]) {
      const result = await execCli([
        ...args,
        "create",
        "--title",
        title,
        "--user-prompt",
        body,
        "--tags",
        tag,
      ]);
      expect(result.exitCode).toBe(0);
    }

    const richCreate = await execCli([
      ...args,
      "create",
      "--title",
      "视觉生成模板",
      "--system-prompt",
      "Strict compliance reviewer",
      "--user-prompt",
      "cyberpunk neon rain --ar 16:9 rate 100% snake_case",
      "--notes",
      "夜景海报专用备注",
      "--tags",
      "poster,neon",
    ]);
    expect(richCreate.exitCode).toBe(0);

    const wildcardNoise = await execCli([
      ...args,
      "create",
      "--title",
      "通配对照",
      "--user-prompt",
      "rate 1000 snakeXcase",
      "--tags",
      "plain",
    ]);
    expect(wildcardNoise.exitCode).toBe(0);

    async function titles(...filters: string[]) {
      const result = await execCli([...args, "search", ...filters]);
      expect(result.exitCode).toBe(0);
      return result.json.map((prompt: { title: string }) => prompt.title).sort();
    }

    // 统一全文子串口径：命中标题前缀与正文中的「灯具盘点」
    expect(await titles("灯具盘点")).toEqual([early, late, "其他清单"].sort());
    // 中文标题句中与结尾子串
    expect(await titles("盘点晚班")).toEqual([late]);
    expect(await titles("点早")).toEqual([early]);
    // 中文正文任意子串
    expect(await titles("备用")).toEqual(["其他清单"]);
    // 英文正文、系统提示词、备注与符号参数（大小写不敏感，含 `--` 终结符传参）
    expect(await titles("neon --AR 16:9")).toEqual(["视觉生成模板"]);
    expect(await titles("--", "--AR 16:9")).toEqual(["视觉生成模板"]);
    expect(await titles("strict compliance")).toEqual(["视觉生成模板"]);
    expect(await titles("夜景海报")).toEqual(["视觉生成模板"]);
    // LIKE 通配符安全转义（% / _ 不误匹配 1000 / snakeXcase）
    expect(await titles("100%")).toEqual(["视觉生成模板"]);
    expect(await titles("snake_case")).toEqual(["视觉生成模板"]);
    // JSON tags 语法字符不误命中普通标签记录
    expect(await titles("[")).toEqual([]);
    expect(await titles(",")).toEqual([]);
    expect(await titles('"')).toEqual([]);
    // 组合标签与多词跨字段严格 AND
    expect(await titles("灯具盘点", "--tags", "晚班")).toEqual([late]);
    expect(await titles(late)).toEqual([late]);
    expect(await titles("--tags", "晚班")).toEqual([late]);
    expect(await titles("记录 灯具盘点 夜间")).toEqual([late]);
    expect(await titles("检修 记录")).toEqual([early, late]);
    expect(await titles("晚班 当日")).toEqual([]);
    expect(await titles("视觉 夜景海报 --ar")).toEqual(["视觉生成模板"]);
    expect(await titles("库存盘点")).toEqual(["其他班次"]);
    expect(await titles('灯具盘点" OR 其他班次')).toEqual([]);
  });

  it("preserves literal flag-like terms after `--` and merges multiple positional terms with strict AND", async () => {
    const dataArgs = withDataDir(makeTempRoot(tempDirs));
    const args = [...dataArgs, "prompt"];

    const createRecord = async (
      title: string,
      userPrompt: string,
      tags: string,
    ): Promise<string> => {
      const created = await execCli([
        ...args,
        "create",
        "--title",
        title,
        "--user-prompt",
        userPrompt,
        "--tags",
        tags,
      ]);
      expect(created.exitCode).toBe(0);
      return created.json.id as string;
    };

    const idA = await createRecord(
      "双语合同模板",
      "专业翻译合同条款 --ar 16:9",
      "晚班",
    );
    const idB = await createRecord(
      "宽幅画作模板",
      "cinema frame --ar 4:3",
      "早班",
    );
    const idC = await createRecord(
      "参数手册条目",
      "支持字面量 --full --summary --help -h --quiet --output 与翻译说明",
      "文档",
    );
    const idD = await createRecord(
      "晚班参数条目",
      "夜间巡检 --ar 1:1",
      "晚班",
    );
    await createRecord("无关对照组", "ordinary plain content", "其他");

    async function searchIds(...searchArgs: string[]): Promise<string[]> {
      const result = await execCli([...args, "search", ...searchArgs]);
      expect(result.exitCode).toBe(0);
      expect(Array.isArray(result.json)).toBe(true);
      return result.json.map((prompt: { id: string }) => prompt.id).sort();
    }

    // `--` 后的全局/帮助/输出选项名必须作为字面量搜索词，绝不被吞掉导致退回全库
    expect(await searchIds("--", "--full")).toEqual([idC]);
    expect(await searchIds("--", "--summary")).toEqual([idC]);
    expect(await searchIds("--", "--help")).toEqual([idC]);
    expect(await searchIds("--", "-h")).toEqual([idC]);
    expect(await searchIds("--", "--quiet")).toEqual([idC]);
    expect(await searchIds("--", "--output")).toEqual([idC]);

    // `--` 前的全局选项生效，同时 `--` 后的同类选项名保持字面量检索
    const fullAndLiteral = await execCli([
      ...dataArgs,
      "--full",
      "prompt",
      "search",
      "--",
      "--summary",
    ]);
    expect(fullAndLiteral.exitCode).toBe(0);
    expect(fullAndLiteral.json).toHaveLength(1);
    expect(fullAndLiteral.json[0].id).toBe(idC);
    expect(fullAndLiteral.json[0].userPrompt).toContain("--summary");

    // `--` 后多段不加引号字面量按空格合并为多词 AND（仅命中 A，不误命中 B）
    expect(await searchIds("--", "--ar", "16:9")).toEqual([idA]);

    // 结构化筛选在 `--` 前生效，字面量在 `--` 后生效
    expect(await searchIds("--tags", "晚班", "--", "--ar")).toEqual(
      [idA, idD].sort(),
    );
    expect(await searchIds("--tags", "晚班", "--", "--ar", "16:9")).toEqual([
      idA,
    ]);

    // 不加引号的多位置搜索词按空格合并为多词严格 AND（仅命中同时含「翻译」与「合同」的 A，排除只含「翻译」的 C）
    expect(await searchIds("翻译", "合同")).toEqual([idA]);
    expect(
      await searchIds("翻译", "--tags", "晚班", "合同", "--", "--ar"),
    ).toEqual([idA]);

    // `--` 前的未知选项仍严格报用法错误
    const badOpt = await execCli([...args, "search", "--tag", "晚班"]);
    expect(badOpt.exitCode).toBe(2);
  });

  it("matches non-ASCII Unicode case variants, NFC/NFD forms, and multi-word cross-field AND consistently in CLI search", async () => {
    const dataArgs = withDataDir(makeTempRoot(tempDirs));
    const args = [...dataArgs, "prompt"];

    const createRecord = async (
      title: string,
      userPrompt: string,
      tags: string,
      notes?: string,
    ): Promise<string> => {
      const cmd = [
        ...args,
        "create",
        "--title",
        title,
        "--user-prompt",
        userPrompt,
        "--tags",
        tags,
      ];
      if (notes !== undefined) {
        cmd.push("--notes", notes);
      }
      const created = await execCli(cmd);
      expect(created.exitCode).toBe(0);
      return created.json.id as string;
    };

    const cafeTitleId = await createRecord(
      "CAFÉ 夏季菜单",
      "冷萃新品",
      "FAÇADE",
    );
    const cafeBodyId = await createRecord(
      "法文校对",
      "保留品牌 CAFÉ 原文",
      "ÑOÑO",
      "Über 德语说明",
    );
    const nfdId = await createRecord(
      "CAFE\u0301 NFD 档案",
      "U\u0308BER 与 D:\\Archive 50% snake_case",
      "МОСКВА",
    );
    const asciiId = await createRecord(
      "Plain Cafe Control",
      "plain cafe without accent",
      "ascii",
    );

    const searchTitles = async (...searchArgs: string[]): Promise<string[]> => {
      const res = await execCli([...args, "search", ...searchArgs]);
      expect(res.exitCode).toBe(0);
      expect(Array.isArray(res.json)).toBe(true);
      return res.json.map((row: { id: string }) => row.id).sort();
    };

    const expectedCafe = [cafeTitleId, cafeBodyId, nfdId].sort();
    expect(await searchTitles("CAFÉ")).toEqual(expectedCafe);
    expect(await searchTitles("café")).toEqual(expectedCafe);
    expect(await searchTitles("Café")).toEqual(expectedCafe);
    expect(await searchTitles("CAFE\u0301")).toEqual(expectedCafe);
    expect(await searchTitles("CAFÉ", "原文")).toEqual([cafeBodyId]);
    expect(await searchTitles("café 原文")).toEqual([cafeBodyId]);

    expect(await searchTitles("façade")).toEqual([cafeTitleId]);
    expect(await searchTitles("über")).toEqual([cafeBodyId, nfdId].sort());
    expect(await searchTitles("ñoño")).toEqual([cafeBodyId]);
    expect(await searchTitles("москва")).toEqual([nfdId]);

    // 保留通配符字面转义与无重音防误召
    expect(await searchTitles("50%")).toEqual([nfdId]);
    expect(await searchTitles("snake_case")).toEqual([nfdId]);
    expect(await searchTitles("\\")).toEqual([nfdId]);
    expect(await searchTitles("cafe")).toEqual([asciiId]);
  });

  it("folds Greek final sigma consistently across title, body, tags, and multi-word AND in CLI search", async () => {
    const dataArgs = withDataDir(makeTempRoot(tempDirs));
    const args = [...dataArgs, "prompt"];

    const createRecord = async (
      title: string,
      userPrompt: string,
      tags: string,
      notes: string,
    ): Promise<string> => {
      const created = await execCli([
        ...args,
        "create",
        "--title",
        title,
        "--user-prompt",
        userPrompt,
        "--tags",
        tags,
        "--notes",
        notes,
      ]);
      expect(created.exitCode).toBe(0);
      return created.json.id as string;
    };

    const greekTitleId = await createRecord(
      "ΚΟΣΜΟΣ 标题",
      "普通希腊正文",
      "希腊标题",
      "标题专属备注",
    );
    const greekBodyId = await createRecord(
      "希腊正文样本",
      "正文包含 ΚΟΣΜΟΣ 词条",
      "希腊正文",
      "正文专属备注",
    );
    const greekTagId = await createRecord(
      "希腊标签样本",
      "普通标签测试正文",
      "ΚΟΣΜΟΣ",
      "标签专属备注",
    );
    await createRecord(
      "CAFÉ 重音保留对照",
      "仅包含带重音 CAFÉ",
      "CAFÉ",
      "重音对照",
    );

    const searchIds = async (...searchArgs: string[]): Promise<string[]> => {
      const res = await execCli([...args, "search", ...searchArgs]);
      expect(res.exitCode).toBe(0);
      expect(Array.isArray(res.json)).toBe(true);
      return res.json.map((row: { id: string }) => row.id).sort();
    };

    const expectedGreek = [greekTitleId, greekBodyId, greekTagId].sort();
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
      expect(await searchIds(query)).toEqual(expectedGreek);
    }

    // 多词跨字段 AND 与重音区分保留
    expect(await searchIds("ΚΟΣ", "标题专属备注")).toEqual([greekTitleId]);
    expect(await searchIds("κος", "正文专属备注")).toEqual([greekBodyId]);
    expect(await searchIds("ΚοΣ 标签专属备注")).toEqual([greekTagId]);
    expect(await searchIds("κοΣ 标签专属备注")).toEqual([greekTagId]);
    expect(await searchIds("cafe")).toEqual([]);
  });

  it("normalizes CSV tags by trimming whitespace and dropping empty items", async () => {
    const root = makeTempRoot(tempDirs);

    const createRes = await execCli([
      ...withDataDir(root),
      "prompt",
      "create",
      "--title",
      "CSV Prompt",
      "--user-prompt",
      "Hello CSV",
      "--tags",
      " tag1 , tag2 , , tag3 ",
    ]);

    expect(createRes.exitCode).toBe(0);
    expect(createRes.json.tags).toEqual(["tag1", "tag2", "tag3"]);
  });

  it("rejects using inline and file system prompt inputs together", async () => {
    const root = makeTempRoot(tempDirs);
    const systemPromptFile = path.join(root, "system.md");
    fs.writeFileSync(systemPromptFile, "System prompt from file", "utf8");

    const result = await execCli([
      ...withDataDir(root),
      "prompt",
      "create",
      "--title",
      "Prompt With Conflict",
      "--user-prompt",
      "Hello conflict",
      "--system-prompt",
      "Inline system prompt",
      "--system-prompt-file",
      systemPromptFile,
    ]);

    expect(result.exitCode).toBe(2);
    expect(result.errorJson.error.code).toBe("USAGE_ERROR");
    expect(result.errorJson.error.message).toContain("不能同时使用");
  });

  it("supports the full prompt lifecycle", async () => {
    const root = makeTempRoot(tempDirs);

    const createRes = await execCli([
      ...withDataDir(root),
      "prompt",
      "create",
      "--title",
      "Lifecycle Prompt",
      "--user-prompt",
      "Initial content",
      "--tags",
      "lifecycle,test",
    ]);
    expect(createRes.exitCode).toBe(0);
    const promptId = createRes.json.id as string;

    const updateRes = await execCli([
      ...withDataDir(root),
      "prompt",
      "update",
      promptId,
      "--title",
      "Updated Lifecycle Prompt",
      "--favorite",
    ]);
    expect(updateRes.exitCode).toBe(0);
    expect(updateRes.json.title).toBe("Updated Lifecycle Prompt");
    expect(updateRes.json.isFavorite).toBe(true);

    const searchRes = await execCli([
      ...withDataDir(root),
      "prompt",
      "search",
      "Lifecycle",
      "--favorite",
    ]);
    expect(searchRes.exitCode).toBe(0);
    expect(searchRes.json).toHaveLength(1);
    expect(searchRes.json[0].id).toBe(promptId);

    const deleteRes = await execCli([
      ...withDataDir(root),
      "prompt",
      "delete",
      promptId,
    ]);
    expect(deleteRes.exitCode).toBe(0);
    expect(deleteRes.json.deleted).toBe(true);

    const missingRes = await execCli([
      ...withDataDir(root),
      "prompt",
      "get",
      promptId,
    ]);
    expect(missingRes.exitCode).toBe(3);
    expect(missingRes.errorJson.error.code).toBe("NOT_FOUND");
  });

  it("filters prompts by visibility scope and renders copied prompt variables", async () => {
    const root = makeTempRoot(tempDirs);

    await execCli([
      ...withDataDir(root),
      "prompt",
      "create",
      "--title",
      "Private Prompt",
      "--user-prompt",
      "Private body",
      "--visibility",
      "private",
    ]);

    const createSharedRes = await execCli([
      ...withDataDir(root),
      "prompt",
      "create",
      "--title",
      "Shared Prompt",
      "--user-prompt",
      "Hello {{name}} from {{team}}",
      "--visibility",
      "shared",
    ]);
    expect(createSharedRes.exitCode).toBe(0);
    expect(createSharedRes.json.visibility).toBe("shared");

    const sharedOnlyRes = await execCli([
      ...withDataDir(root),
      "prompt",
      "search",
      "--scope",
      "shared",
    ]);
    expect(sharedOnlyRes.exitCode).toBe(0);
    expect(sharedOnlyRes.json).toHaveLength(1);
    expect(sharedOnlyRes.json[0].title).toBe("Shared Prompt");

    const copyRes = await execCli([
      ...withDataDir(root),
      "prompt",
      "copy",
      createSharedRes.json.id as string,
      "--var",
      "name=PromptHub",
      "--var",
      "team=CLI",
    ]);
    expect(copyRes.exitCode).toBe(0);
    expect(copyRes.json).toEqual({
      promptId: createSharedRes.json.id,
      content: "Hello PromptHub from CLI",
      usageCount: 1,
      variables: {
        name: "PromptHub",
        team: "CLI",
      },
    });
  });

  it("creates prompts with extended fields and variables", async () => {
    const root = makeTempRoot(tempDirs);

    const createRes = await execCli([
      ...withDataDir(root),
      "prompt",
      "create",
      "--title",
      "Advanced Prompt",
      "--user-prompt",
      "Primary prompt",
      "--user-prompt-en",
      "English prompt",
      "--system-prompt",
      "System prompt",
      "--system-prompt-en",
      "English system",
      "--variables",
      JSON.stringify([
        {
          name: "topic",
          type: "text",
          required: true,
          label: "Topic",
        },
      ]),
      "--images",
      "cover.png,hero.png",
      "--videos",
      "demo.mp4",
      "--notes",
      "Important notes",
      "--source",
      "https://example.com/source",
    ]);

    expect(createRes.exitCode).toBe(0);
    expect(createRes.json.userPromptEn).toBe("English prompt");
    expect(createRes.json.systemPromptEn).toBe("English system");
    expect(createRes.json.images).toEqual(["cover.png", "hero.png"]);
    expect(createRes.json.videos).toEqual(["demo.mp4"]);
    expect(createRes.json.variables).toEqual([
      {
        name: "topic",
        type: "text",
        required: true,
        label: "Topic",
      },
    ]);
  });

  it("duplicates a prompt with copied content", async () => {
    const root = makeTempRoot(tempDirs);

    const createRes = await execCli([
      ...withDataDir(root),
      "prompt",
      "create",
      "--title",
      "Original Prompt",
      "--user-prompt",
      "Original body",
      "--tags",
      "copy,test",
    ]);
    expect(createRes.exitCode).toBe(0);

    const duplicateRes = await execCli([
      ...withDataDir(root),
      "prompt",
      "duplicate",
      createRes.json.id as string,
    ]);

    expect(duplicateRes.exitCode).toBe(0);
    expect(duplicateRes.json.title).toBe("Original Prompt (Duplicate)");
    expect(duplicateRes.json.userPrompt).toBe("Original body");
    expect(duplicateRes.json.tags).toEqual(["copy", "test"]);
  });

  it("lists prompt versions after content updates", async () => {
    const root = makeTempRoot(tempDirs);

    const createRes = await execCli([
      ...withDataDir(root),
      "prompt",
      "create",
      "--title",
      "Versioned Prompt",
      "--user-prompt",
      "Initial version",
    ]);
    expect(createRes.exitCode).toBe(0);
    const promptId = createRes.json.id as string;

    const updateRes = await execCli([
      ...withDataDir(root),
      "prompt",
      "update",
      promptId,
      "--user-prompt",
      "Updated version",
    ]);
    expect(updateRes.exitCode).toBe(0);

    const versionsRes = await execCli([
      ...withDataDir(root),
      "prompt",
      "versions",
      promptId,
    ]);

    expect(versionsRes.exitCode).toBe(0);
    expect(versionsRes.json).toHaveLength(2);
    expect(versionsRes.json[0].version).toBe(2);
    expect(versionsRes.json[1].version).toBe(1);
  });

  it("creates and deletes a manual prompt version", async () => {
    const root = makeTempRoot(tempDirs);

    const createRes = await execCli([
      ...withDataDir(root),
      "prompt",
      "create",
      "--title",
      "Manual Version Prompt",
      "--user-prompt",
      "Initial body",
    ]);
    expect(createRes.exitCode).toBe(0);
    const promptId = createRes.json.id as string;

    const createVersionRes = await execCli([
      ...withDataDir(root),
      "prompt",
      "create-version",
      promptId,
      "--note",
      "Named snapshot",
    ]);
    expect(createVersionRes.exitCode).toBe(0);
    expect(createVersionRes.json.note).toBe("Named snapshot");

    const deleteVersionRes = await execCli([
      ...withDataDir(root),
      "prompt",
      "delete-version",
      promptId,
      createVersionRes.json.id as string,
    ]);
    expect(deleteVersionRes.exitCode).toBe(0);
    expect(deleteVersionRes.json.deleted).toBe(true);
  });

  it("shows diffs between prompt versions", async () => {
    const root = makeTempRoot(tempDirs);

    const createRes = await execCli([
      ...withDataDir(root),
      "prompt",
      "create",
      "--title",
      "Diff Prompt",
      "--user-prompt",
      "Version A",
    ]);
    expect(createRes.exitCode).toBe(0);
    const promptId = createRes.json.id as string;

    await execCli([
      ...withDataDir(root),
      "prompt",
      "update",
      promptId,
      "--user-prompt",
      "Version B",
      "--last-ai-response",
      "AI result B",
    ]);

    const diffRes = await execCli([
      ...withDataDir(root),
      "prompt",
      "diff",
      promptId,
      "--from",
      "1",
      "--to",
      "2",
    ]);

    expect(diffRes.exitCode).toBe(0);
    expect(diffRes.json.fields).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          field: "userPrompt",
          from: "Version A",
          to: "Version B",
        }),
      ]),
    );
  });

  it("rolls back a prompt to a previous version", async () => {
    const root = makeTempRoot(tempDirs);

    const createRes = await execCli([
      ...withDataDir(root),
      "prompt",
      "create",
      "--title",
      "Rollback Prompt",
      "--user-prompt",
      "Version one",
    ]);
    expect(createRes.exitCode).toBe(0);
    const promptId = createRes.json.id as string;

    const updateRes = await execCli([
      ...withDataDir(root),
      "prompt",
      "update",
      promptId,
      "--user-prompt",
      "Version two",
    ]);
    expect(updateRes.exitCode).toBe(0);
    expect(updateRes.json.userPrompt).toBe("Version two");

    const rollbackRes = await execCli([
      ...withDataDir(root),
      "prompt",
      "rollback",
      promptId,
      "--version",
      "1",
    ]);

    expect(rollbackRes.exitCode).toBe(0);
    expect(rollbackRes.json.userPrompt).toBe("Version one");
    expect(rollbackRes.json.currentVersion).toBeGreaterThanOrEqual(3);
  });

  it("increments usage count when prompt use is invoked", async () => {
    const root = makeTempRoot(tempDirs);

    const createRes = await execCli([
      ...withDataDir(root),
      "prompt",
      "create",
      "--title",
      "Usage Prompt",
      "--user-prompt",
      "Track me",
    ]);
    expect(createRes.exitCode).toBe(0);
    const promptId = createRes.json.id as string;

    const useRes = await execCli([
      ...withDataDir(root),
      "prompt",
      "use",
      promptId,
    ]);

    expect(useRes.exitCode).toBe(0);
    expect(useRes.json.usageCount).toBe(1);
  });

  it("lists, renames, and deletes prompt tags", async () => {
    const root = makeTempRoot(tempDirs);

    await execCli([
      ...withDataDir(root),
      "prompt",
      "create",
      "--title",
      "Tag Prompt",
      "--user-prompt",
      "Tag me",
      "--tags",
      "alpha,beta",
    ]);

    const listTagsRes = await execCli([
      ...withDataDir(root),
      "prompt",
      "list-tags",
    ]);
    expect(listTagsRes.exitCode).toBe(0);
    expect(listTagsRes.json).toEqual(["alpha", "beta"]);

    const renameTagRes = await execCli([
      ...withDataDir(root),
      "prompt",
      "rename-tag",
      "alpha",
      "gamma",
    ]);
    expect(renameTagRes.exitCode).toBe(0);
    expect(renameTagRes.json.renamed).toBe(true);

    const deleteTagRes = await execCli([
      ...withDataDir(root),
      "prompt",
      "delete-tag",
      "beta",
    ]);
    expect(deleteTagRes.exitCode).toBe(0);
    expect(deleteTagRes.json.deleted).toBe(true);

    const promptListRes = await execCli([
      ...withDataDir(root),
      "prompt",
      "list",
    ]);
    expect(promptListRes.exitCode).toBe(0);
    expect(promptListRes.json[0].tags).toEqual(["gamma"]);
  });

  it("updates advanced prompt fields", async () => {
    const root = makeTempRoot(tempDirs);

    const createRes = await execCli([
      ...withDataDir(root),
      "prompt",
      "create",
      "--title",
      "Updatable Prompt",
      "--user-prompt",
      "Original",
    ]);
    expect(createRes.exitCode).toBe(0);

    const updateRes = await execCli([
      ...withDataDir(root),
      "prompt",
      "update",
      createRes.json.id as string,
      "--user-prompt-en",
      "English update",
      "--variables",
      JSON.stringify([
        {
          name: "audience",
          type: "select",
          required: false,
          options: ["dev", "ops"],
        },
      ]),
      "--images",
      "updated.png",
      "--videos",
      "updated.mp4",
      "--usage-count",
      "7",
      "--last-ai-response",
      "Latest answer",
    ]);

    expect(updateRes.exitCode).toBe(0);
    expect(updateRes.json.userPromptEn).toBe("English update");
    expect(updateRes.json.usageCount).toBe(7);
    expect(updateRes.json.lastAiResponse).toBe("Latest answer");
    expect(updateRes.json.images).toEqual(["updated.png"]);
    expect(updateRes.json.videos).toEqual(["updated.mp4"]);
    expect(updateRes.json.variables).toEqual([
      {
        name: "audience",
        type: "select",
        required: false,
        options: ["dev", "ops"],
      },
    ]);
  });

  it("returns usage error when rollback omits --version", async () => {
    const root = makeTempRoot(tempDirs);

    const createRes = await execCli([
      ...withDataDir(root),
      "prompt",
      "create",
      "--title",
      "Missing Version Prompt",
      "--user-prompt",
      "Hello",
    ]);
    expect(createRes.exitCode).toBe(0);

    const rollbackRes = await execCli([
      ...withDataDir(root),
      "prompt",
      "rollback",
      createRes.json.id as string,
    ]);

    expect(rollbackRes.exitCode).toBe(2);
    expect(rollbackRes.errorJson.error.code).toBe("USAGE_ERROR");
  });

  it("renders empty table output for prompt list", async () => {
    const root = makeTempRoot(tempDirs);

    const result = await execCli([
      ...withDataDir(root),
      "-o",
      "table",
      "prompt",
      "list",
    ]);

    expect(result.exitCode).toBe(0);
    expect(result.joinedStdout).toContain("(empty)");
  });

  it("reclaims zero-referenced media on prompt update and delete while preserving shared, background, and unsaved draft files", async () => {
    const root = makeTempRoot(tempDirs);
    const baseArgs = [...withDataDir(root)];

    const folderRes = await execCli([
      ...baseArgs,
      "folder",
      "create",
      "--name",
      "CLI Media Folder",
    ]);
    expect(folderRes.exitCode).toBe(0);
    const folderId = folderRes.json.id as string;

    const userDataDir = path.join(root, "user-data");
    const imagesDir = path.join(userDataDir, "data", "assets", "images");
    const videosDir = path.join(userDataDir, "data", "assets", "videos");
    fs.mkdirSync(imagesDir, { recursive: true });
    fs.mkdirSync(videosDir, { recursive: true });

    const replacedImg = path.join(imagesDir, "cli-replaced.png");
    const keptImg = path.join(imagesDir, "cli-kept.png");
    const sharedImg = path.join(imagesDir, "cli-shared.png");
    const bgImg = path.join(imagesDir, "cli-bg.png");
    const draftImg = path.join(imagesDir, "cli-draft.png");
    const soloVid = path.join(videosDir, "cli-solo.mp4");

    for (const filePath of [
      replacedImg,
      keptImg,
      sharedImg,
      bgImg,
      draftImg,
      soloVid,
    ]) {
      fs.writeFileSync(filePath, "cli-media");
    }

    const survivorRes = await execCli([
      ...baseArgs,
      "prompt",
      "create",
      "--title",
      "CLI Survivor",
      "--user-prompt",
      "Shared reference",
      "--folder-id",
      folderId,
      "--images",
      "cli-shared.png",
    ]);
    expect(survivorRes.exitCode).toBe(0);

    const targetRes = await execCli([
      ...baseArgs,
      "prompt",
      "create",
      "--title",
      "CLI Target",
      "--user-prompt",
      "Will update then delete",
      "--images",
      "cli-replaced.png,cli-shared.png,cli-bg.png",
      "--videos",
      "cli-solo.mp4",
    ]);
    expect(targetRes.exitCode).toBe(0);
    const targetId = targetRes.json.id as string;

    // 写入 settings.backgroundImageFileName 保护背景图
    const { DatabaseAdapter } = await import("@prompthub/db");
    const db = new DatabaseAdapter(path.join(userDataDir, "data", "prompthub.db"));
    try {
      db.prepare(
        "INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)",
      ).run("backgroundImageFileName", JSON.stringify("cli-bg.png"));
    } finally {
      db.close();
    }

    // 替换图片并清空视频
    const updateRes = await execCli([
      ...baseArgs,
      "prompt",
      "update",
      targetId,
      "--images",
      "cli-kept.png,cli-shared.png,cli-bg.png",
      "--videos",
      "",
    ]);
    expect(updateRes.exitCode).toBe(0);
    expect(updateRes.json.videos).toEqual([]);
    expect(fs.existsSync(replacedImg)).toBe(false);
    expect(fs.existsSync(soloVid)).toBe(false);
    expect(fs.existsSync(keptImg)).toBe(true);
    expect(fs.existsSync(sharedImg)).toBe(true);
    expect(fs.existsSync(bgImg)).toBe(true);
    expect(fs.existsSync(draftImg)).toBe(true);

    // 删除目标 Prompt：仅回收不再被引用的 cli-kept.png
    const deleteRes = await execCli([
      ...baseArgs,
      "prompt",
      "delete",
      targetId,
    ]);
    expect(deleteRes.exitCode).toBe(0);
    expect(fs.existsSync(keptImg)).toBe(false);
    expect(fs.existsSync(sharedImg)).toBe(true);
    expect(fs.existsSync(bgImg)).toBe(true);
    expect(fs.existsSync(draftImg)).toBe(true);

    // 删除文件夹仅移走 Prompt（folderId 置空），保留其媒体
    const folderDelRes = await execCli([
      ...baseArgs,
      "folder",
      "delete",
      folderId,
    ]);
    expect(folderDelRes.exitCode).toBe(0);
    expect(fs.existsSync(sharedImg)).toBe(true);
  });

  it("protects Skill disk/version refs, parenthesized/punctuated links, oversized settings.json, and reclaims cascade-deleted prompt_versions via CLI", async () => {
    const root = makeTempRoot(tempDirs);
    const userDataDir = path.join(root, "user-data");
    const imagesDir = path.join(userDataDir, "data", "assets", "images");
    const videosDir = path.join(userDataDir, "data", "assets", "videos");
    fs.mkdirSync(imagesDir, { recursive: true });
    fs.mkdirSync(videosDir, { recursive: true });

    const baseArgs = [...withDataDir(root), "--output", "json"];
    const parenImg = path.join(imagesDir, "a(b).png");
    const parenVid = path.join(videosDir, "vid(1).mp4");
    const periodImg = path.join(imagesDir, "foo.png");
    const skillImg = path.join(imagesDir, "skill-ref.png");
    const legacyImg = path.join(imagesDir, "legacy.png");
    const versionImg = path.join(imagesDir, "ver-keep.png");
    const versionVid = path.join(videosDir, "ver-keep.mp4");

    for (const filePath of [
      parenImg,
      parenVid,
      periodImg,
      skillImg,
      legacyImg,
      versionImg,
      versionVid,
    ]) {
      fs.writeFileSync(filePath, "cli-regression-media");
    }

    // 1) 安装本地 Skill（正文存磁盘 SKILL.md，SQL content 为 NULL），并创建版本后再从当前正文移除引用
    const skillSrc = path.join(root, "cli-media-skill-src");
    fs.mkdirSync(skillSrc, { recursive: true });
    fs.writeFileSync(
      path.join(skillSrc, "SKILL.md"),
      "---\nname: cli-media-skill\ndescription: refs image\n---\n![图](local-image://skill-ref.png)\n",
    );
    const installRes = await execCli([
      ...baseArgs,
      "skill",
      "install",
      skillSrc,
    ]);
    expect(installRes.exitCode).toBe(0);
    const skillId = installRes.json.id as string;
    const skillVerRes = await execCli([
      ...baseArgs,
      "skill",
      "create-version",
      skillId,
      "--note",
      "snapshot",
    ]);
    expect(skillVerRes.exitCode).toBe(0);
    const repoWriteRes = await execCli([
      ...baseArgs,
      "skill",
      "repo-write",
      skillId,
      "--path",
      "SKILL.md",
      "--content",
      "---\nname: cli-media-skill\ndescription: refs removed\n---\nNo image now\n",
    ]);
    expect(repoWriteRes.exitCode).toBe(0);

    // 2) 创建含括号文件名与中文句号引用的存活 Prompt
    const survivorRes = await execCli([
      ...baseArgs,
      "prompt",
      "create",
      "--title",
      "CLI Punct Survivor",
      "--user-prompt",
      "![样例](/api/media/images/a(b).png) [clip](/api/media/videos/vid(1).mp4)",
      "--notes",
      "引用 local-image://foo.png。",
    ]);
    expect(survivorRes.exitCode).toBe(0);

    // 3) 写入超大 settings.json（> 2 MiB）并删除引用上述全部文件的 Prompt
    fs.writeFileSync(
      path.join(userDataDir, "settings.json"),
      JSON.stringify({
        backgroundImageFileName: "legacy.png",
        pad: "x".repeat(2 * 1024 * 1024 + 128),
      }),
    );

    const doomedRes = await execCli([
      ...baseArgs,
      "prompt",
      "create",
      "--title",
      "CLI Doomed Protected",
      "--user-prompt",
      "Doomed",
      "--images",
      "a(b).png,foo.png,skill-ref.png,legacy.png",
      "--videos",
      "vid(1).mp4",
    ]);
    expect(doomedRes.exitCode).toBe(0);

    const delDoomedRes = await execCli([
      ...baseArgs,
      "prompt",
      "delete",
      doomedRes.json.id as string,
    ]);
    expect(delDoomedRes.exitCode).toBe(0);
    expect(delDoomedRes.json.deleted).toBe(true);
    expect(fs.existsSync(parenImg)).toBe(true);
    expect(fs.existsSync(parenVid)).toBe(true);
    expect(fs.existsSync(periodImg)).toBe(true);
    expect(fs.existsSync(skillImg)).toBe(true);
    expect(fs.existsSync(legacyImg)).toBe(true);

    // 4) 移除超大 settings.json 后验证：
    //    - 无附件自由文本 Prompt（尖括号含空格长名、引号视频、中文逗号名、外站 URL）删除后绝不误删本地文件；
    //    - sunflower.png 不误保 flower.png
    fs.unlinkSync(path.join(userDataDir, "settings.json"));
    const posterLong = path.join(imagesDir, "poster.png 副本.png");
    const posterShort = path.join(imagesDir, "poster.png");
    const clipLong = path.join(videosDir, "clip.mp4 副本.mp4");
    const clipShort = path.join(videosDir, "clip.mp4");
    const cjkLong = path.join(imagesDir, "春天.png，终稿.png");
    const cjkShort = path.join(imagesDir, "春天.png");
    const localLogo = path.join(imagesDir, "logo.png");
    const flowerImg = path.join(imagesDir, "flower.png");
    const sunflowerImg = path.join(imagesDir, "sunflower.png");
    for (const filePath of [
      posterLong,
      posterShort,
      clipLong,
      clipShort,
      cjkLong,
      cjkShort,
      localLogo,
      flowerImg,
      sunflowerImg,
    ]) {
      fs.writeFileSync(filePath, "cli-boundary-media");
    }

    const freeTextRes = await execCli([
      ...baseArgs,
      "prompt",
      "create",
      "--title",
      "CLI Free Text Links Only",
      "--user-prompt",
      '![稿件](<local-image://poster.png 副本.png>) "local-video://clip.mp4 副本.mp4" ![花](local-image://春天.png，终稿.png) ![官网](https://example.org/api/media/images/logo.png)',
    ]);
    expect(freeTextRes.exitCode).toBe(0);
    const delFreeTextRes = await execCli([
      ...baseArgs,
      "prompt",
      "delete",
      freeTextRes.json.id as string,
    ]);
    expect(delFreeTextRes.exitCode).toBe(0);
    for (const kept of [
      posterLong,
      posterShort,
      clipLong,
      clipShort,
      cjkLong,
      cjkShort,
      localLogo,
    ]) {
      expect(fs.existsSync(kept)).toBe(true);
    }

    // sunflower.png 存活引用不应误保同名后缀 flower.png
    const sunSurvivorRes = await execCli([
      ...baseArgs,
      "prompt",
      "create",
      "--title",
      "CLI Sunflower Survivor",
      "--user-prompt",
      "![s](local-image://sunflower.png)",
    ]);
    expect(sunSurvivorRes.exitCode).toBe(0);
    const flowerOwnerRes = await execCli([
      ...baseArgs,
      "prompt",
      "create",
      "--title",
      "CLI Flower Owner",
      "--user-prompt",
      "Owner",
      "--images",
      "flower.png,sunflower.png",
    ]);
    expect(flowerOwnerRes.exitCode).toBe(0);
    const delFlowerOwnerRes = await execCli([
      ...baseArgs,
      "prompt",
      "delete",
      flowerOwnerRes.json.id as string,
    ]);
    expect(delFlowerOwnerRes.exitCode).toBe(0);
    expect(fs.existsSync(flowerImg)).toBe(false);
    expect(fs.existsSync(sunflowerImg)).toBe(true);

    // 仅正文历史残留引用的文件：update 清空数组时受历史版本保护保留，删除 Prompt 时不从自由文本推断自动删除
    const verPromptRes = await execCli([
      ...baseArgs,
      "prompt",
      "create",
      "--title",
      "CLI Version History Guard",
      "--user-prompt",
      "![k](local-image://ver-keep.png) [v](local-video://ver-keep.mp4)",
      "--images",
      "ver-keep.png",
      "--videos",
      "ver-keep.mp4",
    ]);
    expect(verPromptRes.exitCode).toBe(0);
    const verPromptId = verPromptRes.json.id as string;

    const clearRes = await execCli([
      ...baseArgs,
      "prompt",
      "update",
      verPromptId,
      "--user-prompt",
      "Cleared",
      "--images",
      "",
      "--videos",
      "",
    ]);
    expect(clearRes.exitCode).toBe(0);
    expect(fs.existsSync(versionImg)).toBe(true);
    expect(fs.existsSync(versionVid)).toBe(true);

    const delVerRes = await execCli([
      ...baseArgs,
      "prompt",
      "delete",
      verPromptId,
    ]);
    expect(delVerRes.exitCode).toBe(0);
    expect(fs.existsSync(versionImg)).toBe(true);
    expect(fs.existsSync(versionVid)).toBe(true);
  });

  it("protects Markdown reference definitions without space via CLI while skipping external ref-defs", async () => {
    const root = makeTempRoot(tempDirs);
    const userDataDir = path.join(root, "user-data");
    const imagesDir = path.join(userDataDir, "data", "assets", "images");
    const videosDir = path.join(userDataDir, "data", "assets", "videos");
    fs.mkdirSync(imagesDir, { recursive: true });
    fs.mkdirSync(videosDir, { recursive: true });

    const baseArgs = [...withDataDir(root), "--output", "json"];
    const refNoSpaceImg = path.join(imagesDir, "ref.png");
    const refSpacedLabelImg = path.join(imagesDir, "ref-label.png");
    const refAngleImg = path.join(imagesDir, "ref-angle.png");
    const refProtoImg = path.join(imagesDir, "ref-proto.png");
    const refSpacedImg = path.join(imagesDir, "ref-spaced.png");
    const refVid = path.join(videosDir, "clip.mp4");
    const externalLogoImg = path.join(imagesDir, "logo.png");
    const soloImg = path.join(imagesDir, "solo.png");

    for (const filePath of [
      refNoSpaceImg,
      refSpacedLabelImg,
      refAngleImg,
      refProtoImg,
      refSpacedImg,
      refVid,
      externalLogoImg,
      soloImg,
    ]) {
      fs.writeFileSync(filePath, "cli-ref-def-media");
    }

    const localSurvivorRes = await execCli([
      ...baseArgs,
      "prompt",
      "create",
      "--title",
      "CLI Ref-Def Local Survivor",
      "--user-prompt",
      [
        "![图][asset] ![标签][my asset] ![尖括号][angle] ![协议][proto] ![空格][spaced] [视频][vid]",
        "",
        "[asset]:/api/media/images/ref.png",
        "[my asset]:/api/media/images/ref-label.png",
        "[angle]:</api/media/images/ref-angle.png>",
        "[proto]:local-image://ref-proto.png",
        "[spaced]: /api/media/images/ref-spaced.png",
        "[vid]:/api/media/videos/clip.mp4",
      ].join("\n"),
    ]);
    expect(localSurvivorRes.exitCode).toBe(0);

    const externalSurvivorRes = await execCli([
      ...baseArgs,
      "prompt",
      "create",
      "--title",
      "CLI Ref-Def External Only",
      "--user-prompt",
      [
        "![官网][ext]",
        "",
        "[ext]:https://example.org/api/media/images/logo.png",
      ].join("\n"),
    ]);
    expect(externalSurvivorRes.exitCode).toBe(0);

    const ownerRes = await execCli([
      ...baseArgs,
      "prompt",
      "create",
      "--title",
      "CLI Ref-Def Owner",
      "--user-prompt",
      "Owner",
      "--images",
      "ref.png,ref-label.png,ref-angle.png,ref-proto.png,ref-spaced.png,logo.png,solo.png",
      "--videos",
      "clip.mp4",
    ]);
    expect(ownerRes.exitCode).toBe(0);

    const deleteRes = await execCli([
      ...baseArgs,
      "prompt",
      "delete",
      ownerRes.json.id as string,
    ]);
    expect(deleteRes.exitCode).toBe(0);
    expect(deleteRes.json.deleted).toBe(true);

    for (const protectedPath of [
      refNoSpaceImg,
      refSpacedLabelImg,
      refAngleImg,
      refProtoImg,
      refSpacedImg,
      refVid,
    ]) {
      expect(fs.existsSync(protectedPath)).toBe(true);
    }
    expect(fs.existsSync(externalLogoImg)).toBe(false);
    expect(fs.existsSync(soloImg)).toBe(false);
  });
});
