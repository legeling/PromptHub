import { readdirSync, readFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { createRef } from "react";
import ts from "typescript";
import { act, fireEvent, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TFunction } from "i18next";

import { TopBar } from "../../../src/renderer/components/layout/TopBar";
import { TopBarRulesSearch } from "../../../src/renderer/components/layout/TopBarRulesSearch";
import { PromptStoreFilterBar } from "../../../src/renderer/components/prompt-store/PromptStoreFilterBar";
import { SettingsSearch } from "../../../src/renderer/components/settings/SettingsSearch";
import { SkillStoreFilterBar } from "../../../src/renderer/components/skill/SkillStoreFilterBar";
import { SkillTagSearchFilter } from "../../../src/renderer/components/skill/SkillTagSearchFilter";
import { useFolderStore } from "../../../src/renderer/stores/folder.store";
import { useMcpStore } from "../../../src/renderer/stores/mcp.store";
import { usePluginStore } from "../../../src/renderer/stores/plugin.store";
import { usePromptStore } from "../../../src/renderer/stores/prompt.store";
import { useRulesStore } from "../../../src/renderer/stores/rules.store";
import { useSettingsStore } from "../../../src/renderer/stores/settings.store";
import { useSkillStore } from "../../../src/renderer/stores/skill.store";
import { useUIStore } from "../../../src/renderer/stores/ui.store";
import { renderWithI18n } from "../../helpers/i18n";
import { installWindowMocks } from "../../helpers/window";

vi.mock("../../../src/renderer/components/ui/Toast", () => ({
  useToast: () => ({ showToast: vi.fn() }),
}));

vi.mock("../../../src/renderer/components/prompt/CreatePromptModal", () => ({
  CreatePromptModal: () => null,
}));

vi.mock("../../../src/renderer/components/prompt/QuickAddModal", () => ({
  QuickAddModal: () => null,
}));

vi.mock(
  "../../../src/renderer/components/prompt/ImagePromptReverseModal",
  () => ({
    ImagePromptReverseModal: () => null,
  }),
);

vi.mock("../../../src/renderer/components/skill/CreateSkillModal", () => ({
  CreateSkillModal: () => null,
}));

const DESKTOP_ROOT = resolve(__dirname, "../../..");

interface SplitButtonScanResult {
  totalButtons: number;
  splitButtons: string[];
  violations: string[];
}

/**
 * 从 JSX 属性节点递归提取静态字符串片段，供契约测试检查类名。
 */
function extractStringFragments(node: ts.Node): string[] {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return [node.text];
  }
  if (
    ts.isTemplateHead(node) ||
    ts.isTemplateMiddle(node) ||
    ts.isTemplateTail(node)
  ) {
    return [node.text];
  }
  const fragments: string[] = [];
  ts.forEachChild(node, (child) => {
    fragments.push(...extractStringFragments(child));
  });
  return fragments;
}

/**
 * 判断 JSX 的 data-focus-ring 属性是否显式声明为 "none"。
 */
function isFocusRingNoneAttribute(attr: ts.JsxAttribute): boolean {
  if (!attr.initializer) {
    return false;
  }
  if (ts.isStringLiteral(attr.initializer)) {
    return attr.initializer.text === "none";
  }
  if (ts.isJsxExpression(attr.initializer) && attr.initializer.expression) {
    const expr = attr.initializer.expression;
    if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
      return expr.text === "none";
    }
  }
  return false;
}

/**
 * 使用 TypeScript AST 扫描源码中的所有原生 <button> 开标签，
 * 识别带 rounded-l-/rounded-r- 的组合子按钮并校验其是否声明 data-focus-ring="none"。
 */
