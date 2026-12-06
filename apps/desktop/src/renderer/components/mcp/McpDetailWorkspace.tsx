import type { McpTargetPreset } from "@prompthub/core";
import type {
  McpEnvImportResult,
  McpHandshakeProbeResult,
  McpHealthCheckResult,
  McpServerConfig,
  McpServerDraft,
  McpTargetStatusEntry,
  McpTargetSyncApplyResult,
  McpTargetSyncCheck,
} from "@prompthub/shared/types/mcp";
import { McpFullDetailPage } from "./McpFullDetailPage";
import { McpPlatformPanel } from "./McpPlatformPanel";
import { McpViewTransition } from "./mcp-manager-utils";

interface McpDetailWorkspaceProps {
  distributedTargetCount: number;
  retainedBindingCount?: number;
  healthCheck?: McpHealthCheckResult;
  handshakeResult?: McpHandshakeProbeResult;
  isProbingHandshake?: boolean;
  isPausingServer?: boolean;
  server: McpServerConfig;
  targetPresets: McpTargetPreset[];
  targetStatus: McpTargetStatusEntry[];
  targetSyncChecks: McpTargetSyncCheck[];
  onApply: (presets: McpTargetPreset[]) => Promise<void>;
  onBack: () => void;
  onCheckServer: (serverId: string) => Promise<McpHealthCheckResult>;
  onProbeHandshake?: (serverId: string) => void | Promise<void>;
  onTogglePaused?: (serverId: string, paused: boolean) => void | Promise<void>;
  onCheckTargetSync: (serverId: string) => Promise<McpTargetSyncCheck[]>;
  onDelete: (serverId: string) => Promise<void>;
  onImportEnv: (
    serverId: string,
    envFilePath: string,
    selectedKeys?: string[],
  ) => Promise<McpEnvImportResult>;
  onRemove: (preset: McpTargetPreset) => Promise<void>;
  onSave: (serverId: string | null, draft: McpServerDraft) => Promise<void>;
  onSyncTargets: (serverId: string) => Promise<McpTargetSyncApplyResult>;
}

export function McpDetailWorkspace({
  distributedTargetCount,
  retainedBindingCount,
  healthCheck,
  handshakeResult,
  isProbingHandshake,
  isPausingServer,
  server,
  targetPresets,
  targetStatus,
  targetSyncChecks,
  onApply,
  onBack,
  onCheckServer,
  onProbeHandshake,
  onTogglePaused,
  onCheckTargetSync,
  onDelete,
  onImportEnv,
  onRemove,
  onSave,
  onSyncTargets,
}: McpDetailWorkspaceProps) {
  return (
    <McpViewTransition viewKey={`detail-${server.id}`}>
      <McpFullDetailPage
        server={server}
        healthCheck={healthCheck}
        handshakeResult={handshakeResult}
        isProbingHandshake={isProbingHandshake}
        isPausingServer={isPausingServer}
        distributedTargetCount={distributedTargetCount}
        retainedBindingCount={retainedBindingCount}
        targetSyncChecks={targetSyncChecks}
        platformPanel={
          <McpPlatformPanel
            server={server}
            targetPresets={targetPresets}
            targetStatus={targetStatus}
            onApply={onApply}
            onRemove={onRemove}
          />
        }
        onBack={onBack}
        onSave={onSave}
        onCheckServer={onCheckServer}
        onProbeHandshake={onProbeHandshake}
        onTogglePaused={onTogglePaused}
        onCheckTargetSync={onCheckTargetSync}
        onSyncTargets={onSyncTargets}
        onImportEnv={onImportEnv}
        onDelete={onDelete}
      />
    </McpViewTransition>
  );
}
