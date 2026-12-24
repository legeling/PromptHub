import {
  act,
  cleanup,
  fireEvent,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CliStatus } from "@prompthub/shared/types";

import { CLISettings } from "../../../src/renderer/components/settings/CLISettings";
import { CliMcpConnectCard } from "../../../src/renderer/components/settings/CliMcpConnectCard";
import {
  buildCliMcpClientSnippets,
  buildCliMcpServerJsonConfig,
  CLI_MCP_CLIENT_CLAUDE_CODE,
  CLI_MCP_CLIENT_CLAUDE_DESKTOP,
  CLI_MCP_CLIENT_CODEX,
  CLI_MCP_CLIENT_CURSOR,
  CLI_MCP_CLIENT_IDS,
  CLI_MCP_COMMAND,
  CLI_MCP_SERVER_NAME,
  CLI_MCP_SUBCOMMAND,
  getCliMcpClientSnippet,
  getNextCliMcpClientId,
} from "../../../src/renderer/components/settings/cli-mcp-snippets";
import { useCLIStatusStore } from "../../../src/renderer/stores/cli-status.store";
import { renderWithI18n } from "../../helpers/i18n";
import { installWindowMocks } from "../../helpers/window";

const showToastMock = vi.fn();

const EXPECTED_CLAUDE_CODE_COMMAND =
  "claude mcp add prompthub -- prompthub serve-mcp";
const EXPECTED_CODEX_COMMAND =
  "codex mcp add prompthub -- prompthub serve-mcp";
const COPIED_RESET_WAIT_MS = 2100;
const RETRY_DELAY_MS = 240;
const PARTIAL_RESET_WAIT_MS = 1900;

const FORBIDDEN_SNIPPET_PATTERNS: readonly RegExp[] = [
  /\/Users\//i,
  /\/home\//i,
  /[A-Za-z]:\\/,
  /~\//,
  /API_KEY/i,
  /TOKEN/i,
  /SECRET/i,
  /PASSWORD/i,
];

const BASE_CLI_STATUS: CliStatus = {
  installed: false,
  command: CLI_MCP_COMMAND,
  version: null,
  packageManager: "pnpm",
  packageManagerVersion: "9.15.0",
  releaseTag: "v0.7.2",
  installCommand: null,
  manualInstallCommands: {
    pnpm: "",
    npm: "",
  },
  installSource: "",
};

vi.mock("../../../src/renderer/components/ui/Toast", () => ({
  useToast: () => ({
    showToast: showToastMock,
  }),
}));

/**
 * 断言生成的 JSON 片段符合标准 `mcpServers` 协议且不含任何多余字段。
 *
 * @param rawJson 待校验的 JSON 文本
 * @throws {Error} 当 JSON 解析失败或结构不符合预期时由 Vitest 断言抛出
 */
function expectStandardMcpServerJson(rawJson: string): void {
  const parsed = JSON.parse(rawJson) as {
    mcpServers: Record<
      string,
      {
        command: string;
        args: string[];
      }
    >;
  };

  expect(Object.keys(parsed)).toEqual(["mcpServers"]);
  expect(Object.keys(parsed.mcpServers)).toEqual([CLI_MCP_SERVER_NAME]);
  expect(parsed.mcpServers[CLI_MCP_SERVER_NAME]).toEqual({
    command: CLI_MCP_COMMAND,
    args: [CLI_MCP_SUBCOMMAND],
  });
}

