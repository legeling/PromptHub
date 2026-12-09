import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  CrossDeviceMigrationApi,
  CrossDeviceMigrationBlockerCode,
  CrossDeviceMigrationDiagnostic,
  CrossDeviceMigrationRepairResult,
} from "@prompthub/shared/types/cross-device-migration";
import {
  resolveStartupRecoveryMode,
  STARTUP_RECOVERY_MODE_CROSS_DEVICE,
  STARTUP_RECOVERY_MODE_PROMPT_WORKSPACE,
} from "../../../src/renderer/components/app/cross-device-migration-model";
import { StartupErrorPage } from "../../../src/renderer/components/app/StartupErrorPage";
import { renderWithI18n } from "../../helpers/i18n";

const SAMPLE_DANGLING_COUNT = 5;
const SAMPLE_CLEARED_TOTAL = 5;
const SAMPLE_CLEARED_MCP = 2;
const SAMPLE_CLEARED_AGENT = 1;
const SAMPLE_EXPECTED_CLEARED_SETTINGS = 2;
const SAMPLE_SCHEMA_VERSION = 14;
const SAMPLE_FUTURE_SCHEMA_VERSION = 99;

function buildRepairableDiagnostic(
  overrides: Partial<CrossDeviceMigrationDiagnostic> = {},
): CrossDeviceMigrationDiagnostic {
  return {
    detected: true,
    canRepair: true,
    summaryCode: "REPAIRABLE_CROSS_DEVICE_MIGRATION",
    issues: [
      "LAYOUT_ROOT_IDENTITY_MISMATCH",
      "VAULT_UNREADABLE",
      "MCP_SECRETS_UNREADABLE",
      "AGENT_SECRETS_UNREADABLE",
    ],
    blockers: [],
    affectedRelativePaths: [
      "data/.layout-state.json",
      "secrets/vault.enc",
      "agent-secrets.json",
    ],
    danglingReferenceCount: SAMPLE_DANGLING_COUNT,
    credentialCategoriesToReenter: [
      "ai_provider_keys",
      "mcp_secrets",
      "agent_provider_keys",
    ],
    databaseHealthy: true,
    databaseSchemaVersion: SAMPLE_SCHEMA_VERSION,
    vaultPresent: true,
    vaultReadable: false,
    ...overrides,
  };
}

function buildBlockedDiagnostic(
  blockers: CrossDeviceMigrationBlockerCode[],
  overrides: Partial<CrossDeviceMigrationDiagnostic> = {},
): CrossDeviceMigrationDiagnostic {
  return {
    detected: true,
    canRepair: false,
    summaryCode: "BLOCKED_STORAGE_ERROR",
    issues: ["VAULT_UNREADABLE"],
    blockers,
    affectedRelativePaths: ["secrets/vault.enc"],
    danglingReferenceCount: 0,
    credentialCategoriesToReenter: [],
    databaseHealthy: true,
    databaseSchemaVersion: SAMPLE_SCHEMA_VERSION,
    vaultPresent: true,
    vaultReadable: false,
    ...overrides,
  };
}

function buildHealthyDiagnostic(): CrossDeviceMigrationDiagnostic {
  return {
    detected: false,
    canRepair: false,
    summaryCode: "HEALTHY",
    issues: [],
    blockers: [],
    affectedRelativePaths: [],
    danglingReferenceCount: 0,
    credentialCategoriesToReenter: [],
    databaseHealthy: true,
    databaseSchemaVersion: SAMPLE_SCHEMA_VERSION,
    vaultPresent: false,
    vaultReadable: true,
  };
}

