import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Skill } from "@prompthub/shared/types";
import { SKILL_PACKAGE_FINGERPRINT_ALGORITHM } from "@prompthub/shared/utils/skill-source-update";
import zh from "../../../src/renderer/i18n/locales/zh.json";
import es from "../../../src/renderer/i18n/locales/es.json";
import fr from "../../../src/renderer/i18n/locales/fr.json";
import de from "../../../src/renderer/i18n/locales/de.json";
import { SkillManager } from "../../../src/renderer/components/skill/SkillManager";
import { SkillUpdateBanner } from "../../../src/renderer/components/skill/SkillUpdateBanner";
import {
  invalidateSkillRemoteUpdateCache,
  markSkillUpToDateInRemoteUpdateCache,
  recordSkillRemoteUpdateCacheEntry,
  resetSkillRemoteUpdateCacheForTests,
} from "../../../src/renderer/services/skill-library-batch-update";
import { createSkillFixture } from "../../fixtures/skills";
import { installWindowMocks } from "../../helpers/window";

type TranslationTree = Record<string, unknown>;

function getPathValue(source: TranslationTree, path: string): unknown {
  return path.split(".").reduce<unknown>((current, segment) => {
    if (!current || typeof current !== "object") return undefined;
    return (current as TranslationTree)[segment];
  }, source);
}

let activeLocaleTree: TranslationTree = zh as TranslationTree;
let activeLocaleCode = "zh";

function translate(
  key: string,
  defaultValueOrOptions?: string | Record<string, unknown>,
  maybeOptions?: Record<string, unknown>,
): string {
  const options =
    typeof defaultValueOrOptions === "object" && defaultValueOrOptions !== null
      ? defaultValueOrOptions
      : maybeOptions || {};
  const defaultValue =
    typeof defaultValueOrOptions === "string"
      ? defaultValueOrOptions
      : typeof options.defaultValue === "string"
        ? options.defaultValue
        : key;
  const value = getPathValue(activeLocaleTree, key);
  const template = typeof value === "string" ? value : defaultValue;
  return template.replace(/\{\{(\w+)\}\}/g, (_, name) =>
    String(options[name] ?? ""),
  );
}

const useSkillStoreMock = vi.fn();
const useSettingsStoreMock = vi.fn();
const useToastMock = vi.fn();
const useSkillPlatformMock = vi.fn();

vi.mock("react-i18next", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react-i18next")>()),
  useTranslation: () => ({
    t: translate,
    i18n: { language: activeLocaleCode },
  }),
}));

vi.mock("../../../src/renderer/stores/skill.store", () => ({
  useSkillStore: (selector: (state: Record<string, unknown>) => unknown) =>
    useSkillStoreMock(selector),
}));

vi.mock("../../../src/renderer/stores/settings.store", () => ({
  DEFAULT_SKILL_LIST_PAGE_SIZE: 10,
  SKILL_LIST_PAGE_SIZE_OPTIONS: [10, 25, 50, 100],
  useSettingsStore: (selector: (state: Record<string, unknown>) => unknown) =>
    useSettingsStoreMock(selector),
}));

vi.mock("../../../src/renderer/components/ui/Toast", () => ({
  useToast: () => useToastMock(),
}));

vi.mock("../../../src/renderer/hooks/useSkillPlatform", () => ({
  useSkillPlatform: () => useSkillPlatformMock(),
}));

function buildManagerState(overrides: Record<string, unknown> = {}) {
  const state = {
    skills: [] as Skill[],
    loadSkills: vi.fn().mockResolvedValue(undefined),
    deleteSkill: vi.fn().mockResolvedValue(true),
    toggleFavorite: vi.fn().mockResolvedValue(undefined),
    updateSkill: vi.fn().mockResolvedValue(null),
    selectedSkillId: null,
    selectSkill: vi.fn(),
    filterType: "all",
    searchQuery: "",
    setSearchQuery: vi.fn(),
    viewMode: "gallery",
    galleryColumns: "auto",
    setViewMode: vi.fn(),
    setGalleryColumns: vi.fn(),
    setFilterType: vi.fn(),
    filterTags: [],
    toggleFilterTag: vi.fn(),
    clearFilterTags: vi.fn(),
    isLoading: false,
    storeView: "my-skills",
    setStoreView: vi.fn(),
    deployedSkillNames: new Set<string>(),
    skillPlatformStatuses: {},
    isLoadingDeployedStatus: false,
    distributionStatusError: null,
    loadDeployedStatus: vi.fn().mockResolvedValue(undefined),
    danglingSkillIds: new Set<string>(),
    setSkillDangling: vi.fn(),
    remoteStoreEntries: {},
    registrySkills: [],
    loadRegistry: vi.fn().mockResolvedValue(undefined),
    scanLocalPreview: vi.fn().mockResolvedValue([]),
    importScannedSkills: vi.fn().mockResolvedValue({
      importedCount: 0,
      importedSkills: [],
      skipped: [],
      failed: [],
    }),
    ...overrides,
  };
  useSkillStoreMock.mockImplementation(
    (selector: (s: Record<string, unknown>) => unknown) => selector(state),
  );
  return state;
}