describe("cli-mcp-snippets pure config generators", () => {
  it("builds exact commands and JSON snippets for all 4 clients without leaking local paths or secrets", () => {
    const snippets = buildCliMcpClientSnippets();

    expect(snippets.map((item) => item.id)).toEqual([...CLI_MCP_CLIENT_IDS]);
    expect(getCliMcpClientSnippet(CLI_MCP_CLIENT_CLAUDE_CODE).content).toBe(
      EXPECTED_CLAUDE_CODE_COMMAND,
    );
    expect(getCliMcpClientSnippet(CLI_MCP_CLIENT_CODEX).content).toBe(
      EXPECTED_CODEX_COMMAND,
    );

    const cursorSnippet = getCliMcpClientSnippet(CLI_MCP_CLIENT_CURSOR);
    const desktopSnippet = getCliMcpClientSnippet(
      CLI_MCP_CLIENT_CLAUDE_DESKTOP,
    );
    const sharedJson = buildCliMcpServerJsonConfig();

    expect(cursorSnippet.content).toBe(sharedJson);
    expect(desktopSnippet.content).toBe(sharedJson);
    expectStandardMcpServerJson(cursorSnippet.content);
    expectStandardMcpServerJson(desktopSnippet.content);

    for (const snippet of snippets) {
      for (const pattern of FORBIDDEN_SNIPPET_PATTERNS) {
        expect(snippet.content).not.toMatch(pattern);
      }
    }
  });

  it("computes roving tab keyboard navigation with wrap-around and ignores unrelated keys", () => {
    expect(
      getNextCliMcpClientId(CLI_MCP_CLIENT_CLAUDE_CODE, "ArrowRight"),
    ).toBe(CLI_MCP_CLIENT_CODEX);
    expect(
      getNextCliMcpClientId(CLI_MCP_CLIENT_CLAUDE_DESKTOP, "ArrowRight"),
    ).toBe(CLI_MCP_CLIENT_CLAUDE_CODE);
    expect(
      getNextCliMcpClientId(CLI_MCP_CLIENT_CLAUDE_CODE, "ArrowLeft"),
    ).toBe(CLI_MCP_CLIENT_CLAUDE_DESKTOP);
    expect(getNextCliMcpClientId(CLI_MCP_CLIENT_CURSOR, "Home")).toBe(
      CLI_MCP_CLIENT_CLAUDE_CODE,
    );
    expect(getNextCliMcpClientId(CLI_MCP_CLIENT_CLAUDE_CODE, "End")).toBe(
      CLI_MCP_CLIENT_CLAUDE_DESKTOP,
    );
    expect(getNextCliMcpClientId(CLI_MCP_CLIENT_CODEX, "Enter")).toBeNull();
  });
});

