import { fireEvent, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { PromptReferenceImages } from "../../../src/renderer/components/prompt/PromptReferenceImages";
import { ToastProvider } from "../../../src/renderer/components/ui/Toast";
import { renderWithI18n } from "../../helpers/i18n";
import { installWindowMocks } from "../../helpers/window";

function ReferenceImages() {
  const [images, setImages] = useState(["first.png", "second.png"]);
  return (
    <PromptReferenceImages
      images={images}
      onRemove={(index) =>
        setImages((current) => current.filter((_, i) => i !== index))
      }
    />
  );
}

describe("Prompt reference thumbnails", () => {
  it("keeps removal separate from preview and opens the remaining image", async () => {
    await renderWithI18n(<ReferenceImages />, {
      language: "en",
      reactStrictMode: true,
    });
    fireEvent.click(
      screen.getByRole("button", { name: "Remove reference image 1" }),
    );
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByAltText("preview-0")).toHaveAttribute(
      "src",
      "local-image://second.png",
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Preview reference image 1" }),
    );
    expect(screen.getByRole("img", { name: "Preview" })).toHaveAttribute(
      "src",
      "local-image://second.png",
    );
    expect(
      screen.queryByRole("button", { name: "Next image" }),
    ).not.toBeInTheDocument();
  });

  it("downloads each reference image directly without opening preview or triggering removal", async () => {
    const onRemove = vi.fn();
    const exportSpy = vi.fn().mockResolvedValue({
      canceled: false,
      filePath: "/tmp/Hero concept-2.png",
    });
    installWindowMocks({
      api: {
        image: {
          export: exportSpy,
        },
      },
    });

    await renderWithI18n(
      <ToastProvider>
        <PromptReferenceImages
          images={["first.png", "second.png"]}
          onRemove={onRemove}
          suggestedNamePrefix="Hero concept"
        />
      </ToastProvider>,
      { language: "en" },
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Download reference image 2" }),
    );

    await waitFor(() => {
      expect(exportSpy).toHaveBeenCalledWith("second.png", "Hero concept-2");
    });
    expect(onRemove).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(await screen.findByText("Image saved")).toBeInTheDocument();
  });
});
