import { act, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SidebarOverlays } from "../../../src/renderer/components/layout/SidebarOverlays";
import type { SidebarController } from "../../../src/renderer/components/layout/sidebar-view-types";
import { usePromptStore } from "../../../src/renderer/stores/prompt.store";
import { useSettingsStore } from "../../../src/renderer/stores/settings.store";
import { renderWithI18n } from "../../helpers/i18n";
import { installWindowMocks } from "../../helpers/window";

const MODAL_EXIT_ANIMATION_MS = 200;
const HALF_EXIT_ANIMATION_MS = 100;

vi.mock("../../../src/renderer/components/ui/Toast", () => ({
  useToast: () => ({ showToast: vi.fn() }),
}));

function buildSidebarController(
  overrides: Partial<SidebarController> = {},
): SidebarController {
  return {
    layout: "panel",
    isCollapsed: true,
    sidebarPanelWidth: 260,
    setSidebarPanelWidth: vi.fn(),
    tagManagerScope: null,
    setTagManagerScope: vi.fn(),
    isFolderModalOpen: false,
    setIsFolderModalOpen: vi.fn(),
    editingFolder: null,
    setEditingFolder: vi.fn(),
    isPasswordModalOpen: false,
    setIsPasswordModalOpen: vi.fn(),
    passwordFolder: null,
    setPasswordFolder: vi.fn(),
    unlockFolder: vi.fn(),
    openPromptFolder: vi.fn(),
    t: ((key: string, fallback?: string) =>
      fallback ?? key) as SidebarController["t"],
    ...overrides,
  } as SidebarController;
}

describe("SidebarOverlays lazy modal exit animation latch", () => {
  beforeEach(() => {
    installWindowMocks({
      api: {
        prompt: {
          getAllTags: vi.fn().mockResolvedValue(["alpha"]),
        },
      },
    });
    useSettingsStore.setState({
      promptTagCatalog: ["alpha"],
      tagFilterMode: "multi",
    } as Partial<ReturnType<typeof useSettingsStore.getState>>);
    usePromptStore.setState({
      filterTags: [],
      prompts: [],
    } as Partial<ReturnType<typeof usePromptStore.getState>>);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("defers TagManagerModal mount until first open and preserves the 200ms Modal exit animation on close", async () => {
    const initialController = buildSidebarController({ tagManagerScope: null });
    const view = await renderWithI18n(
      <SidebarOverlays controller={initialController} />,
      { language: "en" },
    );

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    const openController = buildSidebarController({
      tagManagerScope: "prompt",
    });
    await act(async () => {
      view.rerender(<SidebarOverlays controller={openController} />);
    });

    await waitFor(() => {
      expect(screen.getByRole("dialog")).toBeInTheDocument();
    });

    vi.useFakeTimers();

    const closedController = buildSidebarController({ tagManagerScope: null });
    await act(async () => {
      view.rerender(<SidebarOverlays controller={closedController} />);
    });

    // 关闭后仍在 200ms 退场动画窗口内，弹窗节点保持挂载以便平滑淡出。
    await act(async () => {
      vi.advanceTimersByTime(HALF_EXIT_ANIMATION_MS);
    });
    expect(screen.getByRole("dialog")).toBeInTheDocument();

    await act(async () => {
      vi.advanceTimersByTime(MODAL_EXIT_ANIMATION_MS);
    });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });
});
