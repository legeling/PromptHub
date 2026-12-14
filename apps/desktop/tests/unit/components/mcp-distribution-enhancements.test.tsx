import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { useTranslation } from "react-i18next";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { McpTargetPreset } from "@prompthub/core";
import type {
  McpAddressResolveResult,
  McpHandshakeProbeResult,
  McpServerConfig,
  McpTargetBinding,
} from "@prompthub/shared/types/mcp";
import { McpMarketView } from "../../../src/renderer/components/mcp/McpMarketView";
import { McpHandshakeBadge } from "../../../src/renderer/components/mcp/McpHandshakeBadge";
import { McpServerList } from "../../../src/renderer/components/mcp/McpServerList";
import { ConfirmationHost } from "../../../src/renderer/components/ui/ConfirmationHost";
import { useMcpTargetActions } from "../../../src/renderer/components/mcp/useMcpTargetActions";
import { useMcpStore } from "../../../src/renderer/stores/mcp.store";
import { renderWithI18n } from "../../helpers/i18n";
import { installWindowMocks } from "../../helpers/window";

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const sampleResolvedGithub: McpAddressResolveResult = {
  sourceKind: "github",
  sourceUrl: "https://github.com/acme/demo-mcp/tree/main/packages/server",
  normalizedPackage: "acme/demo-mcp",
  branch: "main",
  subdirectory: "packages/server",
  draft: {
    name: "demo-mcp",
    displayName: "Demo MCP",
    description: "Demo server resolved from GitHub",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@acme/demo-mcp"],
  },
  envVariables: [
    {
      name: "ACME_API_KEY",
      required: true,
      sensitive: true,
      description: "API token for Acme",
    },
    {
      name: "ACME_REGION",
      required: false,
      sensitive: false,
      defaultValue: "us-east",
    },
  ],
  safetySummary: {
    commandSummary: "npx -y @acme/demo-mcp",
    externalDomains: ["api.acme.dev"],
    warnings: ["Runs external npm package via npx"],
  },
};

const sampleServer: McpServerConfig = {
  id: "mcp-1",
  name: "demo-mcp",
  displayName: "Demo MCP",
  description: "Demo server",
  transport: "stdio",
  command: "npx",
  args: ["-y", "@acme/demo-mcp"],
  enabled: true,
  paused: false,
  source: { type: "manual" },
  createdAt: 1,
  updatedAt: 1,
};

const codexPreset: McpTargetPreset = {
  id: "codex",
  target: "codex",
  scope: "global",
  label: "Codex CLI",
  path: "/tmp/.codex/config.toml",
  platformId: "codex",
};

const claudePreset: McpTargetPreset = {
  id: "claude",
  target: "claude",
  scope: "global",
  label: "Claude Code",
  path: "/tmp/.claude.json",
  platformId: "claude",
};

