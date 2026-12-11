import { act, fireEvent, screen } from "@testing-library/react";
import type { ReactElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ExportImageResult } from "@prompthub/shared/types/image-export";

const showToastMock = vi.fn();
const exportPromptImageMock = vi.fn<
  (request: { source: string; suggestedName?: string }) => Promise<ExportImageResult>
>();

// 复现全仓 40+ 组件测试仅 mock `useToast` 的标准替身形状，验证不依赖额外 Toast 导出。
vi.mock("../../../src/renderer/components/ui/Toast", () => ({
  useToast: () => ({
    showToast: showToastMock,
  }),
}));

vi.mock("../../../src/renderer/utils/export-prompt-image", () => ({
  exportPromptImage: (request: { source: string; suggestedName?: string }) =>
    exportPromptImageMock(request),
}));

import { usePromptImageExport } from "../../../src/renderer/hooks/usePromptImageExport";
import { renderWithI18n } from "../../helpers/i18n";

function ExportHarness({ source }: { source: string }): ReactElement {
  const { isExporting, exportImage } = usePromptImageExport();
  return (
    <button
      type="button"
      disabled={isExporting}
      onClick={() => {
        void exportImage({
          source,
          suggestedNamePrefix: "Cover",
        });
      }}
    >
      Export
    </button>
  );
}

describe("usePromptImageExport", () => {
  beforeEach(() => {
    showToastMock.mockReset();
    exportPromptImageMock.mockReset();
  });

  it("does not emit toast when an in-flight export resolves or rejects after unmount", async () => {
    let resolveFirst: ((value: ExportImageResult) => void) | null = null;
    exportPromptImageMock.mockImplementationOnce(
      () =>
        new Promise<ExportImageResult>((resolve) => {
          resolveFirst = resolve;
        }),
    );

    const firstView = await renderWithI18n(
      <ExportHarness source="first.png" />,
      { language: "zh" },
    );

    fireEvent.click(screen.getByRole("button", { name: "Export" }));
    firstView.unmount();

    await act(async () => {
      resolveFirst?.({ canceled: false, filePath: "/tmp/Cover.png" });
      await Promise.resolve();
    });
    expect(showToastMock).not.toHaveBeenCalled();

    let rejectSecond: ((reason?: unknown) => void) | null = null;
    exportPromptImageMock.mockImplementationOnce(
      () =>
        new Promise<ExportImageResult>((_resolve, reject) => {
          rejectSecond = reject;
        }),
    );

    const secondView = await renderWithI18n(
      <ExportHarness source="second.png" />,
      { language: "zh" },
    );

    fireEvent.click(screen.getByRole("button", { name: "Export" }));
    secondView.unmount();

    await act(async () => {
      rejectSecond?.(new URIError("URI malformed"));
      await Promise.resolve();
    });
    expect(showToastMock).not.toHaveBeenCalled();
  });

  it("catches unexpected URIError without rejecting and shows localized failure toast", async () => {
    exportPromptImageMock.mockRejectedValueOnce(new URIError("URI malformed"));

    await renderWithI18n(<ExportHarness source="broken\uD800.png" />, {
      language: "zh",
    });

    const exportButton = screen.getByRole("button", { name: "Export" });
    await act(async () => {
      fireEvent.click(exportButton);
      await Promise.resolve();
    });

    expect(showToastMock).toHaveBeenCalledTimes(1);
    expect(showToastMock).toHaveBeenCalledWith(
      "下载图片失败，请稍后重试",
      "error",
    );
    expect(exportButton).toBeEnabled();
  });
});
