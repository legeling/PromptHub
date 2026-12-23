import { describe, expect, it } from "vitest";
import type { Folder, Prompt, PromptSummary } from "@prompthub/shared/types";
import {
  computeVisibleSlotIds,
  filterAndSortQuickPickerPrompts,
  formatSlotBadgeLabel,
  isImeComposingEvent,
  isQuickPickerWindowSearch,
  mapDigitCodeToSlotIndex,
  matchesLocalQuickPickerShortcut,
  normalizeQuickPickerLanguage,
  resolveQuickPickerCopyPlan,
} from "../../../src/renderer/components/quick-picker/quick-picker-utils";

function makeSummary(overrides: Partial<PromptSummary>): PromptSummary {
  return {
    id: overrides.id ?? "p-1",
    title: overrides.title ?? "Untitled",
    description: overrides.description ?? "",
    tags: overrides.tags ?? [],
    folderId: overrides.folderId,
    isFavorite: overrides.isFavorite ?? false,
    isPinned: overrides.isPinned ?? false,
    usageCount: overrides.usageCount ?? 0,
    version: overrides.version ?? 1,
    currentVersion: overrides.currentVersion ?? 1,
    createdAt: overrides.createdAt ?? "2026-12-01T00:00:00.000Z",
    updatedAt: overrides.updatedAt ?? "2026-12-01T00:00:00.000Z",
    promptType: overrides.promptType ?? "text",
  };
}

function makeFolder(overrides: Partial<Folder>): Folder {
  return {
    id: overrides.id ?? "f-1",
    name: overrides.name ?? "Folder",
    order: overrides.order ?? 0,
    parentId: overrides.parentId,
    isPrivate: overrides.isPrivate ?? false,
    hideInAll: overrides.hideInAll ?? false,
    createdAt: overrides.createdAt ?? "2026-12-01T00:00:00.000Z",
    updatedAt: overrides.updatedAt ?? "2026-12-01T00:00:00.000Z",
  };
}