describe("CliMcpConnectCard component and CLISettings integration", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    installWindowMocks();
    useCLIStatusStore.setState(useCLIStatusStore.getInitialState(), true);
  });

  afterEach(() => {
    vi.useRealTimers();
    cleanup();
    vi.restoreAllMocks();
  });

  it("switches across all 4 clients, supports roving keyboard focus, and obeys focus-ring contract", async () => {
    await renderWithI18n(<CliMcpConnectCard isCliInstalled />, {
      language: "zh",
    });

    const tabs = screen.getAllByRole("tab");
    expect(tabs).toHaveLength(4);

    for (const tab of tabs) {
      expect(tab.className).toContain("rounded-lg");
      expect(tab.className).toContain("focus-visible:ring-2");
      expect(tab.className).not.toContain("focus:ring-");
      expect(tab.className).not.toMatch(/\brounded-(?:l|r)-/);

      const controlledPanelId = tab.getAttribute("aria-controls");
      expect(controlledPanelId).toBeTruthy();
      const controlledPanel = document.getElementById(controlledPanelId ?? "");
      expect(controlledPanel).not.toBeNull();
      expect(controlledPanel).toHaveAttribute("role", "tabpanel");
      expect(controlledPanel).toHaveAttribute("aria-labelledby", tab.id);
    }

    expect(screen.getAllByRole("tabpanel")).toHaveLength(1);
    expect(screen.getAllByRole("tabpanel", { hidden: true })).toHaveLength(4);

    const claudeCodeTab = screen.getByRole("tab", { name: "Claude Code" });
    const codexTab = screen.getByRole("tab", { name: "Codex" });
    const cursorTab = screen.getByRole("tab", { name: "Cursor" });
    const desktopTab = screen.getByRole("tab", { name: "Claude Desktop" });

    expect(claudeCodeTab).toHaveAttribute("aria-selected", "true");
    expect(claudeCodeTab).toHaveAttribute("tabindex", "0");
    expect(codexTab).toHaveAttribute("tabindex", "-1");
    expect(screen.getByTestId("cli-mcp-snippet-code")).toHaveTextContent(
      EXPECTED_CLAUDE_CODE_COMMAND,
    );

    claudeCodeTab.focus();
    fireEvent.keyDown(claudeCodeTab, { key: "ArrowRight" });
    expect(codexTab).toHaveAttribute("aria-selected", "true");
    expect(codexTab).toHaveAttribute("tabindex", "0");
    expect(document.activeElement).toBe(codexTab);
    expect(screen.getByTestId("cli-mcp-snippet-code")).toHaveTextContent(
      EXPECTED_CODEX_COMMAND,
    );

    fireEvent.keyDown(codexTab, { key: "End" });
    expect(desktopTab).toHaveAttribute("aria-selected", "true");
    expect(document.activeElement).toBe(desktopTab);
    expectStandardMcpServerJson(
      screen.getByTestId("cli-mcp-snippet-code").textContent ?? "",
    );

    fireEvent.click(cursorTab);
    expect(cursorTab).toHaveAttribute("aria-selected", "true");
    const visiblePanels = screen.getAllByRole("tabpanel");
    expect(visiblePanels).toHaveLength(1);
    expect(visiblePanels[0]).toHaveAttribute("aria-labelledby", cursorTab.id);
    expect(screen.getAllByRole("tabpanel", { hidden: true })).toHaveLength(4);
    expectStandardMcpServerJson(
      screen.getByTestId("cli-mcp-snippet-code").textContent ?? "",
    );

    expect(screen.queryByTestId("cli-mcp-install-hint")).not.toBeInTheDocument();
    expect(screen.getByTestId("cli-mcp-security-note")).toHaveTextContent(
      "自动排除私密目录",
    );
  });

  it("copies snippet with copied state feedback, resets after timeout or tab switch, and handles copy failure", async () => {
    const writeText = vi
      .spyOn(navigator.clipboard, "writeText")
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("Clipboard denied"));

    await renderWithI18n(<CliMcpConnectCard isCliInstalled />, {
      language: "zh",
    });

    vi.useFakeTimers();

    const copyButton = screen.getByRole("button", {
      name: "复制 Claude Code MCP 配置",
    });
    expect(copyButton).toHaveTextContent("复制配置");

    await act(async () => {
      fireEvent.click(copyButton);
      await Promise.resolve();
    });

    expect(writeText).toHaveBeenCalledWith(EXPECTED_CLAUDE_CODE_COMMAND);
    expect(copyButton).toHaveTextContent("已复制");
    expect(showToastMock).toHaveBeenCalledWith(
      "已复制 Claude Code MCP 配置",
      "success",
    );

    act(() => {
      vi.advanceTimersByTime(COPIED_RESET_WAIT_MS);
    });
    expect(copyButton).toHaveTextContent("复制配置");

    const errorLog = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    try {
      await act(async () => {
        fireEvent.click(copyButton);
        await Promise.resolve();
      });

      expect(showToastMock).toHaveBeenCalledWith("复制 MCP 配置失败", "error");
      expect(copyButton).toHaveTextContent("复制配置");
    } finally {
      errorLog.mockRestore();
    }
  });

  it("shows a restrained install hint when CLI is not installed without blocking preview or copying", async () => {
    const writeText = vi
      .spyOn(navigator.clipboard, "writeText")
      .mockResolvedValue(undefined);

    installWindowMocks({
      electron: {
        cli: {
          getStatus: vi.fn().mockResolvedValue({
            ...BASE_CLI_STATUS,
            installed: false,
          }),
          install: vi.fn(),
        },
      },
    });

    await act(async () => {
      await renderWithI18n(<CLISettings />, { language: "zh" });
    });

    const installHint = await screen.findByTestId("cli-mcp-install-hint");
    expect(installHint).toHaveTextContent("尚未检测到 PromptHub CLI");

    fireEvent.click(screen.getByRole("tab", { name: "Cursor" }));
    const copyCursorButton = screen.getByRole("button", {
      name: "复制 Cursor MCP 配置",
    });
    expect(copyCursorButton).toBeEnabled();

    fireEvent.click(copyCursorButton);
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith(buildCliMcpServerJsonConfig());
    });
    expect(copyCursorButton).toHaveTextContent("已复制");
    expect(showToastMock).toHaveBeenCalledWith(
      "已复制 Cursor MCP 配置",
      "success",
    );
  });

  it("refreshes reset timer on consecutive copies and resets copied state immediately when a retry copy fails", async () => {
    const writeText = vi
      .spyOn(navigator.clipboard, "writeText")
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("Clipboard retry denied"));

    await renderWithI18n(<CliMcpConnectCard isCliInstalled />, {
      language: "zh",
    });

    vi.useFakeTimers();

    const copyButton = screen.getByRole("button", {
      name: "复制 Claude Code MCP 配置",
    });

    // 1. 连续两次复制成功：第二次刷新计时器，原到期点仍保持「已复制」，新到期点后自动复位
    await act(async () => {
      fireEvent.click(copyButton);
      await Promise.resolve();
    });
    expect(copyButton).toHaveTextContent("已复制");

    act(() => {
      vi.advanceTimersByTime(RETRY_DELAY_MS);
    });
    await act(async () => {
      fireEvent.click(copyButton);
      await Promise.resolve();
    });
    expect(copyButton).toHaveTextContent("已复制");

    act(() => {
      vi.advanceTimersByTime(PARTIAL_RESET_WAIT_MS);
    });
    expect(copyButton).toHaveTextContent("已复制");

    act(() => {
      vi.advanceTimersByTime(RETRY_DELAY_MS);
    });
    expect(copyButton).toHaveTextContent("复制配置");

    // 2. 先复制成功、240ms 后重试失败：立即复位为「复制配置」并提示失败，不再永久卡住
    await act(async () => {
      fireEvent.click(copyButton);
      await Promise.resolve();
    });
    expect(copyButton).toHaveTextContent("已复制");

    act(() => {
      vi.advanceTimersByTime(RETRY_DELAY_MS);
    });

    const errorLog = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    try {
      await act(async () => {
        fireEvent.click(copyButton);
        await Promise.resolve();
      });

      expect(writeText).toHaveBeenCalledTimes(4);
      expect(copyButton).toHaveTextContent("复制配置");
      expect(showToastMock).toHaveBeenLastCalledWith(
        "复制 MCP 配置失败",
        "error",
      );
    } finally {
      errorLog.mockRestore();
    }
  });

  it("ignores stale copy resolution or rejection after a newer copy or tab switch", async () => {
    let rejectFirstCopy: ((reason?: unknown) => void) | null = null;
    let resolveThirdCopy: (() => void) | null = null;

    vi.spyOn(navigator.clipboard, "writeText")
      .mockImplementationOnce(
        () =>
          new Promise<void>((_resolve, reject) => {
            rejectFirstCopy = reject;
          }),
      )
      .mockResolvedValueOnce(undefined)
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveThirdCopy = resolve;
          }),
      );

    await renderWithI18n(<CliMcpConnectCard isCliInstalled />, {
      language: "zh",
    });

    const claudeCopyButton = screen.getByRole("button", {
      name: "复制 Claude Code MCP 配置",
    });

    // 1. 首次慢请求挂起，第二次快速成功，随后首次慢请求晚到失败：不得覆盖第二次成功状态或弹错
    fireEvent.click(claudeCopyButton);
    await act(async () => {
      fireEvent.click(claudeCopyButton);
      await Promise.resolve();
    });
    expect(claudeCopyButton).toHaveTextContent("已复制");
    expect(showToastMock).toHaveBeenCalledTimes(1);

    const errorLog = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    try {
      await act(async () => {
        if (rejectFirstCopy) {
          rejectFirstCopy(new Error("Stale clipboard error"));
        }
        await Promise.resolve();
      });

      expect(claudeCopyButton).toHaveTextContent("已复制");
      expect(showToastMock).toHaveBeenCalledTimes(1);
    } finally {
      errorLog.mockRestore();
    }

    // 2. 发起慢复制后切到 Codex 标签，旧请求晚到成功：不得污染 Codex 按钮或弹出旧 Toast
    fireEvent.click(claudeCopyButton);
    fireEvent.click(screen.getByRole("tab", { name: "Codex" }));

    const codexCopyButton = screen.getByRole("button", {
      name: "复制 Codex MCP 配置",
    });
    expect(codexCopyButton).toHaveTextContent("复制配置");

    await act(async () => {
      if (resolveThirdCopy) {
        resolveThirdCopy();
      }
      await Promise.resolve();
    });

    expect(codexCopyButton).toHaveTextContent("复制配置");
    expect(showToastMock).toHaveBeenCalledTimes(1);
  });
});