function scanSplitButtonsInSource(
  sourceText: string,
  displayPath: string,
): SplitButtonScanResult {
  const sourceFile = ts.createSourceFile(
    displayPath,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  const result: SplitButtonScanResult = {
    totalButtons: 0,
    splitButtons: [],
    violations: [],
  };

  const visit = (node: ts.Node): void => {
    const isButtonElement =
      (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) &&
      ts.isIdentifier(node.tagName) &&
      node.tagName.text === "button";

    if (isButtonElement) {
      result.totalButtons += 1;
      let classNameText = "";
      let hasExemptFocusRing = false;

      for (const prop of node.attributes.properties) {
        if (!ts.isJsxAttribute(prop) || !ts.isIdentifier(prop.name)) {
          continue;
        }
        if (prop.name.text === "className" && prop.initializer) {
          classNameText = extractStringFragments(prop.initializer).join(" ");
        } else if (prop.name.text === "data-focus-ring") {
          hasExemptFocusRing = isFocusRingNoneAttribute(prop);
        }
      }

      const isSplitSideRounded = /\brounded-(?:l|r)-/.test(classNameText);
      const isViewportEdgeDrawerTab =
        classNameText.includes("right-0") &&
        classNameText.includes("border-r-0");

      if (isSplitSideRounded && !isViewportEdgeDrawerTab) {
        const line =
          sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile))
            .line + 1;
        const location = `${displayPath}:${line}`;
        result.splitButtons.push(location);
        if (!hasExemptFocusRing) {
          result.violations.push(location);
        }
      }
    }

    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
  return result;
}