describe("MCP distribution enhancements (SPRINT-02 Part 2)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useMcpStore.setState({
      library: null,
      handshakeResults: {},
      probingServerIds: {},
      pausingServerIds: {},
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("debounces pasted GitHub URL, masks sensitive env vars, and installs with probeAfterInstall", async () => {
    vi.useFakeTimers();
    const onAddressInstalled = vi.fn();
    const { api } = installWindowMocks({
      api: {
        mcp: {
          resolveAddress: vi.fn().mockResolvedValue(sampleResolvedGithub),
          installResolved: vi.fn().mockResolvedValue({
            server: sampleServer,
          }),
        },
      },
    });

    await renderWithI18n(
      <McpMarketView
        templates={[]}
        sources={[]}
        selectedSourceId="prompthub-official"
        installedServers={[]}
        onInstall={vi.fn()}
        onCheckUpdate={vi.fn()}
        onUpdate={vi.fn()}
        onAddressInstalled={onAddressInstalled}
      />,
      { language: "zh" },
    );

    const searchInput = screen.getByPlaceholderText(
      "搜索 MCP 或粘贴 GitHub / PyPI / npm 地址",
    );
    fireEvent.change(searchInput, {
      target: {
        value: "https://github.com/acme/demo-mcp/tree/main/packages/server",
      },
    });

    expect(api.mcp.resolveAddress).not.toHaveBeenCalled();

    await act(async () => {
      vi.advanceTimersByTime(320);
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(api.mcp.resolveAddress).toHaveBeenCalledWith(
      "https://github.com/acme/demo-mcp/tree/main/packages/server",
    );
    expect(screen.getByText("Demo MCP")).toBeInTheDocument();
    expect(screen.getByText("npx -y @acme/demo-mcp")).toBeInTheDocument();
    expect(screen.getByText("api.acme.dev")).toBeInTheDocument();

    const secretInput = screen.getByLabelText(/ACME_API_KEY/u, {
      selector: "input",
    }) as HTMLInputElement;
    expect(secretInput.type).toBe("password");

    fireEvent.click(
      screen.getByRole("button", { name: "显示内容: ACME_API_KEY" }),
    );
    expect(secretInput.type).toBe("text");

    fireEvent.change(secretInput, { target: { value: "secret-123" } });

    const probeCheckbox = screen.getByRole("checkbox", {
      name: "安装后立即检测连接",
    }) as HTMLInputElement;
    expect(probeCheckbox.checked).toBe(true);

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "一键安装" }));
      await Promise.resolve();
    });

    expect(api.mcp.installResolved).toHaveBeenCalledWith({
      draft: sampleResolvedGithub.draft,
      envValues: {
        ACME_API_KEY: "secret-123",
        ACME_REGION: "us-east",
      },
      probeAfterInstall: true,
    });
    expect(onAddressInstalled).toHaveBeenCalledWith(
      { server: sampleServer },
      { navigateToServer: true },
    );
  });

  it("blocks installResolved when a required env var is empty or whitespace-only", async () => {
    vi.useFakeTimers();
    const { api } = installWindowMocks({
      api: {
        mcp: {
          resolveAddress: vi.fn().mockResolvedValue(sampleResolvedGithub),
          installResolved: vi.fn(),
        },
      },
    });

    await renderWithI18n(
      <McpMarketView
        templates={[]}
        sources={[]}
        selectedSourceId="prompthub-official"
        installedServers={[]}
        onInstall={vi.fn()}
        onCheckUpdate={vi.fn()}
        onUpdate={vi.fn()}
      />,
      { language: "zh" },
    );

    const searchInput = screen.getByPlaceholderText(
      "搜索 MCP 或粘贴 GitHub / PyPI / npm 地址",
    );
    fireEvent.change(searchInput, {
      target: { value: "https://github.com/acme/demo-mcp" },
    });
    await act(async () => {
      vi.advanceTimersByTime(320);
    });
    await act(async () => {
      await Promise.resolve();
    });

    const secretInput = screen.getByLabelText(/ACME_API_KEY/u, {
      selector: "input",
    }) as HTMLInputElement;
    fireEvent.change(secretInput, { target: { value: "   " } });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "一键安装" }));
      await Promise.resolve();
    });

    expect(api.mcp.installResolved).not.toHaveBeenCalled();
    expect(secretInput).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByRole("alert")).toHaveTextContent("ACME_API_KEY");
  });

  it("isolates late install errors/successes across address switch and wipes secrets on clear/close", async () => {
    vi.useFakeTimers();
    const installA = createDeferred<{ server: McpServerConfig }>();
    const onAddressInstalled = vi.fn();
    const resolveAddress = vi
      .fn()
      .mockResolvedValueOnce(sampleResolvedGithub)
      .mockResolvedValueOnce({
        ...sampleResolvedGithub,
        sourceKind: "npm",
        normalizedPackage: "second-mcp",
        draft: {
          ...sampleResolvedGithub.draft,
          name: "second-mcp",
          displayName: "Second MCP",
        },
        envVariables: [
          {
            name: "ACME_API_KEY",
            required: true,
            sensitive: true,
          },
        ],
      });

    installWindowMocks({
      api: {
        mcp: {
          resolveAddress,
          installResolved: vi.fn().mockReturnValueOnce(installA.promise),
        },
      },
    });

    await renderWithI18n(
      <McpMarketView
        templates={[]}
        sources={[]}
        selectedSourceId="prompthub-official"
        installedServers={[]}
        onInstall={vi.fn()}
        onCheckUpdate={vi.fn()}
        onUpdate={vi.fn()}
        onAddressInstalled={onAddressInstalled}
      />,
      { language: "zh" },
    );

    const searchInput = screen.getByPlaceholderText(
      "搜索 MCP 或粘贴 GitHub / PyPI / npm 地址",
    );
    fireEvent.change(searchInput, {
      target: { value: "https://github.com/acme/demo-mcp" },
    });
    await act(async () => {
      vi.advanceTimersByTime(320);
    });
    await act(async () => {
      await Promise.resolve();
    });

    const secretInputA = screen.getByLabelText(/ACME_API_KEY/u, {
      selector: "input",
    }) as HTMLInputElement;
    fireEvent.click(
      screen.getByRole("button", { name: "显示内容: ACME_API_KEY" }),
    );
    expect(secretInputA.type).toBe("text");
    fireEvent.change(secretInputA, { target: { value: "top-secret-A" } });

    // 发起 A 的安装，在返回前切换到地址 B
    fireEvent.click(screen.getByRole("button", { name: "一键安装" }));

    fireEvent.change(searchInput, {
      target: { value: "https://www.npmjs.com/package/second-mcp" },
    });
    await act(async () => {
      vi.advanceTimersByTime(320);
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(screen.getByText("Second MCP")).toBeInTheDocument();
    const secretInputB = screen.getByLabelText(/ACME_API_KEY/u, {
      selector: "input",
    }) as HTMLInputElement;
    // 切换后敏感值与显隐态均已重置
    expect(secretInputB.value).toBe("");
    expect(secretInputB.type).toBe("password");

    // A 迟到成功返回：仅通知不强制跳转，且不破坏 B 预览
    await act(async () => {
      installA.resolve({ server: sampleServer });
      await Promise.resolve();
    });

    expect(onAddressInstalled).toHaveBeenCalledWith(
      { server: sampleServer },
      { navigateToServer: false },
    );
    expect(screen.getByText("Second MCP")).toBeInTheDocument();

    // 验证 A 迟到报错不污染 B 预览，且关闭/清空彻底重置敏感状态
    const installB = createDeferred<{ server: McpServerConfig }>();
    (window.api.mcp.installResolved as ReturnType<typeof vi.fn>).mockReturnValueOnce(
      installB.promise,
    );
    fireEvent.change(secretInputB, { target: { value: "secret-B" } });
    fireEvent.click(screen.getByRole("button", { name: "一键安装" }));
    fireEvent.click(screen.getByRole("button", { name: "关闭" }));

    await act(async () => {
      installB.reject(new Error("late B failure"));
      await Promise.resolve();
    });

    expect(screen.queryByText("late B failure")).not.toBeInTheDocument();
  });

  it("sanitizes IPC handshake throw and never leaks raw secrets or paths in badge or title", async () => {
    installWindowMocks({
      api: {
        mcp: {
          probeHandshake: vi
            .fn()
            .mockRejectedValue(
              new Error(
                "Error invoking remote method 'mcp:probeHandshake': Bearer sk-live-secret-999 at /Users/alice/.env",
              ),
            ),
        },
      },
    });

    await expect(
      useMcpStore.getState().probeHandshake("srv-ipc-err"),
    ).rejects.toThrow();

    const stored = useMcpStore.getState().handshakeResults["srv-ipc-err"];
    expect(stored?.status).toBe("failed");
    expect(stored?.errorReason).toBeUndefined();

    await renderWithI18n(
      <McpHandshakeBadge
        serverId="srv-ipc-err"
        status="failed"
        result={stored}
        compact={false}
      />,
      { language: "zh" },
    );

    const badge = screen.getByTestId("mcp-handshake-badge-srv-ipc-err");
    expect(badge.textContent).not.toContain("sk-live-secret-999");
    expect(badge.textContent).not.toContain("/Users/alice");
    expect(badge).toHaveTextContent("无法完成连接检测，请检查服务配置后重试");
  });

  it("shows warning toast when pause or resume has partial failed targets", async () => {
    const showToast = vi.fn();
    const setServerPaused = vi.fn().mockResolvedValue({
      server: { ...sampleServer, paused: true },
      paused: true,
      retainedBindingCount: 2,
      affectedTargets: [
        {
          bindingId: "b1",
          target: "codex",
          path: codexPreset.path,
          action: "withdrawn",
        },
        {
          bindingId: "b2",
          target: "claude",
          path: claudePreset.path,
          action: "failed",
          reason: "permission denied",
        },
      ],
    });

    let toggleFn: ((serverId: string, paused: boolean) => Promise<void>) | null =
      null;

    function ActionHarness() {
      const actions = useMcpTargetActions({
        bindings: {
          mcpStore: { setServerPaused } as never,
          showToast,
          t: ((key: string, params?: Record<string, unknown>) =>
            `${key}:${JSON.stringify(params ?? {})}`) as never,
          disabledPlatformIds: [],
        } as never,
        openServerDetail: vi.fn(),
        reportError: vi.fn(),
        state: {} as never,
        targets: {} as never,
      });
      toggleFn = actions.handleTogglePaused;
      return null;
    }

    await renderWithI18n(<ActionHarness />, { language: "zh" });
    await act(async () => {
      await toggleFn?.("mcp-1", true);
    });

    expect(showToast).toHaveBeenCalledWith(
      expect.stringContaining("mcp.pause.pausedPartialFailureToast"),
      "warning",
    );
    expect(showToast).toHaveBeenCalledWith(
      expect.stringContaining('"succeeded":1,"failed":1,"retained":2'),
      "warning",
    );
  });

  it("shows explicit conflict dialog on pause and keeps external config when user skips conflicted targets", async () => {
    const showToast = vi.fn();
    const setServerPaused = vi.fn().mockResolvedValue({
      server: { ...sampleServer, paused: true },
      paused: true,
      retainedBindingCount: 2,
      affectedTargets: [
        {
          bindingId: "b1",
          target: "codex",
          path: codexPreset.path,
          action: "withdrawn",
        },
        {
          bindingId: "b2",
          target: "claude",
          path: claudePreset.path,
          action: "conflict",
          conflictKind: "external-modified",
        },
      ],
    });

    let toggleFn: ((serverId: string, paused: boolean) => Promise<void>) | null =
      null;

    function ActionHarness() {
      const actions = useMcpTargetActions({
        bindings: {
          mcpStore: { setServerPaused } as never,
          showToast,
          t: ((key: string, params?: Record<string, unknown>) => {
            if (key === "mcp.pause.conflictKeepExternalButton") {
              return "保留外部配置（跳过冲突目标）";
            }
            if (key === "mcp.pause.conflictOverwriteButton") {
              return "覆盖冲突目标";
            }
            return `${key}:${JSON.stringify(params ?? {})}`;
          }) as never,
          disabledPlatformIds: [],
        } as never,
        openServerDetail: vi.fn(),
        reportError: vi.fn(),
        state: {} as never,
        targets: { visibleTargetPresets: [codexPreset, claudePreset] } as never,
      });
      toggleFn = actions.handleTogglePaused;
      return <ConfirmationHost />;
    }

    await renderWithI18n(<ActionHarness />, { language: "zh" });

    let pendingToggle: Promise<void> | undefined;
    await act(async () => {
      pendingToggle = toggleFn?.("mcp-1", true);
      await Promise.resolve();
    });

    expect(screen.getByRole("alertdialog")).toBeInTheDocument();
    expect(screen.getByRole("alertdialog").textContent).toContain(
      claudePreset.path,
    );

    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", { name: "保留外部配置（跳过冲突目标）" }),
      );
      await pendingToggle;
    });

    expect(setServerPaused).toHaveBeenCalledTimes(1);
    expect(setServerPaused).toHaveBeenCalledWith("mcp-1", true);
    expect(showToast).toHaveBeenCalledWith(
      expect.stringContaining("mcp.pause.pausedWithKeptConflictsToast"),
      "warning",
    );
  });

  it("re-invokes setServerPaused with only conflicted forceBindingIds when user chooses overwrite on resume", async () => {
    const showToast = vi.fn();
    const refreshVisibleTargetStatus = vi.fn().mockResolvedValue(undefined);
    const setServerPaused = vi
      .fn()
      .mockResolvedValueOnce({
        server: { ...sampleServer, paused: false },
        paused: false,
        retainedBindingCount: 2,
        affectedTargets: [
          {
            bindingId: "b1",
            target: "codex",
            path: codexPreset.path,
            action: "restored",
          },
          {
            bindingId: "b2",
            target: "claude-desktop",
            path: "/Users/example/Library/Application Support/Claude/claude_desktop_config.json",
            action: "conflict",
            conflictKind: "external-added",
          },
          {
            bindingId: "b3",
            target: "claude",
            path: "/Users/example/.claude.json",
            action: "conflict",
            conflictKind: "external-added",
          },
        ],
      })
      .mockResolvedValueOnce({
        server: { ...sampleServer, paused: false },
        paused: false,
        retainedBindingCount: 2,
        affectedTargets: [
          {
            bindingId: "b1",
            target: "codex",
            path: codexPreset.path,
            action: "restored",
          },
          {
            bindingId: "b2",
            target: "claude-desktop",
            path: "/Users/example/Library/Application Support/Claude/claude_desktop_config.json",
            action: "restored",
          },
          {
            bindingId: "b3",
            target: "claude",
            path: "/Users/example/.claude.json",
            action: "restored",
          },
        ],
      });

    let toggleFn: ((serverId: string, paused: boolean) => Promise<void>) | null =
      null;

    function ActionHarness() {
      const actions = useMcpTargetActions({
        bindings: {
          mcpStore: { setServerPaused, targetPresets: [codexPreset] } as never,
          showToast,
          t: ((key: string, params?: Record<string, unknown>) => {
            if (key === "mcp.pause.conflictKeepExternalButton") {
              return "保留外部配置（跳过冲突目标）";
            }
            if (key === "mcp.pause.conflictOverwriteButton") {
              return "覆盖冲突目标";
            }
            return `${key}:${JSON.stringify(params ?? {})}`;
          }) as never,
          disabledPlatformIds: [],
        } as never,
        openServerDetail: vi.fn(),
        reportError: vi.fn(),
        state: {} as never,
        targets: {
          visibleTargetPresets: [codexPreset],
          refreshVisibleTargetStatus,
        } as never,
      });
      toggleFn = actions.handleTogglePaused;
      return <ConfirmationHost />;
    }

    await renderWithI18n(<ActionHarness />, { language: "zh" });

    let pendingToggle: Promise<void> | undefined;
    await act(async () => {
      pendingToggle = toggleFn?.("mcp-1", false);
      await Promise.resolve();
    });

    // Conflict path list must be left-aligned and map internal slugs to readable platform names
    const dialog = screen.getByRole("alertdialog");
    const messageEl = dialog.querySelector<HTMLElement>("[id]");
    const describedById = dialog.getAttribute("aria-describedby");
    const messageContainer = describedById
      ? document.getElementById(describedById)
      : messageEl;
    expect(messageContainer).toHaveClass("text-left");
    expect(dialog.textContent).toContain("Claude Desktop");
    expect(dialog.textContent).toContain("Claude Code");
    expect(dialog.textContent).not.toContain("• claude-desktop (");
    expect(dialog.textContent).not.toContain("• claude (");

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "覆盖冲突目标" }));
      await pendingToggle;
    });

    expect(setServerPaused).toHaveBeenCalledTimes(2);
    expect(setServerPaused).toHaveBeenNthCalledWith(1, "mcp-1", false);
    expect(setServerPaused).toHaveBeenNthCalledWith(2, "mcp-1", false, {
      forceBindingIds: ["b2", "b3"],
    });
    expect(refreshVisibleTargetStatus).toHaveBeenCalledTimes(1);
    expect(showToast).toHaveBeenCalledWith(
      expect.stringContaining("mcp.pause.resumedToast"),
      "success",
    );
  });

  it("keeps conflict dialog buttons pinned with scrollable message region for 15+ long target paths and renders accurate real-locale toasts for all-failed, all-conflict, and mixed outcomes", async () => {
    const showToast = vi.fn();
    const manyConflicts = Array.from({ length: 15 }, (_, idx) => ({
      bindingId: `b-${idx}`,
      target: "claude" as const,
      path: `/Users/example/very/long/workspace/path/segment-${idx}/nested/config/mcp_servers.json`,
      action: "conflict" as const,
      conflictKind: "external-modified" as const,
    }));
    const manyFailed = Array.from({ length: 15 }, (_, idx) => ({
      bindingId: `b-${idx}`,
      target: "claude" as const,
      path: `/Users/example/very/long/workspace/path/segment-${idx}/nested/config/mcp_servers.json`,
      action: "failed" as const,
      reason: "invalid utf-8",
    }));
    const setServerPaused = vi
      .fn()
      // 1. All 15 conflicts on pause -> paused stays false
      .mockResolvedValueOnce({
        server: { ...sampleServer, paused: false },
        paused: false,
        retainedBindingCount: 15,
        affectedTargets: manyConflicts,
      })
      // 2. All 15 failed on pause -> paused stays false
      .mockResolvedValueOnce({
        server: { ...sampleServer, paused: false },
        paused: false,
        retainedBindingCount: 15,
        affectedTargets: manyFailed,
      })
      // 3. All 15 failed on resume -> paused stays true
      .mockResolvedValueOnce({
        server: { ...sampleServer, paused: true },
        paused: true,
        retainedBindingCount: 15,
        affectedTargets: manyFailed,
      })
      // 4. Mixed pause: 1 withdrawn, 1 conflict, 1 failed -> paused becomes true
      .mockResolvedValueOnce({
        server: { ...sampleServer, paused: true },
        paused: true,
        retainedBindingCount: 3,
        affectedTargets: [
          {
            bindingId: "b-ok",
            target: "codex",
            path: codexPreset.path,
            action: "withdrawn",
          },
          {
            bindingId: "b-conflict",
            target: "claude",
            path: claudePreset.path,
            action: "conflict",
            conflictKind: "external-modified",
          },
          {
            bindingId: "b-fail",
            target: "claude",
            path: "/tmp/broken.json",
            action: "failed",
            reason: "invalid utf-8",
          },
        ],
      })
      // 5. Mixed resume: 1 restored, 1 conflict, 1 failed -> paused becomes false
      .mockResolvedValueOnce({
        server: { ...sampleServer, paused: false },
        paused: false,
        retainedBindingCount: 3,
        affectedTargets: [
          {
            bindingId: "b-ok",
            target: "codex",
            path: codexPreset.path,
            action: "restored",
          },
          {
            bindingId: "b-conflict",
            target: "claude",
            path: claudePreset.path,
            action: "conflict",
            conflictKind: "external-added",
          },
          {
            bindingId: "b-fail",
            target: "claude",
            path: "/tmp/broken.json",
            action: "failed",
            reason: "invalid utf-8",
          },
        ],
      })
      // 6. Mixed no-success pause: 0 withdrawn, 1 conflict, 1 failed -> paused stays false
      .mockResolvedValueOnce({
        server: { ...sampleServer, paused: false },
        paused: false,
        retainedBindingCount: 2,
        affectedTargets: [
          {
            bindingId: "b-conflict",
            target: "claude",
            path: claudePreset.path,
            action: "conflict",
            conflictKind: "external-modified",
          },
          {
            bindingId: "b-fail",
            target: "codex",
            path: codexPreset.path,
            action: "failed",
            reason: "invalid utf-8",
          },
        ],
      })
      // 7. Mixed no-success resume: 0 restored, 1 conflict, 1 failed -> paused stays true
      .mockResolvedValueOnce({
        server: { ...sampleServer, paused: true },
        paused: true,
        retainedBindingCount: 2,
        affectedTargets: [
          {
            bindingId: "b-conflict",
            target: "claude",
            path: claudePreset.path,
            action: "conflict",
            conflictKind: "external-added",
          },
          {
            bindingId: "b-fail",
            target: "codex",
            path: codexPreset.path,
            action: "failed",
            reason: "invalid utf-8",
          },
        ],
      });

    let toggleFn: ((serverId: string, paused: boolean) => Promise<void>) | null =
      null;

    function ActionHarness() {
      const { t } = useTranslation();
      const actions = useMcpTargetActions({
        bindings: {
          mcpStore: { setServerPaused } as never,
          showToast,
          t,
          disabledPlatformIds: [],
        } as never,
        openServerDetail: vi.fn(),
        reportError: vi.fn(),
        state: {} as never,
        targets: { visibleTargetPresets: [codexPreset, claudePreset] } as never,
      });
      toggleFn = actions.handleTogglePaused;
      return <ConfirmationHost />;
    }

    await renderWithI18n(<ActionHarness />, { language: "zh" });

    // 1. All 15 conflicts kept on pause -> scrollable dialog + accurate "still running" toast
    let pendingToggle: Promise<void> | undefined;
    await act(async () => {
      pendingToggle = toggleFn?.("mcp-1", true);
      await Promise.resolve();
    });

    const dialog = screen.getByRole("alertdialog");
    expect(dialog.className).toContain("max-h-[85vh]");
    expect(dialog.className).toContain("flex-col");
    const messageId = dialog.getAttribute("aria-describedby")!;
    const messageEl = document.getElementById(messageId)!;
    expect(messageEl.className).toContain("overflow-y-auto");
    expect(messageEl.className).toContain("min-h-0");

    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", { name: "保留外部配置（跳过冲突目标）" }),
      );
      await pendingToggle;
    });
    expect(showToast).toHaveBeenLastCalledWith(
      "已保留全部 15 个存在外部修改的目标，服务仍在运行",
      "warning",
    );

    // 2. All 15 failed on pause -> state stayed running, error toast must not claim paused
    await act(async () => {
      await toggleFn?.("mcp-1", true);
    });
    expect(showToast).toHaveBeenLastCalledWith(
      "暂停失败，服务仍在运行（15 个目标更新失败，请检查文件后重试）",
      "error",
    );

    // 3. All 15 failed on resume -> state stayed paused, error toast must not claim resumed
    await act(async () => {
      await toggleFn?.("mcp-1", false);
    });
    expect(showToast).toHaveBeenLastCalledWith(
      "恢复失败，服务仍处于暂停状态（15 个目标同步失败，请检查文件后重试）",
      "error",
    );

    // 4. Mixed pause (1 succeeded, 1 kept, 1 failed) -> reports all three counts
    await act(async () => {
      pendingToggle = toggleFn?.("mcp-1", true);
      await Promise.resolve();
    });
    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", { name: "保留外部配置（跳过冲突目标）" }),
      );
      await pendingToggle;
    });
    expect(showToast).toHaveBeenLastCalledWith(
      "已部分暂停：成功 1 个，保留外部配置 1 个，失败 1 个",
      "warning",
    );

    // 5. Mixed resume (1 succeeded, 1 kept, 1 failed) -> reports all three counts
    await act(async () => {
      pendingToggle = toggleFn?.("mcp-1", false);
      await Promise.resolve();
    });
    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", { name: "保留外部配置（跳过冲突目标）" }),
      );
      await pendingToggle;
    });
    expect(showToast).toHaveBeenLastCalledWith(
      "已部分恢复：成功 1 个，保留外部配置 1 个，失败 1 个",
      "warning",
    );

    // 6. Mixed no-success pause (0 succeeded, 1 kept, 1 failed) -> reports still running + kept + failed
    await act(async () => {
      pendingToggle = toggleFn?.("mcp-1", true);
      await Promise.resolve();
    });
    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", { name: "保留外部配置（跳过冲突目标）" }),
      );
      await pendingToggle;
    });
    expect(showToast).toHaveBeenLastCalledWith(
      "暂停未生效，服务仍在运行：保留外部配置 1 个，失败 1 个（请检查失败文件后重试）",
      "warning",
    );

    // 7. Mixed no-success resume (0 succeeded, 1 kept, 1 failed) -> reports still paused + kept + failed
    await act(async () => {
      pendingToggle = toggleFn?.("mcp-1", false);
      await Promise.resolve();
    });
    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", { name: "保留外部配置（跳过冲突目标）" }),
      );
      await pendingToggle;
    });
    expect(showToast).toHaveBeenLastCalledWith(
      "恢复未生效，服务仍处于暂停状态：保留外部配置 1 个，失败 1 个（请检查失败文件后重试）",
      "warning",
    );
  });

  it("merges round-1 withdrawn targets by bindingId without inflating originally-skipped or double-counting restored targets on overwrite", async () => {
    const mk = (
      bindingId: string,
      action: "withdrawn" | "restored" | "skipped" | "conflict" | "failed",
      conflictKind?: "external-modified" | "external-added",
    ) => ({
      bindingId,
      target: (action === "withdrawn" || action === "restored" || action === "skipped"
        ? "codex"
        : "claude") as "codex" | "claude",
      path: `/tmp/${bindingId}.json`,
      action,
      ...(conflictKind ? { conflictKind } : {}),
      ...(action === "failed" ? { reason: "invalid utf-8" } : {}),
    });
    const res = (
      paused: boolean,
      affectedTargets: ReturnType<typeof mk>[],
    ) => ({
      server: { ...sampleServer, paused },
      paused,
      retainedBindingCount: affectedTargets.length,
      affectedTargets,
    });

    const showToast = vi.fn();
    const setServerPaused = vi
      .fn()
      // Case A: Pause 1/1/1 -> Overwrite -> 2 withdrawn, 1 failed
      .mockResolvedValueOnce(
        res(true, [
          mk("p1-ok", "withdrawn"),
          mk("p1-c", "conflict", "external-modified"),
          mk("p1-f", "failed"),
        ]),
      )
      .mockResolvedValueOnce(
        res(true, [
          mk("p1-ok", "skipped"),
          mk("p1-c", "withdrawn"),
          mk("p1-f", "failed"),
        ]),
      )
      // Case B: Pause 2/3/1 (+1 originally skipped) -> Overwrite -> 5 withdrawn, 1 failed
      .mockResolvedValueOnce(
        res(true, [
          mk("p2-absent", "skipped"),
          mk("p2-ok-1", "withdrawn"),
          mk("p2-ok-2", "withdrawn"),
          mk("p2-c-1", "conflict", "external-modified"),
          mk("p2-c-2", "conflict", "external-modified"),
          mk("p2-c-3", "conflict", "external-modified"),
          mk("p2-f", "failed"),
        ]),
      )
      .mockResolvedValueOnce(
        res(true, [
          mk("p2-absent", "skipped"),
          mk("p2-ok-1", "skipped"),
          mk("p2-ok-2", "skipped"),
          mk("p2-c-1", "withdrawn"),
          mk("p2-c-2", "withdrawn"),
          mk("p2-c-3", "withdrawn"),
          mk("p2-f", "failed"),
        ]),
      )
      // Case C: Resume 1/1/1 -> Overwrite -> 2 restored, 1 failed (no double-count)
      .mockResolvedValueOnce(
        res(false, [
          mk("r1-ok", "restored"),
          mk("r1-c", "conflict", "external-added"),
          mk("r1-f", "failed"),
        ]),
      )
      .mockResolvedValueOnce(
        res(false, [
          mk("r1-ok", "restored"),
          mk("r1-c", "restored"),
          mk("r1-f", "failed"),
        ]),
      )
      // Case D: Resume 2/3/1 -> Overwrite -> 5 restored, 1 failed (no double-count)
      .mockResolvedValueOnce(
        res(false, [
          mk("r2-ok-1", "restored"),
          mk("r2-ok-2", "restored"),
          mk("r2-c-1", "conflict", "external-added"),
          mk("r2-c-2", "conflict", "external-added"),
          mk("r2-c-3", "conflict", "external-added"),
          mk("r2-f", "failed"),
        ]),
      )
      .mockResolvedValueOnce(
        res(false, [
          mk("r2-ok-1", "restored"),
          mk("r2-ok-2", "restored"),
          mk("r2-c-1", "restored"),
          mk("r2-c-2", "restored"),
          mk("r2-c-3", "restored"),
          mk("r2-f", "failed"),
        ]),
      );

    let toggleFn: ((serverId: string, paused: boolean) => Promise<void>) | null =
      null;

    function ActionHarness() {
      const { t } = useTranslation();
      const actions = useMcpTargetActions({
        bindings: {
          mcpStore: { setServerPaused } as never,
          showToast,
          t,
          disabledPlatformIds: [],
        } as never,
        openServerDetail: vi.fn(),
        reportError: vi.fn(),
        state: {} as never,
        targets: { visibleTargetPresets: [codexPreset, claudePreset] } as never,
      });
      toggleFn = actions.handleTogglePaused;
      return <ConfirmationHost />;
    }

    await renderWithI18n(<ActionHarness />, { language: "zh" });

    const runOverwrite = async (paused: boolean) => {
      let pending: Promise<void> | undefined;
      await act(async () => {
        pending = toggleFn?.("mcp-1", paused);
        await Promise.resolve();
      });
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "覆盖冲突目标" }));
        await pending;
      });
    };

    await runOverwrite(true);
    expect(setServerPaused).toHaveBeenNthCalledWith(2, "mcp-1", true, {
      forceBindingIds: ["p1-c"],
    });
    expect(showToast).toHaveBeenLastCalledWith(
      "已暂停，但有 1 个目标更新失败（已成功 2 个，3 个绑定与环境变量均已保留）",
      "warning",
    );

    await runOverwrite(true);
    expect(setServerPaused).toHaveBeenNthCalledWith(4, "mcp-1", true, {
      forceBindingIds: ["p2-c-1", "p2-c-2", "p2-c-3"],
    });
    expect(showToast).toHaveBeenLastCalledWith(
      "已暂停，但有 1 个目标更新失败（已成功 5 个，7 个绑定与环境变量均已保留）",
      "warning",
    );

    await runOverwrite(false);
    expect(setServerPaused).toHaveBeenNthCalledWith(6, "mcp-1", false, {
      forceBindingIds: ["r1-c"],
    });
    expect(showToast).toHaveBeenLastCalledWith(
      "已恢复，但有 1 个目标同步失败（已成功 2 个）",
      "warning",
    );

    await runOverwrite(false);
    expect(setServerPaused).toHaveBeenNthCalledWith(8, "mcp-1", false, {
      forceBindingIds: ["r2-c-1", "r2-c-2", "r2-c-3"],
    });
    expect(showToast).toHaveBeenLastCalledWith(
      "已恢复，但有 1 个目标同步失败（已成功 5 个）",
      "warning",
    );
  });

  it("discards stale address resolve responses when input changes rapidly", async () => {
    vi.useFakeTimers();
    const firstResolve = createDeferred<McpAddressResolveResult>();
    const secondResolve = createDeferred<McpAddressResolveResult>();
    const resolveAddress = vi
      .fn()
      .mockReturnValueOnce(firstResolve.promise)
      .mockReturnValueOnce(secondResolve.promise);

    installWindowMocks({
      api: {
        mcp: {
          resolveAddress,
        },
      },
    });

    await renderWithI18n(
      <McpMarketView
        templates={[]}
        sources={[]}
        selectedSourceId="prompthub-official"
        installedServers={[]}
        onInstall={vi.fn()}
        onCheckUpdate={vi.fn()}
        onUpdate={vi.fn()}
      />,
      { language: "zh" },
    );

    const searchInput = screen.getByPlaceholderText(
      "搜索 MCP 或粘贴 GitHub / PyPI / npm 地址",
    );
    fireEvent.change(searchInput, {
      target: { value: "https://pypi.org/project/first-mcp" },
    });
    await act(async () => {
      vi.advanceTimersByTime(310);
    });

    fireEvent.change(searchInput, {
      target: { value: "https://www.npmjs.com/package/second-mcp" },
    });
    await act(async () => {
      vi.advanceTimersByTime(310);
    });

    await act(async () => {
      secondResolve.resolve({
        ...sampleResolvedGithub,
        sourceKind: "npm",
        normalizedPackage: "second-mcp",
        draft: {
          ...sampleResolvedGithub.draft,
          name: "second-mcp",
          displayName: "Second MCP",
        },
        envVariables: [],
      });
      await Promise.resolve();
    });

    await act(async () => {
      firstResolve.resolve({
        ...sampleResolvedGithub,
        sourceKind: "pypi",
        normalizedPackage: "first-mcp",
        draft: {
          ...sampleResolvedGithub.draft,
          name: "first-mcp",
          displayName: "First MCP",
        },
        envVariables: [],
      });
      await Promise.resolve();
    });

    expect(screen.getByText("Second MCP")).toBeInTheDocument();
    expect(screen.queryByText("First MCP")).not.toBeInTheDocument();
  });

  it("shows manual create fallback when address resolve fails", async () => {
    vi.useFakeTimers();
    const onOpenManualCreate = vi.fn();
    installWindowMocks({
      api: {
        mcp: {
          resolveAddress: vi
            .fn()
            .mockRejectedValue(new Error("Repository not found")),
        },
      },
    });

    await renderWithI18n(
      <McpMarketView
        templates={[]}
        sources={[]}
        selectedSourceId="prompthub-official"
        installedServers={[]}
        onInstall={vi.fn()}
        onCheckUpdate={vi.fn()}
        onUpdate={vi.fn()}
        onOpenManualCreate={onOpenManualCreate}
      />,
      { language: "zh" },
    );

    const searchInput = screen.getByPlaceholderText(
      "搜索 MCP 或粘贴 GitHub / PyPI / npm 地址",
    );
    fireEvent.change(searchInput, {
      target: { value: "https://github.com/acme/missing-repo" },
    });
    await act(async () => {
      vi.advanceTimersByTime(310);
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(screen.getByRole("alert")).toHaveTextContent("Repository not found");
    fireEvent.click(screen.getByRole("button", { name: "改为手动新建 MCP" }));
    expect(onOpenManualCreate).toHaveBeenCalledTimes(1);
  });

  it("renders all 4 handshake states plus OAuth guidance and isolates concurrent probes by serverId", async () => {
    const onProbe = vi.fn();
    const healthyResult: McpHandshakeProbeResult = {
      serverId: "srv-ok",
      serverName: "ok-mcp",
      status: "healthy",
      tools: [
        { name: "read_file", description: "Read local file" },
        { name: "list_dir" },
      ],
      toolCount: 2,
      durationMs: 142,
      checkedAt: "2026-01-01T00:00:00.000Z",
      requiresOAuth: false,
    };
    const oauthResult: McpHandshakeProbeResult = {
      serverId: "srv-oauth",
      serverName: "oauth-mcp",
      status: "failed",
      tools: [],
      toolCount: 0,
      durationMs: 88,
      checkedAt: "2026-01-01T00:00:00.000Z",
      requiresOAuth: true,
      errorReason: "401 Unauthorized",
    };

    const { rerender } = await renderWithI18n(
      <McpHandshakeBadge
        serverId="srv-ok"
        status="unchecked"
        compact={false}
        onProbe={onProbe}
      />,
      { language: "zh" },
    );
    expect(screen.getByText("未检测")).toBeInTheDocument();

    rerender(
      <McpHandshakeBadge
        serverId="srv-ok"
        status="probing"
        compact={false}
        onProbe={onProbe}
      />,
    );
    expect(screen.getByText("检测中…")).toBeInTheDocument();

    rerender(
      <McpHandshakeBadge
        serverId="srv-ok"
        status="healthy"
        result={healthyResult}
        compact={false}
        onProbe={onProbe}
      />,
    );
    expect(screen.getByText("可用 · 2 个工具")).toBeInTheDocument();
    expect(screen.getByText("142 ms")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "工具列表" }));
    expect(screen.getByText("read_file")).toBeInTheDocument();

    rerender(
      <McpHandshakeBadge
        serverId="srv-oauth"
        status="failed"
        result={oauthResult}
        compact={false}
        onProbe={onProbe}
      />,
    );
    expect(screen.getByText("需原生登录")).toBeInTheDocument();
    expect(
      screen.getByText("此服务需要你在对应的 Agent 客户端中完成登录授权后才能使用。"),
    ).toBeInTheDocument();

    // 验证 store 按 serverId 隔离并发探活状态
    const probeA = createDeferred<McpHandshakeProbeResult>();
    const probeB = createDeferred<McpHandshakeProbeResult>();
    installWindowMocks({
      api: {
        mcp: {
          probeHandshake: vi.fn((serverId: string) => {
            if (serverId === "srv-a") {
              return probeA.promise;
            }
            return probeB.promise;
          }),
        },
      },
    });

    const pA = useMcpStore.getState().probeHandshake("srv-a");
    const pB = useMcpStore.getState().probeHandshake("srv-b");

    expect(useMcpStore.getState().probingServerIds["srv-a"]).toBe(true);
    expect(useMcpStore.getState().probingServerIds["srv-b"]).toBe(true);

    probeA.resolve({ ...healthyResult, serverId: "srv-a" });
    await pA;

    expect(useMcpStore.getState().probingServerIds["srv-a"]).toBe(false);
    expect(useMcpStore.getState().probingServerIds["srv-b"]).toBe(true);

    probeB.resolve({ ...oauthResult, serverId: "srv-b" });
    await pB;

    expect(useMcpStore.getState().handshakeResults["srv-a"]?.status).toBe(
      "healthy",
    );
    expect(useMcpStore.getState().handshakeResults["srv-b"]?.requiresOAuth).toBe(
      true,
    );
  });

  it("renders paused MCP card with retained Agent icons, hint, and double-click lock", async () => {
    const onTogglePaused = vi.fn();
    const pausedServer: McpServerConfig = {
      ...sampleServer,
      paused: true,
    };
    const retainedBindings: McpTargetBinding[] = [
      {
        id: "b1",
        serverIds: ["mcp-1"],
        target: "codex",
        scope: "global",
        path: codexPreset.path,
        enabled: true,
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: "b2",
        serverIds: ["mcp-1"],
        target: "claude",
        scope: "global",
        path: claudePreset.path,
        enabled: true,
        createdAt: 1,
        updatedAt: 1,
      },
    ];

    const { rerender } = await renderWithI18n(
      <McpServerList
        servers={[pausedServer]}
        bindings={retainedBindings}
        selectedServerId={null}
        targetPresets={[codexPreset, claudePreset]}
        targetStatus={[
          {
            presetId: codexPreset.id,
            path: codexPreset.path,
            exists: true,
            serverNames: [],
          },
          {
            presetId: claudePreset.id,
            path: claudePreset.path,
            exists: true,
            serverNames: [],
          },
        ]}
        onSelect={vi.fn()}
        onTogglePaused={onTogglePaused}
      />,
      { language: "zh" },
    );

    const card = screen.getByTestId("mcp-server-card-mcp-1");
    expect(card).toHaveAttribute("data-paused", "true");
    expect(screen.getByTestId("mcp-paused-hint-mcp-1")).toHaveTextContent(
      "已保留 2 个 Agent 绑定与环境变量，恢复后原样生效",
    );

    const targetsWrap = within(card).getByTestId("mcp-distributed-targets");
    expect(targetsWrap.querySelectorAll("svg, img, span").length).toBeGreaterThan(
      0,
    );

    const toggle = screen.getByTestId("mcp-pause-toggle-mcp-1");
    expect(toggle).toHaveAttribute("aria-checked", "false");
    fireEvent.click(toggle);
    expect(onTogglePaused).toHaveBeenCalledWith("mcp-1", false);

    rerender(
      <McpServerList
        servers={[pausedServer]}
        bindings={retainedBindings}
        selectedServerId={null}
        pausingServerIds={{ "mcp-1": true }}
        targetPresets={[codexPreset, claudePreset]}
        targetStatus={[]}
        onSelect={vi.fn()}
        onTogglePaused={onTogglePaused}
      />,
    );

    expect(screen.getByTestId("mcp-pause-toggle-mcp-1")).toBeDisabled();
    await waitFor(() => {
      expect(onTogglePaused).toHaveBeenCalledTimes(1);
    });
  });
});