describe("SkillUpdateBanner & SkillManager proactive update notifications", () => {
  const showToast = vi.fn();

  beforeEach(() => {
    activeLocaleTree = zh as TranslationTree;
    activeLocaleCode = "zh";
    resetSkillRemoteUpdateCacheForTests();
    showToast.mockReset();
    useToastMock.mockReturnValue({ showToast });
    useSettingsStoreMock.mockImplementation(
      (selector: (s: Record<string, unknown>) => unknown) =>
        selector({
          visiblePlatforms: [],
          disabledPlatformIds: [],
          skillListPageSize: 10,
          setSkillListPageSize: vi.fn(),
          skillTagFilterIncludeFrontmatter: false,
        }),
    );
    useSkillPlatformMock.mockReturnValue({
      supportedPlatforms: [],
      platforms: [],
      customAgents: [],
      isLoading: false,
      refresh: vi.fn(),
    });
  });

  afterEach(() => {
    resetSkillRemoteUpdateCacheForTests();
    vi.restoreAllMocks();
  });

  it("renders banner toggle and dismiss interactions cleanly", () => {
    const onToggle = vi.fn();
    const onDismiss = vi.fn();

    const { rerender } = render(
      <SkillUpdateBanner
        updatableCount={2}
        showUpdatesOnly={false}
        onToggleShowUpdatesOnly={onToggle}
        onDismiss={onDismiss}
        t={translate as never}
      />,
    );

    expect(screen.getByTestId("skill-update-banner")).toBeInTheDocument();
    expect(screen.getByText("发现 2 个 Skill 有更新")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "查看可更新" }));
    expect(onToggle).toHaveBeenCalledTimes(1);

    rerender(
      <SkillUpdateBanner
        updatableCount={2}
        showUpdatesOnly={true}
        onToggleShowUpdatesOnly={onToggle}
        onDismiss={onDismiss}
        t={translate as never}
      />,
    );
    expect(screen.getByRole("button", { name: "显示全部" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );

    fireEvent.click(screen.getByRole("button", { name: "收起提醒" }));
    expect(onDismiss).toHaveBeenCalledTimes(1);

    rerender(
      <SkillUpdateBanner
        updatableCount={0}
        showUpdatesOnly={false}
        onToggleShowUpdatesOnly={onToggle}
        onDismiss={onDismiss}
        t={translate as never}
      />,
    );
    expect(screen.queryByTestId("skill-update-banner")).not.toBeInTheDocument();
  });

  it("proactively detects GitHub and Community Share updates, filters, shows badges, and decrements live", async () => {
    const syncFromRepo = vi.fn();
    const getRemoteGitPackageFingerprint = vi.fn(
      async (pkg: { directory?: string }) =>
        pkg.directory === "skills/gh-updatable" ? "fp-v2" : "fp-v1",
    );
    const fetchPackageShareDetail = vi.fn(async () => ({
      shareId: "share1234567",
      kind: "skill" as const,
      version: 2,
      title: "Community Alpha",
      description: "Desc",
      author: "Alice",
      license: "MIT" as const,
      visibility: "public" as const,
      tags: [],
      trust: "unreviewed" as const,
      shareUrl: "https://share.prompthub.example/s/share1234567",
      deepLinkUrl: "prompthub://share/skill/share1234567",
      payload: {
        kind: "skill" as const,
        sourceMode: "zip" as const,
        name: "community-alpha",
        tags: [],
        fileCount: 2,
        totalBytes: 100,
      },
      uses: 5,
      likes: 1,
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-02T00:00:00Z",
      existingImport: {
        assetId: "skill-community",
        importedVersion: 1,
        hasUpdate: true,
      },
    }));

    installWindowMocks({
      api: {
        skill: {
          syncFromRepo,
          getRemoteGitPackageFingerprint,
        },
        communityShare: {
          fetchPackageShareDetail,
        },
      },
    });

    const ghUpdatable = createSkillFixture({
      id: "skill-gh-updatable",
      name: "GitHub Updatable",
      source_url: "https://github.com/owner/repo/tree/main/skills/gh-updatable",
      source_branch: "main",
      source_directory: "skills/gh-updatable",
      local_repo_path: "/managed/skills/skill-gh-updatable",
      directory_fingerprint: "fp-v1",
      installed_directory_fingerprint: "fp-v1",
      fingerprint_algorithm: SKILL_PACKAGE_FINGERPRINT_ALGORITHM,
    });
    const communityUpdatable = createSkillFixture({
      id: "skill-community",
      name: "Community Updatable",
      source_id: "community-share:skill:share1234567",
      installed_version: "v1",
    });
    const ghLocalModifiedOnly = createSkillFixture({
      id: "skill-local-mod",
      name: "GitHub Local Modified",
      source_url: "https://github.com/owner/repo/tree/main/skills/gh-local-mod",
      source_branch: "main",
      source_directory: "skills/gh-local-mod",
      local_repo_path: "/managed/skills/skill-local-mod",
      directory_fingerprint: "fp-local-edit",
      installed_directory_fingerprint: "fp-v1",
      fingerprint_algorithm: SKILL_PACKAGE_FINGERPRINT_ALGORITHM,
    });
    const pureLocal = createSkillFixture({
      id: "skill-local",
      name: "Pure Local Skill",
    });

    const skills = [
      ghUpdatable,
      communityUpdatable,
      ghLocalModifiedOnly,
      pureLocal,
    ];
    buildManagerState({ skills, viewMode: "gallery" });

    render(<SkillManager />);

    await waitFor(() => {
      expect(screen.getByTestId("skill-update-banner")).toBeInTheDocument();
      expect(screen.getByText("发现 2 个 Skill 有更新")).toBeInTheDocument();
    });
    expect(syncFromRepo).not.toHaveBeenCalled();

    // Both GitHub and Community Share cards display the update badge; local-mod and pure-local do not.
    expect(
      screen.getByTestId(`skill-card-status-${ghUpdatable.id}`),
    ).toBeInTheDocument();
    expect(
      screen.getByTestId(`skill-card-status-${communityUpdatable.id}`),
    ).toBeInTheDocument();
    expect(
      screen.queryByTestId(`skill-card-status-${ghLocalModifiedOnly.id}`),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId(`skill-card-status-${pureLocal.id}`),
    ).not.toBeInTheDocument();

    // Filter to updatable skills only.
    fireEvent.click(screen.getByRole("button", { name: "查看可更新" }));
    expect(screen.getByText("GitHub Updatable")).toBeInTheDocument();
    expect(screen.getByText("Community Updatable")).toBeInTheDocument();
    expect(screen.queryByText("Pure Local Skill")).not.toBeInTheDocument();
    expect(screen.queryByText("GitHub Local Modified")).not.toBeInTheDocument();

    // Live decrement when first skill is updated.
    act(() => {
      markSkillUpToDateInRemoteUpdateCache(ghUpdatable);
    });
    await waitFor(() => {
      expect(screen.getByText("发现 1 个 Skill 有更新")).toBeInTheDocument();
      expect(screen.queryByText("GitHub Updatable")).not.toBeInTheDocument();
      expect(screen.getByText("Community Updatable")).toBeInTheDocument();
    });

    // Live auto-hide and filter auto-reset when last skill is cleared.
    act(() => {
      invalidateSkillRemoteUpdateCache(communityUpdatable.id);
    });
    await waitFor(() => {
      expect(
        screen.queryByTestId("skill-update-banner"),
      ).not.toBeInTheDocument();
      expect(screen.getByText("Pure Local Skill")).toBeInTheDocument();
      expect(screen.getByText("GitHub Updatable")).toBeInTheDocument();
    });
  });

  it("supports manual Check Updates button with plain-language Toast summaries and list view badges", async () => {
    const getRemoteGitPackageFingerprint = vi
      .fn()
      .mockResolvedValueOnce("fp-v1")
      .mockResolvedValueOnce("fp-v1")
      .mockResolvedValueOnce("fp-v2")
      .mockRejectedValueOnce(new Error("HTTP 403"));
    installWindowMocks({
      api: {
        skill: {
          detectPlatforms: vi.fn().mockResolvedValue([]),
          getRemoteGitPackageFingerprint,
        },
      },
    });

    const ghSkill = createSkillFixture({
      id: "skill-gh-list",
      name: "List Mode GitHub Skill",
      source_url: "https://github.com/owner/repo/tree/main/skills/list-gh",
      source_branch: "main",
      source_directory: "skills/list-gh",
      local_repo_path: "/managed/skills/skill-gh-list",
      directory_fingerprint: "fp-v1",
      installed_directory_fingerprint: "fp-v1",
      fingerprint_algorithm: SKILL_PACKAGE_FINGERPRINT_ALGORITHM,
    });

    buildManagerState({ skills: [ghSkill], viewMode: "list" });

    render(<SkillManager />);

    // Wait for initial silent check (returns fp-v1 -> up-to-date, no banner, no toast).
    await waitFor(() => {
      expect(getRemoteGitPackageFingerprint).toHaveBeenCalledTimes(1);
    });
    expect(screen.queryByTestId("skill-update-banner")).not.toBeInTheDocument();
    expect(showToast).not.toHaveBeenCalled();

    // 1st manual Check Updates -> returns fp-v1 -> all up-to-date Toast.
    fireEvent.click(screen.getByTestId("skill-check-updates-button"));
    await waitFor(() => {
      expect(showToast).toHaveBeenCalledWith(
        "全部已追踪的 Skill 均为最新版本",
        "success",
      );
    });

    // 2nd manual Check Updates -> returns fp-v2 -> banner appears + list badge + Toast.
    fireEvent.click(screen.getByTestId("skill-check-updates-button"));
    await waitFor(() => {
      expect(screen.getByTestId("skill-update-banner")).toBeInTheDocument();
      expect(screen.getByText("有可用更新")).toBeInTheDocument();
      expect(showToast).toHaveBeenCalledWith("发现 1 个 Skill 有更新", "info");
    });

    // 3rd manual Check Updates -> fails with 403 -> warning Toast.
    fireEvent.click(screen.getByTestId("skill-check-updates-button"));
    await waitFor(() => {
      expect(showToast).toHaveBeenCalledWith(
        "暂未发现可用更新，有 1 个来源暂不可达",
        "warning",
      );
    });
  });

  it("clears residual search query when clicking View updates from the banner", async () => {
    const getRemoteGitPackageFingerprint = vi.fn().mockResolvedValue("fp-v2");
    installWindowMocks({
      api: { skill: { getRemoteGitPackageFingerprint } },
    });

    const updatableSkill = createSkillFixture({
      id: "skill-updatable-search",
      name: "Alpha Updatable",
      source_url: "https://github.com/owner/repo/tree/main/skills/alpha",
      source_branch: "main",
      source_directory: "skills/alpha",
      local_repo_path: "/managed/skills/skill-updatable-search",
      directory_fingerprint: "fp-v1",
      installed_directory_fingerprint: "fp-v1",
      fingerprint_algorithm: SKILL_PACKAGE_FINGERPRINT_ALGORITHM,
    });
    const setSearchQuery = vi.fn();
    buildManagerState({
      skills: [updatableSkill],
      searchQuery: "Delta",
      setSearchQuery,
    });

    render(<SkillManager />);

    await waitFor(() => {
      expect(screen.getByTestId("skill-update-banner")).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "查看可更新" }));
    expect(setSearchQuery).toHaveBeenCalledWith("");
  });

  it("remembers banner dismissal across unmount/remount within the session and reopens on new updates", async () => {
    const getRemoteGitPackageFingerprint = vi.fn().mockResolvedValue("fp-v2");
    installWindowMocks({
      api: { skill: { getRemoteGitPackageFingerprint } },
    });

    const skillA = createSkillFixture({
      id: "skill-dismiss-a",
      name: "Dismiss Skill A",
      source_url: "https://github.com/owner/repo/tree/main/skills/dismiss-a",
      source_branch: "main",
      source_directory: "skills/dismiss-a",
      local_repo_path: "/managed/skills/skill-dismiss-a",
      directory_fingerprint: "fp-v1",
      installed_directory_fingerprint: "fp-v1",
      fingerprint_algorithm: SKILL_PACKAGE_FINGERPRINT_ALGORITHM,
    });
    const skillB = createSkillFixture({
      id: "skill-dismiss-b",
      name: "Dismiss Skill B",
      source_url: "https://github.com/owner/repo/tree/main/skills/dismiss-b",
      source_branch: "main",
      source_directory: "skills/dismiss-b",
      local_repo_path: "/managed/skills/skill-dismiss-b",
      directory_fingerprint: "fp-v1",
      installed_directory_fingerprint: "fp-v1",
      fingerprint_algorithm: SKILL_PACKAGE_FINGERPRINT_ALGORITHM,
    });

    buildManagerState({ skills: [skillA] });
    const firstRender = render(<SkillManager />);

    await waitFor(() => {
      expect(screen.getByTestId("skill-update-banner")).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "收起提醒" }));
    expect(screen.queryByTestId("skill-update-banner")).not.toBeInTheDocument();

    // Unmount and remount with the same updatable set -> banner stays dismissed.
    firstRender.unmount();
    buildManagerState({ skills: [skillA, skillB] });
    // Keep skillB up-to-date initially so updatable set is still only {skillA}.
    recordSkillRemoteUpdateCacheEntry(skillB, "up-to-date");

    render(<SkillManager />);
    expect(screen.queryByTestId("skill-update-banner")).not.toBeInTheDocument();

    // When a new updatable skill appears, banner reopens automatically.
    act(() => {
      recordSkillRemoteUpdateCacheEntry(skillB, "update-available");
    });
    await waitFor(() => {
      expect(screen.getByTestId("skill-update-banner")).toBeInTheDocument();
      expect(screen.getByText("发现 2 个 Skill 有更新")).toBeInTheDocument();
    });
  });

  it("reports missing version baselines honestly instead of claiming all skills are up to date", async () => {
    const fetchRemoteContent = vi.fn().mockResolvedValue("# Remote content");
    installWindowMocks({
      api: { skill: { fetchRemoteContent } },
    });

    const baselineMissingSkill = createSkillFixture({
      id: "skill-baseline-missing",
      name: "Baseline Missing URL Skill",
      content_url: "https://example.com/skills/no-baseline/SKILL.md",
      content: "# Local different text",
      instructions: "# Local different text",
      installed_content_hash: undefined,
      installed_directory_fingerprint: undefined,
    });

    buildManagerState({ skills: [baselineMissingSkill] });
    render(<SkillManager />);

    await waitFor(() => {
      expect(fetchRemoteContent).toHaveBeenCalledTimes(1);
    });

    fireEvent.click(screen.getByTestId("skill-check-updates-button"));
    await waitFor(() => {
      expect(showToast).toHaveBeenCalledWith(
        "暂未确认可用更新，有 1 个 Skill 缺少版本基线，请进入详情核对",
        "warning",
      );
    });
  });

  it("uses wrapping header layout and unified scroll container for es/fr/de locales in gallery and list modes", async () => {
    const locales: Array<[string, TranslationTree]> = [
      ["es", es as TranslationTree],
      ["fr", fr as TranslationTree],
      ["de", de as TranslationTree],
    ];

    for (const [code, tree] of locales) {
      activeLocaleCode = code;
      activeLocaleTree = tree;
      resetSkillRemoteUpdateCacheForTests();
      installWindowMocks({
        api: {
          skill: {
            detectPlatforms: vi.fn().mockResolvedValue([]),
            getRemoteGitPackageFingerprint: vi.fn().mockResolvedValue("fp-v2"),
          },
        },
      });

      const skill = createSkillFixture({
        id: `skill-${code}`,
        name: `Skill ${code}`,
        source_url: `https://github.com/owner/repo/tree/main/skills/${code}`,
        source_branch: "main",
        source_directory: `skills/${code}`,
        local_repo_path: `/managed/skills/skill-${code}`,
        directory_fingerprint: "fp-v1",
        installed_directory_fingerprint: "fp-v1",
        fingerprint_algorithm: SKILL_PACKAGE_FINGERPRINT_ALGORITHM,
      });

      buildManagerState({ skills: [skill], viewMode: "gallery" });
      const galleryRender = render(<SkillManager />);
      await waitFor(() => {
        expect(screen.getByTestId("skill-update-banner")).toBeInTheDocument();
      });

      const topRow = screen.getByTestId("skill-library-header-top-row");
      const summary = screen.getByTestId("skill-library-header-summary");
      const scrollContainer = screen.getByTestId(
        "skill-library-scroll-container",
      );
      const galleryContent = screen.getByTestId("skill-library-content-area");

      expect(topRow.className).toContain("flex-wrap");
      expect(topRow.className).not.toContain("lg:flex-row");
      expect(summary.className).toContain("min-w-56");
      expect(scrollContainer.className).toContain("overflow-y-auto");
      expect(galleryContent.className).not.toContain("overflow-y-auto");
      galleryRender.unmount();

      buildManagerState({ skills: [skill], viewMode: "list" });
      const listRender = render(<SkillManager />);
      const listContent = screen.getByTestId("skill-library-content-area");
      expect(listContent.className).toContain("min-h-64");
      listRender.unmount();
    }
  });
});