function buildSuccessfulRepairResult(): CrossDeviceMigrationRepairResult {
  return {
    success: true,
    repaired: true,
    needsRestart: true,
    clearedReferenceCount: SAMPLE_CLEARED_TOTAL,
    clearedMcpSecretCount: SAMPLE_CLEARED_MCP,
    clearedAgentSecretCount: SAMPLE_CLEARED_AGENT,
    vaultBackedUp: true,
    vaultBackupFileName: "vault.enc.unreadable-20261210T010000Z.bak",
    agentSecretsBackedUp: true,
    agentSecretsBackupFileName:
      "agent-secrets.json.unreadable-20261210T010000Z.bak",
    reboundLayoutState: true,
    reboundAuthorityState: true,
    resolvedIssues: [
      "LAYOUT_ROOT_IDENTITY_MISMATCH",
      "VAULT_UNREADABLE",
      "MCP_SECRETS_UNREADABLE",
      "AGENT_SECRETS_UNREADABLE",
    ],
    credentialCategoriesToReenter: [
      "ai_provider_keys",
      "mcp_secrets",
      "agent_provider_keys",
    ],
    diagnosticAfter: buildHealthyDiagnostic(),
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("StartupErrorPage cross-device migration recovery", () => {
  it("resolves startupRecovery query modes accurately", () => {
    expect(
      resolveStartupRecoveryMode("?startupRecovery=cross-device-migration"),
    ).toBe(STARTUP_RECOVERY_MODE_CROSS_DEVICE);
    expect(
      resolveStartupRecoveryMode("?startupRecovery=prompt-workspace"),
    ).toBe(STARTUP_RECOVERY_MODE_PROMPT_WORKSPACE);
    expect(resolveStartupRecoveryMode("?foo=bar")).toBeNull();
    expect(resolveStartupRecoveryMode("")).toBeNull();
  });

  it("guides the user from repairable cross-device diagnosis through one-click repair (with double-click guard) to restart", async () => {
    let resolveRepair!: (value: CrossDeviceMigrationRepairResult) => void;
    const repairPromise = new Promise<CrossDeviceMigrationRepairResult>(
      (resolve) => {
        resolveRepair = resolve;
      },
    );

    const api: CrossDeviceMigrationApi = {
      diagnose: vi.fn().mockResolvedValue({
        success: true,
        diagnostic: buildRepairableDiagnostic(),
      }),
      repair: vi.fn().mockReturnValue(repairPromise),
      restart: vi.fn().mockResolvedValue(undefined),
    };

    await renderWithI18n(
      <StartupErrorPage
        recoveryMode={STARTUP_RECOVERY_MODE_CROSS_DEVICE}
        crossDeviceMigrationApi={api}
      />,
      { language: "zh", settleAsyncEffects: true },
    );

    const repairCard = await screen.findByTestId("cross-device-repairable-card");
    expect(repairCard).toHaveTextContent("检测到数据目录来自另一台设备或已更换路径");
    expect(repairCard).toHaveTextContent("预计清理 5 项无法在本机解密的旧凭据引用");
    expect(repairCard).toHaveTextContent("AI 模型 API Key");
    expect(repairCard).toHaveTextContent("MCP 服务密钥");
    expect(repairCard).toHaveTextContent("Agent 服务商密钥");
    expect(repairCard).toHaveTextContent("不删除任何业务数据");
    expect(api.diagnose).toHaveBeenCalledTimes(1);

    const repairButton = screen.getByTestId("cross-device-repair-button");
    fireEvent.click(repairButton);
    fireEvent.click(repairButton);

    expect(api.repair).toHaveBeenCalledTimes(1);
    expect(repairButton).toBeDisabled();

    await act(async () => {
      resolveRepair(buildSuccessfulRepairResult());
    });

    const repairedCard = await screen.findByTestId("cross-device-repaired-card");
    expect(repairedCard).toHaveTextContent("修复完成，全部数据已保留");
    expect(repairedCard).toHaveTextContent("共清理 5 项旧设备凭据引用");
    expect(screen.getByTestId("cross-device-cleared-settings")).toHaveTextContent(
      String(SAMPLE_EXPECTED_CLEARED_SETTINGS),
    );
    expect(screen.getByTestId("cross-device-cleared-mcp")).toHaveTextContent(
      String(SAMPLE_CLEARED_MCP),
    );
    expect(screen.getByTestId("cross-device-cleared-agent")).toHaveTextContent(
      String(SAMPLE_CLEARED_AGENT),
    );
    expect(repairedCard).toHaveTextContent(
      "vault.enc.unreadable-20261210T010000Z.bak",
    );
    expect(repairedCard).toHaveTextContent(
      "agent-secrets.json.unreadable-20261210T010000Z.bak",
    );

    const restartButton = screen.getByTestId("cross-device-restart-button");
    fireEvent.click(restartButton);
    await waitFor(() => {
      expect(api.restart).toHaveBeenCalledTimes(1);
    });
  });

  it("hides the repair button for every blocker code, shows targeted guidance, and lets recheck unlock repair", async () => {
    const blockerCases: Array<{
      blocker: CrossDeviceMigrationBlockerCode;
      expectedSnippet: string;
    }> = [
      {
        blocker: "ENCRYPTION_UNAVAILABLE",
        expectedSnippet: "解锁系统钥匙串",
      },
      {
        blocker: "DATABASE_IN_USE",
        expectedSnippet: "关闭其他正在运行的 PromptHub 窗口或后台进程",
      },
      {
        blocker: "SECRET_FILE_UNREADABLE",
        expectedSnippet: "读写权限",
      },
      {
        blocker: "MCP_HISTORY_INCOMPLETE",
        expectedSnippet: "补齐漏拷贝的 MCP 历史文件",
      },
      {
        blocker: "UNSUPPORTED_VAULT_VERSION",
        expectedSnippet: "升级到最新版本",
      },
      {
        blocker: "DATABASE_NEWER_SCHEMA",
        expectedSnippet: "升级到最新版本",
      },
      {
        blocker: "DATABASE_CORRUPT",
        expectedSnippet: "通过历史备份恢复",
      },
    ];

    for (const blockerCase of blockerCases) {
      const api: CrossDeviceMigrationApi = {
        diagnose: vi
          .fn()
          .mockResolvedValueOnce({
            success: true,
            diagnostic: buildBlockedDiagnostic([blockerCase.blocker], {
              databaseSchemaVersion: SAMPLE_FUTURE_SCHEMA_VERSION,
            }),
          })
          .mockResolvedValueOnce({
            success: true,
            diagnostic: buildRepairableDiagnostic(),
          }),
        repair: vi.fn(),
        restart: vi.fn(),
      };

      const view = await renderWithI18n(
        <StartupErrorPage
          recoveryMode={STARTUP_RECOVERY_MODE_CROSS_DEVICE}
          crossDeviceMigrationApi={api}
        />,
        { language: "zh", settleAsyncEffects: true },
      );

      const blockerItem = await screen.findByTestId(
        `cross-device-blocker-${blockerCase.blocker}`,
      );
      expect(blockerItem).toHaveTextContent(blockerCase.expectedSnippet);
      expect(
        screen.queryByTestId("cross-device-repair-button"),
      ).not.toBeInTheDocument();

      fireEvent.click(screen.getByTestId("cross-device-recheck-button"));
      expect(
        await screen.findByTestId("cross-device-repairable-card"),
      ).toBeVisible();
      expect(api.diagnose).toHaveBeenCalledTimes(2);
      expect(api.repair).not.toHaveBeenCalled();

      view.unmount();
    }
  });

  it("shows a safe localized error alert without leaking internal details when repair fails", async () => {
    const api: CrossDeviceMigrationApi = {
      diagnose: vi.fn().mockResolvedValue({
        success: true,
        diagnostic: buildRepairableDiagnostic(),
      }),
      repair: vi.fn().mockResolvedValue({
        success: false,
        repaired: false,
        needsRestart: false,
        clearedReferenceCount: 0,
        clearedMcpSecretCount: 0,
        clearedAgentSecretCount: 0,
        vaultBackedUp: false,
        vaultBackupFileName: null,
        agentSecretsBackedUp: false,
        agentSecretsBackupFileName: null,
        reboundLayoutState: false,
        reboundAuthorityState: false,
        resolvedIssues: [],
        credentialCategoriesToReenter: [],
        errorCode: "REPAIR_FAILED",
        error: "Internal secret /private/raw/path failure",
      }),
      restart: vi.fn(),
    };

    await renderWithI18n(
      <StartupErrorPage
        recoveryMode={STARTUP_RECOVERY_MODE_CROSS_DEVICE}
        crossDeviceMigrationApi={api}
      />,
      { language: "zh", settleAsyncEffects: true },
    );

    const repairButton = await screen.findByTestId("cross-device-repair-button");
    fireEvent.click(repairButton);

    const errorBanner = await screen.findByTestId("cross-device-repair-error");
    expect(errorBanner).toHaveTextContent("自动修复未能完成");
    expect(errorBanner).not.toHaveTextContent("/private/raw/path");
    expect(screen.getByTestId("cross-device-recheck-button")).toBeEnabled();
  });

  it("renders cross-device recovery inside normal StartupErrorPage while preserving error log diagnostics, and stays silent when no API is available", async () => {
    const api: CrossDeviceMigrationApi = {
      diagnose: vi.fn().mockResolvedValue({
        success: true,
        diagnostic: buildRepairableDiagnostic(),
      }),
      repair: vi.fn(),
      restart: vi.fn(),
    };

    const view = await renderWithI18n(
      <StartupErrorPage
        error={new Error("Settings vault cannot be decrypted")}
        crossDeviceMigrationApi={api}
      />,
      { language: "zh", settleAsyncEffects: true },
    );

    expect(
      await screen.findByTestId("cross-device-repairable-card"),
    ).toBeVisible();
    expect(screen.getByTestId("startup-error-log")).toHaveTextContent(
      "Settings vault cannot be decrypted",
    );
    view.unmount();

    await renderWithI18n(
      <StartupErrorPage
        error={new Error("Web storage failure")}
        crossDeviceMigrationApi={null}
      />,
      { language: "zh" },
    );

    expect(
      screen.queryByTestId("cross-device-repairable-card"),
    ).not.toBeInTheDocument();
    expect(screen.getByTestId("startup-error-log")).toHaveTextContent(
      "Web storage failure",
    );
  });

  it("keeps the repaired summary card and restart button in normal mode when repair committed but in-process rebind failed", async () => {
    const api: CrossDeviceMigrationApi = {
      diagnose: vi.fn().mockResolvedValue({
        success: true,
        diagnostic: buildRepairableDiagnostic(),
      }),
      repair: vi.fn().mockResolvedValue({
        ...buildSuccessfulRepairResult(),
        success: false,
        repaired: true,
        needsRestart: true,
        errorCode: "REPAIR_FAILED",
        error: "Failed to rebind database after cross-device migration repair",
      }),
      restart: vi.fn().mockResolvedValue(undefined),
    };

    await renderWithI18n(
      <StartupErrorPage
        error={new Error("Settings vault cannot be decrypted")}
        crossDeviceMigrationApi={api}
      />,
      { language: "zh", settleAsyncEffects: true },
    );

    const repairButton = await screen.findByTestId("cross-device-repair-button");
    fireEvent.click(repairButton);

    const repairedCard = await screen.findByTestId("cross-device-repaired-card");
    expect(repairedCard).toBeVisible();
    expect(
      screen.getByTestId("cross-device-rebind-restart-note"),
    ).toHaveTextContent("完整重启 PromptHub");
    expect(screen.getByTestId("cross-device-cleared-settings")).toHaveTextContent(
      String(SAMPLE_EXPECTED_CLEARED_SETTINGS),
    );

    fireEvent.click(screen.getByTestId("cross-device-restart-button"));
    await waitFor(() => {
      expect(api.restart).toHaveBeenCalledTimes(1);
    });
  });

  it("shows an explicit restart failure alert on both the healthy card and the repaired card", async () => {
    const healthyApi: CrossDeviceMigrationApi = {
      diagnose: vi.fn().mockResolvedValue({
        success: true,
        diagnostic: buildHealthyDiagnostic(),
      }),
      repair: vi.fn(),
      restart: vi.fn().mockRejectedValue(new Error("relaunch failed")),
    };

    const healthyView = await renderWithI18n(
      <StartupErrorPage
        recoveryMode={STARTUP_RECOVERY_MODE_CROSS_DEVICE}
        crossDeviceMigrationApi={healthyApi}
      />,
      { language: "zh", settleAsyncEffects: true },
    );

    expect(await screen.findByTestId("cross-device-healthy-card")).toBeVisible();
    fireEvent.click(screen.getByTestId("cross-device-restart-button"));

    const healthyError = await screen.findByTestId("cross-device-restart-error");
    expect(healthyError).toHaveTextContent("自动重启未成功");
    expect(screen.getByTestId("cross-device-restart-button")).toBeEnabled();
    healthyView.unmount();

    const repairedApi: CrossDeviceMigrationApi = {
      diagnose: vi.fn().mockResolvedValue({
        success: true,
        diagnostic: buildRepairableDiagnostic(),
      }),
      repair: vi.fn().mockResolvedValue(buildSuccessfulRepairResult()),
      restart: vi.fn().mockRejectedValue(new Error("relaunch failed")),
    };

    await renderWithI18n(
      <StartupErrorPage
        recoveryMode={STARTUP_RECOVERY_MODE_CROSS_DEVICE}
        crossDeviceMigrationApi={repairedApi}
      />,
      { language: "zh", settleAsyncEffects: true },
    );

    fireEvent.click(await screen.findByTestId("cross-device-repair-button"));
    expect(await screen.findByTestId("cross-device-repaired-card")).toBeVisible();
    fireEvent.click(screen.getByTestId("cross-device-restart-button"));

    const repairedError = await screen.findByTestId("cross-device-restart-error");
    expect(repairedError).toHaveTextContent("自动重启未成功");
    expect(screen.getByTestId("cross-device-restart-button")).toBeEnabled();
  });
});
