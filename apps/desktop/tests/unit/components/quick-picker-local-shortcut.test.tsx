import type { ReactNode } from "react";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App from "../../../src/renderer/App";
import { ToastProvider } from "../../../src/renderer/components/ui/Toast";
import { useSettingsStore } from "../../../src/renderer/stores/settings.store";
import { renderWithI18n } from "../../helpers/i18n";
import { installWindowMocks } from "../../helpers/window";

vi.mock(
  "../../../src/renderer/services/migrations/indexeddb",
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import("../../../src/renderer/services/migrations/indexeddb")
      >();
    return {
      ...actual,
      migrateLegacyIndexedDbToMainProcess: async () => undefined,
    };
  },
);

vi.mock(
  "../../../src/renderer/services/renderer-persistence",
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import("../../../src/renderer/services/renderer-persistence")
      >();
    return { ...actual, migrateRendererPersistence: async () => undefined };
  },
);

vi.mock("../../../src/renderer/components/app/AppWorkspaceShell", () => ({
  AppWorkspaceShell: ({ overlayContent }: { overlayContent?: ReactNode }) => (
    <div data-testid="workspace-ready">{overlayContent}</div>
  ),
}));

describe("App local shortcut dispatch for quickPicker", () => {
  let toggleQuickPickerMock: ReturnType<typeof vi.fn>;
  let toggleVisibilityMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    localStorage.clear();
    toggleQuickPickerMock = vi.fn().mockResolvedValue(true);
    toggleVisibilityMock = vi.fn();

    installWindowMocks({
      api: {
        prompt: {
          getAllMeta: vi.fn().mockResolvedValue([]),
          getAll: vi.fn().mockResolvedValue([]),
          getAllTags: vi.fn().mockResolvedValue([]),
        },
        folder: {
          getAll: vi.fn().mockResolvedValue([]),
        },
        settings: {
          get: vi.fn().mockResolvedValue({}),
        },
      },
      electron: {
        getShortcuts: vi.fn().mockResolvedValue({
          showApp: "Alt+Shift+P",
          quickPicker: "Alt+Shift+Space",
          newPrompt: "CommandOrControl+N",
          search: "CommandOrControl+K",
          settings: "CommandOrControl+,",
        }),
        toggleVisibility: toggleVisibilityMock,
        quickPicker: {
          toggle: toggleQuickPickerMock,
          hide: vi.fn().mockResolvedValue(true),
          openInMain: vi.fn().mockResolvedValue(true),
          onShown: vi.fn(() => () => undefined),
          onHidden: vi.fn(() => () => undefined),
        },
      },
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("dispatches Alt+Shift+Space to window.electron.quickPicker.toggle() when quickPicker shortcut mode is local", async () => {
    useSettingsStore.setState({
      shortcutModes: {
        showApp: "local",
        quickPicker: "local",
        newPrompt: "local",
        search: "local",
        settings: "local",
      },
    });

    await act(async () => {
      await renderWithI18n(
        <ToastProvider>
          <App />
        </ToastProvider>,
        { language: "en" },
      );
    });

    await screen.findByTestId("workspace-ready");
    await waitFor(() => {
      expect(window.electron.getShortcuts).toHaveBeenCalled();
    });

    let acceptedQuickPicker = true;
    act(() => {
      acceptedQuickPicker = fireEvent.keyDown(window, {
        key: " ",
        code: "Space",
        altKey: true,
        shiftKey: true,
      });
    });
    expect(acceptedQuickPicker).toBe(false);
    expect(toggleQuickPickerMock).toHaveBeenCalledTimes(1);

    // 对照：showApp 本地快捷键继续正常工作
    let acceptedShowApp = true;
    act(() => {
      acceptedShowApp = fireEvent.keyDown(window, {
        key: "P",
        code: "KeyP",
        altKey: true,
        shiftKey: true,
      });
    });
    expect(acceptedShowApp).toBe(false);
    expect(toggleVisibilityMock).toHaveBeenCalledTimes(1);
  });
});
