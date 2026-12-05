import { makeBatch, makeOutput } from "../../fixtures/generation-workbench";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ImageGenerationWorkbench } from "../../../src/renderer/components/prompt/ImageGenerationWorkbench";
import { usePromptStore } from "../../../src/renderer/stores/prompt.store";
import { useSettingsStore } from "../../../src/renderer/stores/settings.store";
import { useUIStore } from "../../../src/renderer/stores/ui.store";
import { renderWithI18n } from "../../helpers/i18n";

const runner = vi.hoisted(() => ({
  load: vi.fn().mockResolvedValue([]),
  start: vi.fn(),
  cancel: vi.fn(),
  favorite: vi.fn(),
  retry: vi.fn(),
  copyToPrompt: vi.fn(),
  listeners: [] as Array<(batches: unknown[]) => void>,
}));
const copyImage = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock("../../../src/renderer/services/generation-image-clipboard", () => ({
  copyGenerationImage: copyImage,
}));
vi.mock("../../../src/renderer/services/generation-workbench-runner", () => ({
  loadGenerationBatches: runner.load,
  startGenerationBatch: runner.start,
  cancelGenerationBatch: runner.cancel,
  setGenerationOutputFavorite: runner.favorite,
  retryGenerationBatch: runner.retry,
  copyGenerationOutputToPromptMedia: runner.copyToPrompt,
  getSupportedGenerationAspectRatios: () => ["1:1", "4:5", "16:9", "9:16"],
  subscribeGenerationBatches: (listener: (batches: unknown[]) => void) => {
    runner.listeners.push(listener);
    return () => {
      runner.listeners = runner.listeners.filter((item) => item !== listener);
    };
  },
}));
const toast = vi.hoisted(() => vi.fn());
vi.mock("../../../src/renderer/components/ui/Toast", () => ({
  useToast: () => ({ showToast: toast }),
}));

function emitBatches(batches: unknown[]) {
  act(() => runner.listeners.forEach((listener) => listener(batches)));
}

describe("ImageGenerationWorkbench pagination", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    runner.listeners = [];
    runner.load.mockResolvedValue([]);
    runner.start.mockResolvedValue({ id: "batch-1" });
    runner.copyToPrompt.mockResolvedValue("copied-output.png");
    vi.mocked(window.electron!.selectImage!).mockResolvedValue([]);
    vi.mocked(window.electron!.saveImage!).mockResolvedValue([]);
    vi.mocked(window.electron!.saveImageBuffer!).mockResolvedValue(null);
    const sourcePrompt = {
      id: "image-prompt-1", title: "Architecture poster", promptType: "image" as const,
      userPrompt: "Minimal white concrete house", variables: [], tags: [], isFavorite: false,
      isPinned: false, version: 2, currentVersion: 2, usageCount: 0,
      createdAt: "2026-07-01T00:00:00.000Z", updatedAt: "2026-07-01T00:00:00.000Z",
    };
    usePromptStore.setState({ prompts: [sourcePrompt], promptDetailCache: { [sourcePrompt.id]: sourcePrompt } });
    useSettingsStore.setState({ aiModels: [{ id: "image-model-1", type: "image", provider: "openai", apiProtocol: "openai", apiKey: "test-key", apiUrl: "https://example.com/v1", model: "gpt-image-1" }] });
    useUIStore.setState({ isSidebarCollapsed: false, isWorkbenchSidebarExpanded: false });
  });

  it("pages a 100-slot batch alongside 10,000 historical outputs", async () => {
    const slotsFor = (id: string, count: number) =>
      Array.from({ length: count }, (_, index) => ({
        index, status: "succeeded", output: makeOutput(id + "-" + index, index, index === 0),
      }));
    const history = Array.from({ length: 100 }, (_, index) =>
      makeBatch({ id: "old-" + index, slots: slotsFor("old-" + index, 100), targetCount: 100 }),
    );
    const active = makeBatch({
      id: "active", targetCount: 100, status: "running",
      slots: [...slotsFor("active", 99), { index: 99, status: "running" }],
      counts: { total: 100, succeeded: 99, running: 1, pending: 0, failed: 0, cancelled: 0, interrupted: 0 },
    });
    await renderWithI18n(<ImageGenerationWorkbench />);
    emitBatches([active, ...history]);
    const gallery = screen.getByTestId("generation-gallery");
    expect(within(gallery).getAllByTestId("generation-review-thumbnail")).toHaveLength(24);
    const nav = (label: string) => within(gallery).getByRole("navigation", { name: label });
    fireEvent.click(within(nav("1-24 / 100")).getByRole("button", { name: "Next" }));
    fireEvent.click(within(gallery).getByRole("button", { name: "Generated image 25" }));
    expect(screen.getByTestId("generation-primary-preview").querySelector("img")?.src).toContain("active-24.png");
    fireEvent.click(screen.getByRole("button", { name: "Workbench actions" }));
    const menu = screen.getByRole("menu");
    fireEvent.click(within(menu).getByRole("button", { name: "All works" }));
    const first = Array.from(gallery.querySelectorAll("img"), (image) => image.src);
    expect(first.length).toBeGreaterThan(0);
    expect(first.length).toBeLessThanOrEqual(24);
    fireEvent.click(within(nav("1-24 / 10100")).getByRole("button", { name: "Next" }));
    expect(nav("25-48 / 10100")).toBeInTheDocument();
    const second = Array.from(gallery.querySelectorAll("img"), (image) => image.src);
    expect(second.every((src) => !first.includes(src))).toBe(true);
    expect(second).toHaveLength(24);
    fireEvent.click(within(menu).getByRole("button", { name: "Favorite" }));
    await waitFor(() => expect(nav("1-24 / 101")).toBeInTheDocument());
  });
});
