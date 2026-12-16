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
    expect(
      isEditableFile({
        path: "assets/logo.png",
        content: "data:image/png;base64,AAAA",
        encoding: "data-url",
        isDirectory: false,
      }),
    ).toBe(false);
    // encoding === "text" 优先判定可编辑，即使文本内容恰好等于占位字面量
    expect(
      isEditableFile({
        path: "notes/literal-binary.csv",
        content: "[binary file]",
        encoding: "text",
        isDirectory: false,
      }),
    ).toBe(true);
    expect(
      isEditableFile({
        path: "notes/literal-large.csv",
        content: "[file too large]",
        encoding: "text",
        isDirectory: false,
      }),
    ).toBe(true);
    // 兼容旧调用方（encoding 未提供）：按占位字符串兜底判断
    expect(
      isEditableFile({
        path: "legacy/bin.dat",
        content: "[binary file]",
        isDirectory: false,
      }),
    ).toBe(false);
    expect(
      isEditableFile({
        path: "legacy/big.log",
        content: "[file too large]",
        isDirectory: false,
      }),
    ).toBe(false);
    expect(
      isEditableFile({
        path: "legacy/readme.txt",
        content: "hello",
        isDirectory: false,
      }),
    ).toBe(true);
  });

  it("allows editing and saving text files whose literal content equals [binary file] or [file too large]", async () => {
    const writeLocalFile = vi.fn().mockResolvedValue(undefined);
    const readLocalFile = vi.fn().mockImplementation(async (_id, filePath) => {
      if (filePath === "data/literal-binary.csv") {
        return {
          path: "data/literal-binary.csv",
          isDirectory: false,
          content: "[binary file]",
          encoding: "text",
        };
      }
      return {
        path: "data/literal-large.csv",
        isDirectory: false,
        content: "[file too large]",
        encoding: "text",
      };
    });

    installWindowMocks({
      api: {
        skill: {
          listLocalFiles: vi.fn().mockResolvedValue([
            { path: "data/literal-binary.csv", isDirectory: false, size: 13 },
            { path: "data/literal-large.csv", isDirectory: false, size: 16 },
          ]),
          readLocalFile,
          writeLocalFile,
        },
      },
    });

    await renderWithI18n(
      <SkillFileEditor
        skillId="skill-literal"
        skillName="literal-text"
        isOpen={true}
        mode="inline"
      />,
      { language: "en" },
    );

    await waitFor(() => {
      expect(screen.getByTestId("skill-code-editor")).toHaveTextContent(
        "[binary file]",
      );
    });
    expect(
      screen.queryByText("Binary file cannot be edited"),
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Code editor" }), {
      target: { value: "[binary file]\nupdated" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => {
      expect(writeLocalFile).toHaveBeenCalledWith(
        "skill-literal",
        "data/literal-binary.csv",
        "[binary file]\nupdated",
      );
    });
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
