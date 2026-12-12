import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import type {
  ImportScannedProjectRulesResult,
  RuleFileDescriptor,
  ScannedProjectRuleCandidate,
  ScanProjectRulesResult,
} from "@prompthub/shared/types";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { RuleProjectScanDialog } from "../../../src/renderer/components/rules/RuleProjectScanDialog";
import { useRulesStore } from "../../../src/renderer/stores/rules.store";
import { renderWithI18n } from "../../helpers/i18n";
import { installWindowMocks } from "../../helpers/window";

const showToastMock = vi.fn();

vi.mock("../../../src/renderer/components/ui/Toast", () => ({
  useToast: () => ({ showToast: showToastMock }),
}));

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return {
    promise,
    resolve,
    reject,
  };
}

function createSampleCandidates(): ScannedProjectRuleCandidate[] {
  return [
    {
      relativePath: "CLAUDE.md",
      targetPath: "/tmp/demo-app/CLAUDE.md",
      platformId: "claude",
      platformName: "Claude Code",
      platformIcon: "claude",
      format: "md",
      status: "new",
    },
    {
      relativePath: ".cursor/rules/frontend.mdc",
      targetPath: "/tmp/demo-app/.cursor/rules/frontend.mdc",
      platformId: "cursor",
      platformName: "Cursor",
      platformIcon: "cursor",
      format: "mdc",
      status: "new",
    },
    {
      relativePath: ".windsurf/rules/style.md",
      targetPath: "/tmp/demo-app/.windsurf/rules/style.md",
      platformId: "windsurf",
      platformName: "Windsurf",
      platformIcon: "windsurf",
      format: "md",
      status: "already-managed",
      existingRuleId: "project:existing-windsurf",
    },
    {
      relativePath: ".github/copilot-instructions.md",
      targetPath: "/tmp/demo-app/.github/copilot-instructions.md",
      platformId: "copilot",
      platformName: "GitHub Copilot",
      platformIcon: "copilot",
      format: "md",
      status: "global-conflict",
      conflictingGlobalRuleId: "copilot-global",
    },
    {
      relativePath: "AGENTS.md",
      targetPath: "/tmp/demo-app/AGENTS.md",
      platformId: "workspace",
      platformName: "Workspace",
      platformIcon: "FolderRoot",
      format: "md",
      status: "new",
    },
  ];
}

function createSampleScanResult(
  rootPath = "/tmp/demo-app",
): ScanProjectRulesResult {
  return {
    projectRootPath: rootPath,
    candidates: createSampleCandidates(),
  };
}

function createImportedDescriptor(
  id: `project:${string}`,
  relativePath: string,
  platformId: RuleFileDescriptor["platformId"],
  platformName: string,
): RuleFileDescriptor {
  return {
    id,
    platformId,
    platformName,
    platformIcon: platformId,
    platformDescription: "Project rules",
    name: relativePath,
    description: `Imported ${relativePath}`,
    path: `/tmp/demo-app/${relativePath}`,
    exists: true,
    group: "workspace",
    projectRootPath: "/tmp/demo-app",
    syncStatus: "synced",
  };
}