describe("quick-picker-utils", () => {
  it("detects ?window=quick-picker window query accurately", () => {
    expect(isQuickPickerWindowSearch("?window=quick-picker")).toBe(true);
    expect(isQuickPickerWindowSearch("?foo=1&window=quick-picker")).toBe(true);
    expect(isQuickPickerWindowSearch("")).toBe(false);
    expect(isQuickPickerWindowSearch("?window=main")).toBe(false);
  });

  it("sorts empty query by pinned first, then usageCount descending, then updatedAt descending", () => {
    const prompts: PromptSummary[] = [
      makeSummary({
        id: "normal-old",
        title: "Normal Old",
        usageCount: 10,
        updatedAt: "2026-12-01T00:00:00.000Z",
      }),
      makeSummary({
        id: "normal-hot",
        title: "Normal Hot",
        usageCount: 50,
        updatedAt: "2026-12-02T00:00:00.000Z",
      }),
      makeSummary({
        id: "pinned-low",
        title: "Pinned Low",
        isPinned: true,
        usageCount: 2,
        updatedAt: "2026-12-03T00:00:00.000Z",
      }),
      makeSummary({
        id: "pinned-high",
        title: "Pinned High",
        isPinned: true,
        usageCount: 20,
        updatedAt: "2026-12-01T00:00:00.000Z",
      }),
      makeSummary({
        id: "normal-new",
        title: "Normal New",
        usageCount: 10,
        updatedAt: "2026-12-10T00:00:00.000Z",
      }),
    ];

    const result = filterAndSortQuickPickerPrompts({
      prompts,
      folders: [],
      searchQuery: "",
    });

    expect(result.map((item) => item.id)).toEqual([
      "pinned-high",
      "pinned-low",
      "normal-hot",
      "normal-new",
      "normal-old",
    ]);
  });

  it("strictly filters locked private folders, hideInAll folders, and their descendants with zero leakage", () => {
    const folders: Folder[] = [
      makeFolder({ id: "pub", name: "Public" }),
      makeFolder({ id: "priv", name: "Secret", isPrivate: true }),
      makeFolder({ id: "priv-child", name: "Secret Child", parentId: "priv" }),
      makeFolder({ id: "hidden", name: "Archive", hideInAll: true }),
      makeFolder({
        id: "hidden-child",
        name: "Archive Child",
        parentId: "hidden",
      }),
    ];

    const prompts: PromptSummary[] = [
      makeSummary({ id: "p-root", title: "Alpha Root" }),
      makeSummary({ id: "p-pub", title: "Alpha Public", folderId: "pub" }),
      makeSummary({ id: "p-priv", title: "Alpha Secret", folderId: "priv" }),
      makeSummary({
        id: "p-priv-child",
        title: "Alpha Secret Nested",
        folderId: "priv-child",
      }),
      makeSummary({
        id: "p-hidden",
        title: "Alpha Hidden",
        folderId: "hidden",
      }),
      makeSummary({
        id: "p-hidden-child",
        title: "Alpha Hidden Nested",
        folderId: "hidden-child",
      }),
    ];

    const emptyResult = filterAndSortQuickPickerPrompts({
      prompts,
      folders,
      searchQuery: "",
    });
    expect(emptyResult.map((item) => item.id)).toEqual(["p-pub", "p-root"]);

    // 即使搜索关键词与全文命中 ID 都包含私密/隐藏条目，仍必须 0 泄露
    const searchResult = filterAndSortQuickPickerPrompts({
      prompts,
      folders,
      searchQuery: "alpha",
      fullTextMatchedIds: new Set(prompts.map((item) => item.id)),
    });
    expect(searchResult.map((item) => item.id).sort()).toEqual([
      "p-pub",
      "p-root",
    ]);
  });

  it("reuses Unicode NFC and Greek final sigma folding via prompt-filter", () => {
    const prompts: PromptSummary[] = [
      makeSummary({ id: "p-greek", title: "ΚΌΣΜΟΣ Prompt" }),
      makeSummary({ id: "p-cafe", title: "Café Review" }),
    ];

    const greekHits = filterAndSortQuickPickerPrompts({
      prompts,
      folders: [],
      searchQuery: "κόσμος",
    });
    expect(greekHits.map((item) => item.id)).toEqual(["p-greek"]);

    const nfdHits = filterAndSortQuickPickerPrompts({
      prompts,
      folders: [],
      searchQuery: "cafe\u0301",
    });
    expect(nfdHits.map((item) => item.id)).toEqual(["p-cafe"]);
  });

  it("maps Digit1..Digit9 and Digit0 to slots 0..9 and formats platform keycap labels", () => {
    expect(mapDigitCodeToSlotIndex("Digit1")).toBe(0);
    expect(mapDigitCodeToSlotIndex("Digit9")).toBe(8);
    expect(mapDigitCodeToSlotIndex("Digit0")).toBe(9);
    expect(mapDigitCodeToSlotIndex("", "0")).toBe(9);
    expect(mapDigitCodeToSlotIndex("KeyA", "a")).toBeNull();

    expect(formatSlotBadgeLabel(0, true)).toBe("⌘1");
    expect(formatSlotBadgeLabel(9, true)).toBe("⌘0");
    expect(formatSlotBadgeLabel(0, false)).toBe("Ctrl1");
    expect(formatSlotBadgeLabel(9, false)).toBe("Ctrl0");
  });

  it("computes viewport top-10 slot IDs dynamically based on element rects after scrolling", () => {
    const container = document.createElement("div");
    container.getBoundingClientRect = () =>
      ({
        top: 100,
        bottom: 300,
        left: 0,
        right: 340,
        width: 340,
        height: 200,
        x: 0,
        y: 100,
        toJSON: () => ({}),
      }) as DOMRect;

    const allIds: string[] = [];
    for (let index = 0; index < 15; index += 1) {
      const id = `p-${index + 1}`;
      allIds.push(id);
      const btn = document.createElement("button");
      btn.setAttribute("data-quick-picker-id", id);
      // 模拟已向下滚动，前 3 条在视口上方不可见
      const top = 100 + (index - 3) * 20;
      btn.getBoundingClientRect = () =>
        ({
          top,
          bottom: top + 20,
          left: 0,
          right: 320,
          width: 320,
          height: 20,
          x: 0,
          y: top,
          toJSON: () => ({}),
        }) as DOMRect;
      container.appendChild(btn);
    }

    const slotIds = computeVisibleSlotIds(container, allIds);
    expect(slotIds).toHaveLength(10);
    expect(slotIds[0]).toBe("p-4");
    expect(slotIds[9]).toBe("p-13");
  });

  it("detects IME composing events via local flag, isComposing, or keyCode 229", () => {
    expect(isImeComposingEvent({ isComposing: false, keyCode: 13 }, true)).toBe(
      true,
    );
    expect(isImeComposingEvent({ isComposing: true, keyCode: 13 }, false)).toBe(
      true,
    );
    expect(
      isImeComposingEvent({ isComposing: false, keyCode: 229 }, false),
    ).toBe(true);
    expect(
      isImeComposingEvent({ isComposing: false, keyCode: 13 }, false),
    ).toBe(false);
  });

  it("distinguishes system-only templates from templates requiring inline fill", () => {
    const basePrompt: Prompt = {
      id: "p-sys",
      title: "Clipboard Only",
      userPrompt: "Summarize:\n{{CLIPBOARD}}\nDate: {{CURRENT_DATE}}",
      tags: [],
      variables: [],
      isFavorite: false,
      isPinned: false,
      usageCount: 0,
      version: 1,
      currentVersion: 1,
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    };

    const sysPlan = resolveQuickPickerCopyPlan(basePrompt);
    expect(sysPlan.needsInlineFill).toBe(false);
    expect(sysPlan.hasClipboardVariable).toBe(true);

    const fillPlan = resolveQuickPickerCopyPlan({
      ...basePrompt,
      userPrompt: "Tone {{tone|fast|deep}}:\n{{CLIPBOARD}}",
    });
    expect(fillPlan.needsInlineFill).toBe(true);
    expect(fillPlan.userVariables[0]?.options).toEqual(["fast", "deep"]);
  });

  it("normalizes supported language codes consistently for same-language deduplication", () => {
    expect(normalizeQuickPickerLanguage("en")).toBe("en");
    expect(normalizeQuickPickerLanguage("en-US")).toBe("en");
    expect(normalizeQuickPickerLanguage("zh")).toBe("zh");
    expect(normalizeQuickPickerLanguage("zh-CN")).toBe("zh");
    expect(normalizeQuickPickerLanguage("zh-TW")).toBe("zh-TW");
    expect(normalizeQuickPickerLanguage("zh-Hant")).toBe("zh-TW");
    expect(normalizeQuickPickerLanguage("ja-JP")).toBe("ja");
    expect(normalizeQuickPickerLanguage("  ")).toBe("");
  });

  it("matches local Quick Picker accelerators accurately while ignoring empty strings and modifier-only keys", () => {
    expect(
      matchesLocalQuickPickerShortcut(
        {
          key: " ",
          code: "Space",
          metaKey: false,
          ctrlKey: false,
          altKey: true,
          shiftKey: true,
        },
        "Alt+Shift+Space",
        true,
      ),
    ).toBe(true);

    // macOS Option+Shift+Space 可能产出不间断空格 \u00A0
    expect(
      matchesLocalQuickPickerShortcut(
        {
          key: "\u00A0",
          code: "Space",
          metaKey: false,
          ctrlKey: false,
          altKey: true,
          shiftKey: true,
        },
        "Alt+Shift+Space",
        true,
      ),
    ).toBe(true);

    // macOS Option+Shift+J 产出特殊符号 Ô，应按 code 归一化为 J
    expect(
      matchesLocalQuickPickerShortcut(
        {
          key: "Ô",
          code: "KeyJ",
          metaKey: false,
          ctrlKey: false,
          altKey: true,
          shiftKey: true,
        },
        "Alt+Shift+J",
        true,
      ),
    ).toBe(true);

    expect(
      matchesLocalQuickPickerShortcut(
        {
          key: "k",
          code: "KeyK",
          metaKey: true,
          ctrlKey: false,
          altKey: false,
          shiftKey: true,
        },
        "CommandOrControl+Shift+K",
        true,
      ),
    ).toBe(true);

    expect(
      matchesLocalQuickPickerShortcut(
        {
          key: " ",
          code: "Space",
          metaKey: false,
          ctrlKey: false,
          altKey: true,
          shiftKey: true,
        },
        "",
        true,
      ),
    ).toBe(false);

    expect(
      matchesLocalQuickPickerShortcut(
        {
          key: "Alt",
          code: "AltLeft",
          metaKey: false,
          ctrlKey: false,
          altKey: true,
          shiftKey: false,
        },
        "Alt",
        true,
      ),
    ).toBe(false);
  });
});
