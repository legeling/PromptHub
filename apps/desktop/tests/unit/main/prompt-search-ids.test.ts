/**
 * @vitest-environment node
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DatabaseAdapter, FolderDB, SCHEMA } from "@prompthub/db";
import { IPC_CHANNELS } from "@prompthub/shared/constants/ipc-channels";
import { PromptDB } from "../../../src/main/database/prompt";

const registeredIpcHandlers = new Map<
  string,
  (_event: unknown, ...args: unknown[]) => Promise<unknown>
>();

vi.mock("electron", () => ({
  ipcMain: {
    handle: vi.fn(
      (
        channel: string,
        handler: (_event: unknown, ...args: unknown[]) => Promise<unknown>,
      ) => {
        registeredIpcHandlers.set(channel, handler);
      },
    ),
  },
}));

describe("PromptDB.searchIds", () => {
  let rawDb: DatabaseAdapter.Database;
  let db: PromptDB;

  beforeEach(() => {
    rawDb = new DatabaseAdapter(":memory:");
    rawDb.exec(SCHEMA);
    db = new PromptDB(rawDb);
  });

  afterEach(() => {
    rawDb.close();
  });

  it("matches CJK arbitrary substrings, symbols, and case-insensitive English across title, description, systemPrompt, userPrompt, notes, and tags", () => {
    const titlePrompt = db.create({
      title: "赛博朋克风格指南",
      userPrompt: "plain body",
    });
    const descPrompt = db.create({
      title: "普通标题 A",
      description: "包含 JSON Schema 校验说明",
      userPrompt: "plain body",
    });
    const systemPromptItem = db.create({
      title: "普通标题 B",
      systemPrompt: "你是资深架构师，遵守严苛输出规范",
      userPrompt: "plain body",
    });
    const userPromptItem = db.create({
      title: "普通标题 C",
      userPrompt: "cinematic neon rain --ar 16:9 ultra detailed",
    });
    const userPromptEnItem = db.create({
      title: "普通标题 C-EN",
      userPrompt: "中文正文",
      userPromptEn: "photorealistic studio lighting --stylize 750",
    });
    const notesPrompt = db.create({
      title: "普通标题 D",
      userPrompt: "plain body",
      notes: "适合用于夜景海报和赛博朋克概念图",
    });
    const tagsPrompt = db.create({
      title: "普通标题 E",
      userPrompt: "plain body",
      tags: ["中英翻译", "Midjourney-V6"],
    });

    // 中日韩任意子串（非词首）必须命中，不依赖 FTS5 unicode61 分词
    expect(db.searchIds("朋克").sort()).toEqual(
      [titlePrompt.id, notesPrompt.id].sort(),
    );
    expect(db.searchIds("博朋").sort()).toEqual(
      [titlePrompt.id, notesPrompt.id].sort(),
    );

    // 符号与大小写不敏感英文命中
    expect(db.searchIds("--AR 16:9")).toEqual([userPromptItem.id]);
    expect(db.searchIds("json schema")).toEqual([descPrompt.id]);
    expect(db.searchIds("严苛输出")).toEqual([systemPromptItem.id]);
    expect(db.searchIds("--stylize 750")).toEqual([userPromptEnItem.id]);
    expect(db.searchIds("夜景海报")).toEqual([notesPrompt.id]);
    expect(db.searchIds("midjourney-v6")).toEqual([tagsPrompt.id]);
    expect(db.searchIds("英翻")).toEqual([tagsPrompt.id]);
  });

  it("enforces whitespace-separated multi-term AND across fields", () => {
    const bothMatched = db.create({
      title: "夜景人像模板",
      userPrompt: "cyberpunk street --ar 16:9",
      notes: "电影感打光",
      tags: ["摄影"],
    });
    db.create({
      title: "夜景人像模板 2",
      userPrompt: "cyberpunk street --ar 4:3",
      notes: "普通打光",
    });

    expect(db.searchIds("夜景 --ar 16:9 电影感")).toEqual([bothMatched.id]);
    expect(db.searchIds("夜景 --ar 16:9 摄影")).toEqual([bothMatched.id]);
    expect(db.searchIds("夜景 --ar 16:9 不存在的词")).toEqual([]);
  });

  it("safely escapes SQL LIKE wildcards %, _, and backslash", () => {
    const percentMatch = db.create({
      title: "折扣说明",
      userPrompt: "最高优惠 100% 返现",
    });
    db.create({
      title: "数字误报样本",
      userPrompt: "最高优惠 1000 返现",
    });

    const underscoreMatch = db.create({
      title: "命名规范",
      userPrompt: "use snake_case identifier",
    });
    db.create({
      title: "单字符通配误报样本",
      userPrompt: "use snakeXcase identifier",
    });

    const backslashMatch = db.create({
      title: "Windows 路径",
      notes: "输出目录 C:\\prompt\\assets",
      userPrompt: "path sample",
    });
    db.create({
      title: "反斜杠误报样本",
      notes: "输出目录 C:promptassets",
      userPrompt: "path sample",
    });

    expect(db.searchIds("100%")).toEqual([percentMatch.id]);
    expect(db.searchIds("snake_case")).toEqual([underscoreMatch.id]);
    expect(db.searchIds("C:\\prompt\\assets")).toEqual([backslashMatch.id]);
  });

  it("returns empty array for empty, whitespace-only, or null-byte keywords without querying", () => {
    db.create({
      title: "Alpha",
      userPrompt: "Body content",
    });

    const prepareSpy = vi.spyOn(rawDb, "prepare");
    expect(db.searchIds("")).toEqual([]);
    expect(db.searchIds("   \t\n  ")).toEqual([]);
    expect(db.searchIds("Alpha\0Beta")).toEqual([]);
    expect(prepareSpy).not.toHaveBeenCalled();
  });

  it("projects only the id column in SQL instead of reading large body columns", () => {
    const prompt = db.create({
      title: "Lightweight Query",
      userPrompt: "secret-needle ".repeat(50),
    });

    const prepareSpy = vi.spyOn(rawDb, "prepare");
    const ids = db.searchIds("secret-needle");

    expect(ids).toEqual([prompt.id]);
    expect(prepareSpy).toHaveBeenCalledTimes(1);
    const selectClause =
      prepareSpy.mock.calls[0]?.[0]?.split(/\bFROM\s+prompts\b/i)[0] ?? "";
    expect(selectClause.trim()).toBe("SELECT id");
  });

  it("wires IPC_CHANNELS.PROMPT_SEARCH_IDS to PromptDB.searchIds and guards non-string inputs", async () => {
    registeredIpcHandlers.clear();
    const { registerPromptIPC } = await import("../../../src/main/ipc/prompt.ipc");
    registerPromptIPC(db, new FolderDB(rawDb), rawDb);

    const handler = registeredIpcHandlers.get(IPC_CHANNELS.PROMPT_SEARCH_IDS);
    expect(handler).toBeDefined();

    const matched = db.create({
      title: "普通标题",
      userPrompt: "cinematic shot --ar 16:9",
      notes: "赛博朋克灵感",
    });
    db.create({
      title: "其他提示词",
      userPrompt: "unrelated content",
    });

    await expect(handler!({}, "朋克 --ar 16:9")).resolves.toEqual([matched.id]);
    await expect(handler!({}, "")).resolves.toEqual([]);
    await expect(handler!({}, null as unknown as string)).resolves.toEqual([]);
  });

  it("matches tag elements via json_each without false-matching JSON syntax punctuation on empty, single, or multi-tag rows", () => {
    db.create({
      title: "Empty Tags",
      userPrompt: "plain body one",
      tags: [],
    });
    const singleTag = db.create({
      title: "Single Tag",
      userPrompt: "plain body two",
      tags: ["solo"],
    });
    const multiTag = db.create({
      title: "Multi Tag",
      userPrompt: "plain body three",
      tags: ["alpha", "beta"],
    });
    const literalPunctuationTags = db.create({
      title: "Literal Punctuation Tags",
      userPrompt: "plain body four",
      tags: ["[wip]", "docs,shared", 'say "hi"'],
    });
    // 兼容历史库中可能出现的 NULL 或损坏非 JSON tags 行，不得抛错或误命中
    const now = Date.now();
    rawDb
      .prepare(
        `INSERT INTO prompts (
          id, visibility, title, user_prompt, tags, created_at, updated_at
        ) VALUES (?, 'private', ?, ?, ?, ?, ?)`,
      )
      .run("corrupt-tags-null", "Null Tags", "plain body five", null, now, now);
    rawDb
      .prepare(
        `INSERT INTO prompts (
          id, visibility, title, user_prompt, tags, created_at, updated_at
        ) VALUES (?, 'private', ?, ?, ?, ?, ?)`,
      )
      .run(
        "corrupt-tags-bad-json",
        "Bad Json Tags",
        "plain body six",
        "[not-valid-json",
        now,
        now,
      );

    // 单独搜索 JSON 语法字符不得误命中普通空数组/单标签/多标签记录
    expect(db.searchIds("[")).toEqual([literalPunctuationTags.id]);
    expect(db.searchIds("]")).toEqual([literalPunctuationTags.id]);
    expect(db.searchIds('"')).toEqual([literalPunctuationTags.id]);
    expect(db.searchIds(",")).toEqual([literalPunctuationTags.id]);

    // 真实标签值、多词组合与跨字段 AND 依然精准命中
    expect(db.searchIds("solo")).toEqual([singleTag.id]);
    expect(db.searchIds("alpha beta")).toEqual([multiTag.id]);
    expect(db.searchIds('[wip] docs,shared "hi"')).toEqual([
      literalPunctuationTags.id,
    ]);
    expect(db.searchIds("alpha [")).toEqual([]);
  });

  it("matches non-ASCII Unicode case variants and NFC/NFD forms consistently across text columns, JSON tags, and multi-word cross-field AND", () => {
    const cafeTitle = db.create({
      title: "CAFÉ 夏季菜单",
      userPrompt: "冷萃新品",
      tags: ["FAÇADE"],
    });
    const cafeBody = db.create({
      title: "法文校对",
      userPrompt: "保留品牌 CAFÉ 原文",
      notes: "复核 Über 德语段落",
      tags: ["ÑOÑO"],
    });
    const nfdEntry = db.create({
      title: "CAFE\u0301 NFD 档案",
      description: "U\u0308BER 描述",
      systemPrompt: "МОСКВА 系统指令",
      userPrompt: "N\u0303OÑO 正文",
      tags: ["CAFE\u0301", "МОСКВА"],
    });
    db.create({
      title: "纯 ASCII 对照",
      userPrompt: "plain cafe without accent",
      tags: ["plain"],
    });

    // 法语 CAFÉ / café / Café / NFD CAFE\u0301 全部一致召回
    const expectedCafeIds = [cafeTitle.id, cafeBody.id, nfdEntry.id].sort();
    expect(db.searchIds("CAFÉ").sort()).toEqual(expectedCafeIds);
    expect(db.searchIds("café").sort()).toEqual(expectedCafeIds);
    expect(db.searchIds("Café").sort()).toEqual(expectedCafeIds);
    expect(db.searchIds("CAFE\u0301").sort()).toEqual(expectedCafeIds);
    expect(db.searchIds("cafe\u0301").sort()).toEqual(expectedCafeIds);

    // 大小写混合的多词跨字段 AND（如 accent.log 的 CAFÉ 原文）
    expect(db.searchIds("CAFÉ 原文")).toEqual([cafeBody.id]);
    expect(db.searchIds("café 原文")).toEqual([cafeBody.id]);
    expect(db.searchIds("cafe\u0301 原文")).toEqual([cafeBody.id]);

    // 德语、法语 Ç、西语 Ñ、西里尔字母（含 JSON tags 与 NFC/NFD）
    expect(db.searchIds("façade")).toEqual([cafeTitle.id]);
    expect(db.searchIds("ÜBER").sort()).toEqual(
      [cafeBody.id, nfdEntry.id].sort(),
    );
    expect(db.searchIds("über").sort()).toEqual(
      [cafeBody.id, nfdEntry.id].sort(),
    );
    expect(db.searchIds("u\u0308ber").sort()).toEqual(
      [cafeBody.id, nfdEntry.id].sort(),
    );
    expect(db.searchIds("ñoño").sort()).toEqual(
      [cafeBody.id, nfdEntry.id].sort(),
    );
    expect(db.searchIds("москва")).toEqual([nfdEntry.id]);
    expect(db.searchIds("Москва")).toEqual([nfdEntry.id]);

    // 多词跨字段 AND 跨非 ASCII 标题/标签/正文
    expect(db.searchIds("ñoño 德语段落")).toEqual([cafeBody.id]);
    expect(db.searchIds("москва n\u0303oño")).toEqual([nfdEntry.id]);

    // 防误召：无重音 ASCII cafe 不应误命中仅有 CAFÉ 的记录（仅命中对照组）
    expect(db.searchIds("cafe")).toHaveLength(1);
    // 空字节拦截与通配符转义仍严格生效
    expect(db.searchIds("CAFÉ\0原文")).toEqual([]);
  });

  it("folds Greek final sigma (U+03C2) to standard lowercase sigma (U+03C3) consistently across title, body, tags, and multi-field AND", () => {
    const greekTitle = db.create({
      title: "ΚΟΣΜΟΣ 标题",
      userPrompt: "普通希腊正文",
      notes: "标题专属备注",
      tags: ["希腊标题"],
    });
    const greekBody = db.create({
      title: "希腊正文样本",
      userPrompt: "正文包含 ΚΟΣΜΟΣ 词条",
      notes: "正文专属备注",
      tags: ["希腊正文"],
    });
    const greekTag = db.create({
      title: "希腊标签样本",
      userPrompt: "普通标签测试正文",
      notes: "标签专属备注",
      tags: ["ΚΟΣΜΟΣ"],
    });
    db.create({
      title: "CAFÉ 重音保留对照",
      userPrompt: "仅包含带重音 CAFÉ",
      tags: ["CAFÉ"],
    });

    const expectedGreekIds = [greekTitle.id, greekBody.id, greekTag.id].sort();
    const sigmaQueries = [
      "ΚΟΣΜΟΣ",
      "κοσμος",
      "ΚΟΣ",
      "κοσ",
      "κος",
      "ΚοΣ",
      "κοΣ",
      "ΟΣ",
      "ος",
      "ΣΜ",
      "σμ",
      "Σ",
      "ς",
      "σ",
    ];
    for (const query of sigmaQueries) {
      expect(db.searchIds(query).sort()).toEqual(expectedGreekIds);
    }

    // 多词跨字段 AND 组合（词尾 Sigma 变体 + 备注字段）
    expect(db.searchIds("ΚΟΣ 标题专属备注")).toEqual([greekTitle.id]);
    expect(db.searchIds("κος 正文专属备注")).toEqual([greekBody.id]);
    expect(db.searchIds("ΚοΣ 标签专属备注")).toEqual([greekTag.id]);
    expect(db.searchIds("κοΣ 标签专属备注")).toEqual([greekTag.id]);

    // 保留重音区分：无重音 cafe 仍不误召 CAFÉ
    expect(db.searchIds("cafe")).toEqual([]);
  });
});
