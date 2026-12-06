import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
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
    expect(onAddressInstalled).toHaveBeenCalledWith({ server: sampleServer });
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