describe("Embedded search and global focus ring contracts", () => {
  beforeEach(() => {
    installWindowMocks();

    usePromptStore.setState({
      prompts: [],
      selectedId: null,
      selectedIds: [],
      isLoading: false,
      searchQuery: "",
      filterTags: [],
      promptTypeFilter: "all",
      sortBy: "updatedAt",
      sortOrder: "desc",
      viewMode: "card",
      galleryImageSize: "medium",
      kanbanColumns: 3,
    });

    useSettingsStore.setState({
      isDarkMode: false,
      aiModels: [],
      aiApiKey: "",
      creationMode: "manual",
    } as Partial<ReturnType<typeof useSettingsStore.getState>>);

    useFolderStore.setState({
      selectedFolderId: null,
      folders: [],
      unlockedFolderIds: new Set<string>(),
    });

    useSkillStore.setState({
      skills: [],
      searchQuery: "",
      storeSearchQuery: "",
      filterType: "all",
      filterTags: [],
      deployedSkillNames: new Set<string>(),
      storeView: "store",
      selectedSkillId: null,
      selectedRegistrySlug: null,
      storeCategory: "all",
      registrySkills: [],
      selectedStoreSourceId: "official",
      remoteStoreEntries: {},
      selectedProjectId: null,
      projectScanState: {},
    } as Partial<ReturnType<typeof useSkillStore.getState>>);

    useRulesStore.setState({
      files: [],
      searchQuery: "",
    });

    useMcpStore.setState({
      library: null,
      selectedTab: "library",
      searchQuery: "",
    } as Partial<ReturnType<typeof useMcpStore.getState>>);

    usePluginStore.setState({
      library: null,
      marketEntries: [],
      marketPreviews: {},
      marketSources: [],
      targetMatrix: [],
      selectedTab: "market",
      selectedMarketSourceId: "openai-curated",
      searchQuery: "",
      isLoading: false,
      error: null,
    } as Partial<ReturnType<typeof usePluginStore.getState>>);

    useUIStore.setState({
      appModule: "prompt",
      viewMode: "prompt",
      isSidebarCollapsed: false,
      isWorkbenchSidebarExpanded: false,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("delegates TopBar search focus ring to ToolbarSearchFrame and rounds the split create button", async () => {
    await act(async () => {
      await renderWithI18n(
        <TopBar onOpenSettings={vi.fn()} updateAvailable={null} />,
        { language: "en" },
      );
    });

    const searchInput = screen.getByRole("textbox");
    expect(searchInput).toHaveAttribute("data-focus-ring", "none");
    expect(searchInput.className).toContain("focus-visible:ring-0");
    expect(searchInput.parentElement?.className).toContain(
      "focus-within:ring-2",
    );

    const createButton = screen.getByRole("button", { name: "New" });
    const createMenuButton = screen.getByRole("button", {
      name: "Creation mode",
    });
    const splitGroup = createButton.parentElement;
    expect(splitGroup?.className).toContain("focus-group-ring");
    expect(splitGroup?.className).toContain("rounded-lg");
    expect(createButton).toHaveAttribute("data-focus-ring", "none");
    expect(createButton.className).toContain("rounded-l-lg");
    expect(createButton.className).toContain("focus-visible:outline-none");
    expect(createButton.className).toContain("focus-visible:bg-black/15");
    expect(createMenuButton).toHaveAttribute("data-focus-ring", "none");
    expect(createMenuButton.className).toContain("rounded-r-lg");
    expect(createMenuButton.className).toContain("focus-visible:outline-none");
    expect(createMenuButton.className).toContain("focus-visible:bg-black/15");
  });

  it("delegates TopBarRulesSearch focus ring strictly to ToolbarSearchFrame", async () => {
    const ref = createRef<HTMLInputElement>();
    await act(async () => {
      await renderWithI18n(<TopBarRulesSearch searchInputRef={ref} />, {
        language: "en",
      });
    });

    const searchInput = screen.getByRole("textbox");
    expect(searchInput).toHaveAttribute("data-focus-ring", "none");
    expect(searchInput.className).toContain("focus-visible:ring-0");
    expect(searchInput.parentElement?.className).toContain(
      "focus-within:ring-2",
    );
  });

  it("delegates SettingsSearch focus ring to ToolbarSearchFrame and hides webkit duplicate clear icon", async () => {
    await renderWithI18n(
      <SettingsSearch
        query="theme"
        onQueryChange={vi.fn()}
        menu={[]}
        webRuntime={false}
        onSelect={vi.fn()}
      />,
      { language: "en" },
    );

    const searchInput = screen.getByRole("searchbox", {
      name: "Search settings",
    });
    expect(searchInput).toHaveAttribute("data-focus-ring", "none");
    expect(searchInput).toHaveAttribute("data-custom-search-clear", "true");
    expect(searchInput.className).toContain("focus-visible:ring-0");
    expect(searchInput.className).toContain(
      "[&::-webkit-search-cancel-button]:appearance-none",
    );
    expect(searchInput.parentElement?.className).toContain(
      "focus-within:ring-2",
    );
    expect(
      screen.getAllByRole("button", { name: "Clear search" }),
    ).toHaveLength(1);
  });

  it("delegates PromptStoreFilterBar search input focus ring to SearchInput container", async () => {
    await renderWithI18n(
      <PromptStoreFilterBar
        totalCount={0}
        isLoading={false}
        fetchStatus={null}
        mirrorMode="auto"
        isUpdatingMirror={false}
        promptTypeFilter="all"
        trustFilter="all"
        searchDraft=""
        onPromptTypeChange={vi.fn()}
        onTrustFilterChange={vi.fn()}
        onSearchDraftChange={vi.fn()}
        onSearchSubmit={vi.fn()}
        onRefresh={vi.fn()}
        onCycleMirrorMode={vi.fn()}
      />,
      { language: "en" },
    );

    const searchInput = screen.getByRole("textbox");
    expect(searchInput).toHaveAttribute("data-focus-ring", "none");
    expect(searchInput.className).toContain("focus-visible:ring-0");
    expect(searchInput.parentElement?.className).toContain(
      "focus-within:ring-2",
    );
  });

  it("delegates SkillStoreFilterBar search input focus ring to SearchInput container", async () => {
    const t = ((_: string, fallback?: string) =>
      fallback ?? "Search skills...") as unknown as TFunction;

    await renderWithI18n(
      <SkillStoreFilterBar
        t={t}
        visible={true}
        showSearch={true}
        searchDraft="test"
        onSearchDraftChange={vi.fn()}
        onSearchSubmit={vi.fn()}
        onClearSearch={vi.fn()}
        showGenericCategories={false}
        showSkillsShFilters={false}
        categories={[]}
        category="all"
        onCategoryChange={vi.fn()}
        selectedSourceId="official"
        sourceName=""
        sourceType="git-repo"
        sourceUrl=""
        sourceBranch=""
        sourceDirectory=""
        onSourceNameChange={vi.fn()}
        onSourceTypeChange={vi.fn()}
        onSourceUrlChange={vi.fn()}
        onSourceBranchChange={vi.fn()}
        onSourceDirectoryChange={vi.fn()}
        onAddSource={vi.fn()}
      />,
      { language: "en" },
    );

    const searchInput = screen.getByRole("textbox", {
      name: "Search skills...",
    });
    expect(searchInput).toHaveAttribute("data-focus-ring", "none");
    expect(searchInput.className).toContain("focus-visible:ring-0");
    expect(searchInput.parentElement?.className).toContain(
      "focus-within:ring-2",
    );
    expect(searchInput.parentElement?.className).not.toContain(
      "focus-within:border-primary",
    );
  });

  it("delegates SkillTagSearchFilter input focus ring to SearchInput container", async () => {
    await renderWithI18n(
      <SkillTagSearchFilter
        options={["docs", "editor"]}
        selected={[]}
        onToggle={vi.fn()}
        onClear={vi.fn()}
      />,
      { language: "en" },
    );

    fireEvent.click(screen.getByRole("button", { name: "Filter by tag" }));
    const searchInput = screen.getByRole("textbox", { name: "Search tags" });
    expect(searchInput).toHaveAttribute("data-focus-ring", "none");
    expect(searchInput.className).toContain("focus-visible:ring-0");
    expect(searchInput.parentElement?.className).toContain(
      "focus-within:ring-2",
    );
  });

  it("enforces global focus rules, webkit search cancel reset, raw HSL zero-hit, and softened VariableInputModal borders", () => {
    const globalsCss = readFileSync(
      resolve(DESKTOP_ROOT, "src/renderer/styles/globals.css"),
      "utf8",
    );
    expect(globalsCss).not.toContain("@apply ring-2 ring-primary/50");
    expect(globalsCss).toContain(
      'button:where(:not([data-focus-ring="none"])):focus-visible',
    );
    expect(globalsCss).toContain(
      'input:where([type="checkbox"], [type="radio"]):focus-visible',
    );
    expect(globalsCss).not.toContain(
      'button:not([data-focus-ring="none"]):focus-visible',
    );
    expect(globalsCss).toContain(".focus-group-ring:has(:focus-visible)");
    expect(globalsCss).toContain("outline: 2px solid hsl(var(--ring) / 0.45);");
    expect(globalsCss).toContain(':not([data-focus-ring="none"])');
    expect(globalsCss).toContain(":where(");
    expect(globalsCss).toContain(
      "box-shadow: 0 0 0 1.5px hsl(var(--ring) / 0.28);",
    );
    expect(globalsCss).toContain(
      'input[type="search"][data-custom-search-clear="true"]::-webkit-search-cancel-button',
    );
    expect(globalsCss).not.toMatch(
      /^\s*input\[type="search"\]::-webkit-search-cancel-button/m,
    );

    const quickPickerCss = readFileSync(
      resolve(
        DESKTOP_ROOT,
        "src/renderer/components/quick-picker/QuickPicker.module.css",
      ),
      "utf8",
    );
    expect(quickPickerCss).toContain(".searchInput:focus-visible");
    expect(quickPickerCss).toContain("box-shadow: none;");
    expect(quickPickerCss).toContain("border-color: hsl(var(--ring) / 0.65);");
    expect(quickPickerCss).toContain(
      "box-shadow: 0 0 0 2px hsl(var(--ring) / 0.16);",
    );

    const variableModalCss = readFileSync(
      resolve(
        DESKTOP_ROOT,
        "src/renderer/components/prompt/VariableInputModal.module.css",
      ),
      "utf8",
    );
    expect(variableModalCss).toMatch(
      /\.clipboardCard\s*\{[\s\S]*border:\s*0;[\s\S]*background-color:\s*hsl\(var\(--muted\)\s*\/\s*0\.45\);/,
    );

    const promptDetailCss = readFileSync(
      resolve(
        DESKTOP_ROOT,
        "src/renderer/components/prompt/PromptDetailModal.module.css",
      ),
      "utf8",
    );
    expect(promptDetailCss).not.toMatch(/(?<!hsl\()var\(--/);

    const skillEditorCss = readFileSync(
      resolve(
        DESKTOP_ROOT,
        "src/renderer/components/skill/SkillFileEditor.css",
      ),
      "utf8",
    );
    expect(skillEditorCss).not.toMatch(/(?<!hsl\()var\(--border\)/);
  });

  it("uses TypeScript AST to ensure every split/composite child button opts out of inner focus outlines", () => {
    const componentsRoot = resolve(DESKTOP_ROOT, "src/renderer/components");
    const tsxFiles: string[] = [];

    const collectTsx = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const fullPath = resolve(dir, entry.name);
        if (entry.isDirectory()) {
          collectTsx(fullPath);
        } else if (entry.name.endsWith(".tsx")) {
          tsxFiles.push(fullPath);
        }
      }
    };
    collectTsx(componentsRoot);

    let totalButtons = 0;
    const splitButtons: string[] = [];
    const violations: string[] = [];

    for (const filePath of tsxFiles) {
      const displayPath = relative(componentsRoot, filePath);
      const scan = scanSplitButtonsInSource(
        readFileSync(filePath, "utf8"),
        displayPath,
      );
      totalButtons += scan.totalButtons;
      splitButtons.push(...scan.splitButtons);
      violations.push(...scan.violations);
    }

    expect(totalButtons).toBeGreaterThan(500);
    expect(splitButtons.length).toBeGreaterThanOrEqual(6);
    expect(
      splitButtons.filter((loc) => loc.startsWith("layout/TopBar.tsx:")),
    ).toHaveLength(2);
    expect(
      splitButtons.filter((loc) =>
        loc.startsWith("layout/PromptDetailSupplement.tsx:"),
      ),
    ).toHaveLength(2);
    expect(
      splitButtons.filter((loc) =>
        loc.startsWith("prompt/ImageGenerationComposer.tsx:"),
      ),
    ).toHaveLength(2);
    expect(violations).toEqual([]);

    const supplementSource = readFileSync(
      resolve(componentsRoot, "layout/PromptDetailSupplement.tsx"),
      "utf8",
    );
    expect(supplementSource).toContain(
      "focus-group-ring inline-flex max-w-full items-center rounded-full",
    );

    const composerSource = readFileSync(
      resolve(componentsRoot, "prompt/ImageGenerationComposer.tsx"),
      "utf8",
    );
    expect(composerSource).toContain(
      "rounded-l-md border-r border-border hover:bg-muted focus-visible:outline-none focus-visible:bg-muted",
    );
    expect(composerSource).toContain(
      "rounded-r-md border-l border-border hover:bg-muted focus-visible:outline-none focus-visible:bg-muted",
    );

    const workspaceSource = readFileSync(
      resolve(componentsRoot, "agent/AgentsWorkspace.tsx"),
      "utf8",
    );
    expect(workspaceSource).toContain(
      'className="-m-1 flex gap-4 overflow-x-auto p-1"',
    );
    expect(workspaceSource).toContain("shrink-0 scroll-mx-1 rounded-md");

    const extensionsSource = readFileSync(
      resolve(componentsRoot, "agent/AgentExtensionsPanel.tsx"),
      "utf8",
    );
    expect(extensionsSource).toContain(
      "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/30",
    );
  });

  it("rejects split/composite child buttons missing data-focus-ring=\"none\" even when arrow callbacks precede className", () => {
    const topBarSource = readFileSync(
      resolve(DESKTOP_ROOT, "src/renderer/components/layout/TopBar.tsx"),
      "utf8",
    );
    const brokenTopBar = topBarSource.replace('data-focus-ring="none"', "");
    const brokenTopBarScan = scanSplitButtonsInSource(
      brokenTopBar,
      "layout/TopBar.tsx",
    );
    expect(brokenTopBarScan.splitButtons).toHaveLength(2);
    expect(brokenTopBarScan.violations).toHaveLength(1);

    const arrowCallbackFixture = `
      export function Sample() {
        return (
          <div className="focus-group-ring rounded-lg">
            <button
              type="button"
              onClick={() => console.log("left")}
              className="rounded-l-lg px-3 py-1"
            >
              Left
            </button>
            <button
              type="button"
              data-focus-ring="none"
              onClick={() => console.log("right")}
              className="rounded-r-lg px-2 py-1"
            >
              Right
            </button>
          </div>
        );
      }
    `;
    const fixtureScan = scanSplitButtonsInSource(
      arrowCallbackFixture,
      "fixture/SplitSample.tsx",
    );
    expect(fixtureScan.totalButtons).toBe(2);
    expect(fixtureScan.splitButtons).toHaveLength(2);
    expect(fixtureScan.violations).toEqual(["fixture/SplitSample.tsx:5"]);
  });
});
