import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const showToastMock = vi.fn();

vi.mock("../../../src/renderer/services/webdav-save-sync", () => ({
  scheduleAllSaveSync: vi.fn(),
}));

vi.mock("../../../src/renderer/components/skill/SkillCodeEditor", () => ({
  getSkillCodeEditorLanguageName: () => "plaintext",
  SkillCodeEditor: ({
    value,
    editable,
    onChange,
  }: {
    path: string;
    value: string;
    editable: boolean;
    onChange: (value: string) => void;
  }) =>
    editable ? (
      <textarea
        aria-label="Code editor"
        value={value}
        onChange={(event) => onChange(event.currentTarget.value)}
      />
    ) : (
      <pre data-testid="skill-code-editor">{value}</pre>
    ),
}));

vi.mock("../../../src/renderer/components/ui/Toast", () => ({
  useToast: () => ({ showToast: showToastMock }),
}));

import { SkillFileEditor } from "../../../src/renderer/components/skill/SkillFileEditor";
import { isEditableFile } from "../../../src/renderer/components/skill/skill-file-editor-utils";
import { renderWithI18n } from "../../helpers/i18n";
import { installWindowMocks } from "../../helpers/window";

describe("SkillFileEditor CSV editing & placeholder read-only guard", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("treats text entries as editable and placeholder/data-url entries as read-only", () => {
    expect(
      isEditableFile({
        path: "data/items.csv",
        content: "a,b\n1,2\n",
        encoding: "text",
        isDirectory: false,
      }),
    ).toBe(true);
    expect(
      isEditableFile({
        path: "data/huge.csv",
        content: "[file too large]",
        encoding: "placeholder",
        isDirectory: false,
      }),
    ).toBe(false);
    expect(
      isEditableFile({
        path: "assets/archive.zip",
        content: "[binary file]",
        encoding: "placeholder",
        isDirectory: false,
      }),
    ).toBe(false);
  });

  it("edits and saves CSV files while keeping [file too large] placeholders read-only", async () => {
    const csvContent = "id,title\n1,PromptHub\n";
    const updatedCsv = "id,title\n1,PromptHub Updated\n";
    const writeLocalFile = vi.fn().mockResolvedValue(undefined);
    const readLocalFile = vi.fn().mockImplementation(async (_id, filePath) => {
      if (filePath === "data/items.csv") {
        return {
          path: "data/items.csv",
          isDirectory: false,
          content: csvContent,
          encoding: "text",
        };
      }
      return {
        path: "data/huge.csv",
        isDirectory: false,
        content: "[file too large]",
        encoding: "placeholder",
      };
    });

    installWindowMocks({
      api: {
        skill: {
          listLocalFiles: vi.fn().mockResolvedValue([
            { path: "data/items.csv", isDirectory: false, size: 21 },
            { path: "data/huge.csv", isDirectory: false, size: 2_000_000 },
          ]),
          readLocalFile,
          writeLocalFile,
        },
      },
    });

    const { container } = await renderWithI18n(
      <SkillFileEditor
        skillId="skill-1"
        skillName="writer"
        isOpen={true}
        mode="inline"
      />,
      { language: "en" },
    );

    await waitFor(() => {
      expect(screen.getByTestId("skill-code-editor")).toHaveTextContent(
        "id,title",
      );
    });

    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Code editor" }), {
      target: { value: updatedCsv },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => {
      expect(writeLocalFile).toHaveBeenCalledWith(
        "skill-1",
        "data/items.csv",
        updatedCsv,
      );
    });

    const treeList = container.querySelector(
      ".skill-file-editor__tree-list",
    ) as HTMLElement;
    const dataFolder = within(treeList).getByRole("button", { name: /data/i });
    if (dataFolder.getAttribute("aria-expanded") !== "true") {
      fireEvent.click(dataFolder);
    }
    fireEvent.click(within(treeList).getByText("huge.csv"));

    await waitFor(() => {
      expect(screen.getByTestId("skill-code-editor")).toHaveTextContent(
        "[file too large]",
      );
    });
    expect(
      screen.queryByRole("button", { name: "Edit" }),
    ).not.toBeInTheDocument();
    expect(screen.getByText("Read only")).toBeInTheDocument();
  });
});