describe("RuleProjectScanDialog", () => {
  const loadFilesMock = vi.fn().mockResolvedValue(undefined);
  const selectRuleMock = vi.fn().mockResolvedValue(undefined);

  beforeEach(() => {
    showToastMock.mockReset();
    loadFilesMock.mockReset();
    loadFilesMock.mockResolvedValue(undefined);
    selectRuleMock.mockReset();
    selectRuleMock.mockResolvedValue(undefined);

    useRulesStore.setState({
      loadFiles: loadFilesMock,
      selectRule: selectRuleMock,
    } as Partial<ReturnType<typeof useRulesStore.getState>>);
  });

  it("locks folder picker against re-entrancy and localizes picker rejections", async () => {
    const pickerDeferred = createDeferred<string | null>();
    const selectFolderMock = vi
      .fn<() => Promise<string | null>>()
      .mockReturnValueOnce(pickerDeferred.promise)
      .mockRejectedValueOnce(new Error("raw native picker crash"));

    installWindowMocks({
      electron: {
        selectFolder: selectFolderMock,
      },
      api: {
        rules: {
          scanProject: vi.fn().mockResolvedValue(createSampleScanResult()),
        },
      },
    });

    await renderWithI18n(
      <RuleProjectScanDialog isOpen={true} onClose={vi.fn()} />,
      { language: "zh" },
    );

    const chooseFolderButton = screen.getByRole("button", { name: "选择目录" });
    fireEvent.click(chooseFolderButton);
    fireEvent.click(chooseFolderButton);

    expect(selectFolderMock).toHaveBeenCalledTimes(1);
    expect(chooseFolderButton).toBeDisabled();

    await act(async () => {
      pickerDeferred.resolve(null);
      await pickerDeferred.promise;
    });

    await waitFor(() => {
      expect(chooseFolderButton).toBeEnabled();
    });

    fireEvent.click(chooseFolderButton);

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(
        "无法打开目录选择器，请重试或手动输入路径。",
      );
    });
    expect(screen.getByRole("alert")).not.toHaveTextContent(
      "raw native picker crash",
    );
    expect(chooseFolderButton).toBeEnabled();
  });

  it("auto-scans after picking folder, renders multi-platform badges, disables non-new rows, and guards zero selection", async () => {
    const scanProjectMock = vi
      .fn<(rootPath: string) => Promise<ScanProjectRulesResult>>()
      .mockResolvedValue(createSampleScanResult());
    const importScannedProjectMock = vi.fn();

    installWindowMocks({
      electron: {
        selectFolder: vi.fn().mockResolvedValue("/tmp/demo-app"),
      },
      api: {
        rules: {
          scanProject: scanProjectMock,
          importScannedProject: importScannedProjectMock,
        },
      },
    });

    await renderWithI18n(
      <RuleProjectScanDialog isOpen={true} onClose={vi.fn()} />,
      { language: "zh" },
    );

    fireEvent.click(screen.getByRole("button", { name: "选择目录" }));

    await waitFor(() => {
      expect(scanProjectMock).toHaveBeenCalledWith("/tmp/demo-app");
    });

    expect(screen.getByText("CLAUDE.md")).toBeVisible();
    expect(screen.getByText(".cursor/rules/frontend.mdc")).toBeVisible();
    expect(screen.getByText(".windsurf/rules/style.md")).toBeVisible();
    expect(screen.getByText(".github/copilot-instructions.md")).toBeVisible();
    expect(screen.getByText("通用工作区")).toBeVisible();
    expect(screen.getByText("已纳管")).toBeVisible();
    expect(screen.getByText("与全局规则冲突")).toBeVisible();
    expect(
      screen.getByText("该规则文件已在项目规则中纳管，无需重复导入。"),
    ).toBeVisible();
    expect(
      screen.getByText(
        "该文件与已注册的全局规则路径重合，请直接在「全局规则」中管理。",
      ),
    ).toBeVisible();

    const claudeCheckbox = screen.getByRole("checkbox", {
      name: "选择 CLAUDE.md",
    });
    const windsurfCheckbox = screen.getByRole("checkbox", {
      name: "选择 .windsurf/rules/style.md",
    });
    const copilotCheckbox = screen.getByRole("checkbox", {
      name: "选择 .github/copilot-instructions.md",
    });

    expect(claudeCheckbox).toBeChecked();
    expect(windsurfCheckbox).toBeDisabled();
    expect(windsurfCheckbox).not.toBeChecked();
    expect(copilotCheckbox).toBeDisabled();
    expect(copilotCheckbox).not.toBeChecked();

    const importButton = screen.getByRole("button", {
      name: "导入选中规则（3）",
    });
    expect(importButton).toBeEnabled();

    fireEvent.click(screen.getByRole("button", { name: "取消全选" }));

    const zeroImportButton = screen.getByRole("button", {
      name: "导入选中规则（0）",
    });
    expect(zeroImportButton).toBeDisabled();
    fireEvent.click(zeroImportButton);
    expect(importScannedProjectMock).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "全选可导入项" }));
    expect(
      screen.getByRole("button", { name: "导入选中规则（3）" }),
    ).toBeEnabled();
    expect(windsurfCheckbox).not.toBeChecked();
    expect(copilotCheckbox).not.toBeChecked();
  });

  it("disables import and warns when directory input is edited without rescanning", async () => {
    const scanProjectMock = vi
      .fn<(rootPath: string) => Promise<ScanProjectRulesResult>>()
      .mockResolvedValue(createSampleScanResult("/tmp/demo-app"));

    installWindowMocks({
      api: {
        rules: {
          scanProject: scanProjectMock,
        },
      },
    });

    await renderWithI18n(
      <RuleProjectScanDialog isOpen={true} onClose={vi.fn()} />,
      { language: "zh" },
    );

    const pathInput = screen.getByLabelText("项目目录路径");
    fireEvent.change(pathInput, { target: { value: "/tmp/demo-app" } });
    fireEvent.click(screen.getByRole("button", { name: "扫描" }));

    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "导入选中规则（3）" }),
      ).toBeEnabled();
    });

    fireEvent.change(pathInput, { target: { value: "/tmp/other-app" } });

    expect(screen.getByRole("status")).toHaveTextContent(
      "目录路径已修改，请重新扫描后再导入。",
    );
    expect(
      screen.getByRole("button", { name: "导入选中规则（3）" }),
    ).toBeDisabled();
  });

  it("imports selected rules, passes custom project name, refreshes rules store, and selects first imported rule", async () => {
    const importedRule = createImportedDescriptor(
      "project:first-rule",
      "CLAUDE.md",
      "claude",
      "My Custom App / Claude Code",
    );
    const importResult: ImportScannedProjectRulesResult = {
      projectRootPath: "/tmp/demo-app",
      imported: [importedRule],
      skipped: [
        {
          relativePath: ".cursor/rules/frontend.mdc",
          reason: "already-managed",
          ruleId: "project:dup-cursor",
        },
      ],
    };
    const scanProjectMock = vi
      .fn()
      .mockResolvedValue(createSampleScanResult("/tmp/demo-app"));
    const importScannedProjectMock = vi.fn().mockResolvedValue(importResult);
    const onImportedMock = vi.fn();

    installWindowMocks({
      api: {
        rules: {
          scanProject: scanProjectMock,
          importScannedProject: importScannedProjectMock,
        },
      },
    });

    await renderWithI18n(
      <RuleProjectScanDialog
        isOpen={true}
        onClose={vi.fn()}
        onImported={onImportedMock}
      />,
      { language: "zh" },
    );

    fireEvent.change(screen.getByLabelText("项目目录路径"), {
      target: { value: "/tmp/demo-app" },
    });
    fireEvent.click(screen.getByRole("button", { name: "扫描" }));

    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "导入选中规则（3）" }),
      ).toBeEnabled();
    });

    fireEvent.click(screen.getByRole("checkbox", { name: "选择 AGENTS.md" }));
    fireEvent.change(screen.getByLabelText("项目名称（可选）"), {
      target: { value: "My Custom App" },
    });

    fireEvent.click(screen.getByRole("button", { name: "导入选中规则（2）" }));

    await waitFor(() => {
      expect(importScannedProjectMock).toHaveBeenCalledWith({
        rootPath: "/tmp/demo-app",
        projectName: "My Custom App",
        relativePaths: ["CLAUDE.md", ".cursor/rules/frontend.mdc"],
      });
    });

    await waitFor(() => {
      expect(loadFilesMock).toHaveBeenCalledWith({ force: true });
      expect(selectRuleMock).toHaveBeenCalledWith("project:first-rule");
      expect(onImportedMock).toHaveBeenCalledWith(importedRule);
    });

    expect(screen.getByText("导入完成")).toBeVisible();
    expect(screen.getByText("已导入 1 项，跳过 1 项")).toBeVisible();
    const resultPanel = screen.getByRole("status");
    const firstCandidatePath = screen.getByText("CLAUDE.md");
    expect(
      resultPanel.compareDocumentPosition(firstCandidatePath) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(resultPanel.closest(".max-h-80")).toBeNull();
    expect(showToastMock).toHaveBeenCalledWith(
      "已成功导入 1 条项目规则",
      "success",
    );
  });

  it("still refreshes rules store when unmounted while import is in flight", async () => {
    const importDeferred = createDeferred<ImportScannedProjectRulesResult>();
    const importedRule = createImportedDescriptor(
      "project:bg-rule",
      "CLAUDE.md",
      "claude",
      "Demo / Claude Code",
    );

    installWindowMocks({
      api: {
        rules: {
          scanProject: vi
            .fn()
            .mockResolvedValue(createSampleScanResult("/tmp/demo-app")),
          importScannedProject: vi.fn().mockReturnValue(importDeferred.promise),
        },
      },
    });

    const { unmount } = await renderWithI18n(
      <RuleProjectScanDialog isOpen={true} onClose={vi.fn()} />,
      { language: "zh" },
    );

    fireEvent.change(screen.getByLabelText("项目目录路径"), {
      target: { value: "/tmp/demo-app" },
    });
    fireEvent.click(screen.getByRole("button", { name: "扫描" }));

    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "导入选中规则（3）" }),
      ).toBeEnabled();
    });

    fireEvent.click(screen.getByRole("button", { name: "导入选中规则（3）" }));
    unmount();

    await act(async () => {
      importDeferred.resolve({
        projectRootPath: "/tmp/demo-app",
        imported: [importedRule],
        skipped: [],
      });
      await importDeferred.promise;
    });

    await waitFor(() => {
      expect(loadFilesMock).toHaveBeenCalledWith({ force: true });
    });
    expect(selectRuleMock).not.toHaveBeenCalled();
  });

  it("discards stale scan responses after dialog closes", async () => {
    const scanDeferred = createDeferred<ScanProjectRulesResult>();

    installWindowMocks({
      api: {
        rules: {
          scanProject: vi.fn().mockReturnValue(scanDeferred.promise),
        },
      },
    });

    const { rerender } = await renderWithI18n(
      <RuleProjectScanDialog isOpen={true} onClose={vi.fn()} />,
      { language: "zh" },
    );

    fireEvent.change(screen.getByLabelText("项目目录路径"), {
      target: { value: "/tmp/stale-app" },
    });
    fireEvent.click(screen.getByRole("button", { name: "扫描" }));

    rerender(<RuleProjectScanDialog isOpen={false} onClose={vi.fn()} />);
    rerender(<RuleProjectScanDialog isOpen={true} onClose={vi.fn()} />);

    await act(async () => {
      scanDeferred.resolve(createSampleScanResult("/tmp/stale-app"));
      await scanDeferred.promise;
    });

    expect(screen.queryByText("CLAUDE.md")).not.toBeInTheDocument();
  });

  it("localizes backend symlink and UTF-8 errors without exposing raw English text", async () => {
    const scanProjectMock = vi
      .fn()
      .mockRejectedValueOnce(
        new Error("Refusing to access project rules through a symbolic link"),
      )
      .mockRejectedValueOnce(
        new Error("Rule target file contains invalid UTF-8 bytes: /tmp/a.md"),
      );

    installWindowMocks({
      api: {
        rules: {
          scanProject: scanProjectMock,
        },
      },
    });

    await renderWithI18n(
      <RuleProjectScanDialog isOpen={true} onClose={vi.fn()} />,
      { language: "zh" },
    );

    const pathInput = screen.getByLabelText("项目目录路径");
    fireEvent.change(pathInput, { target: { value: "/tmp/symlink-project" } });
    fireEvent.click(screen.getByRole("button", { name: "扫描" }));

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(
        "出于安全限制，暂不支持通过符号链接扫描或导入项目规则。",
      );
    });
    expect(screen.getByRole("alert")).not.toHaveTextContent("symbolic link");

    fireEvent.click(screen.getByRole("button", { name: "扫描" }));

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(
        "部分选中的规则文件包含非法 UTF-8 字符，已中止本次导入。",
      );
    });
    expect(screen.getByRole("alert")).not.toHaveTextContent("invalid UTF-8");
  });
});
