import { useCallback, useEffect, useRef, useState } from "react";
import { openNotificationTarget } from "./application-notification-feedback";
import type {
  AgentAssetCommand,
  AppCommand,
  CommunityShareDeepLinkEvent,
} from "@prompthub/shared/types";

import {
  collectHiddenInAllFolderIds,
  isPromptLockedByPrivatePolicy,
} from "@prompthub/shared/utils/folder-visibility";
import { AgentDeepLinkImportDialog } from "../agent/AgentDeepLinkImportDialog";
import { LazyCommunityShareImportDialog } from "../community-share/LazyCommunityShareModals";
import { useAgentStore } from "../../stores/agent.store";
import { useFolderStore } from "../../stores/folder.store";
import { usePromptStore } from "../../stores/prompt.store";
import { useUIStore, type AppModule } from "../../stores/ui.store";
import {
  APP_ASSET_WORKFLOW_READY_EVENT,
  type AssetWorkflowReadyEventDetail,
  dispatchAgentAssetCommand,
  dispatchQuickAddPrompt,
} from "./app-command-events";

type PageType = "home" | "settings";
type WorkflowCommand =
  | AgentAssetCommand
  | Extract<
      AppCommand,
      {
        type: "prompt:quick-add";
      }
    >;

interface DesktopAppCommandBridgeProps {
  currentPage: PageType;
  onNavigate: (page: PageType) => void;
  onOpenUpdater: () => void;
}

function getTargetModule(command: WorkflowCommand): AppModule {
  if (command.type === "prompt:quick-add") {
    return "prompt";
  }
  return command.asset === "rule" ? "rules" : command.asset;
}

/**
 * 在主窗口提示词工作区中安全定位目标 Prompt。
 *
 * 严格遵守私密目录锁定边界：若目标条目位于未解锁私密目录或其后代目录下，
 * 严禁选中或切换进入该目录，防止从 Quick Picker 绕过主密码锁。
 *
 * @param promptId - 目标 Prompt 唯一标识
 * @throws {never} 本函数仅更新渲染层视图选中状态，不抛出异常
 */
function openPromptInWorkspace(promptId?: string): void {
  if (!promptId) {
    return;
  }

  const promptStore = usePromptStore.getState();
  const folderStore = useFolderStore.getState();
  const target = promptStore.prompts.find((item) => item.id === promptId);
  if (!target) {
    return;
  }

  if (
    isPromptLockedByPrivatePolicy(
      target,
      folderStore.folders,
      folderStore.unlockedFolderIds,
    )
  ) {
    return;
  }

  const hiddenFolderIds = collectHiddenInAllFolderIds(folderStore.folders);
  if (target.folderId && hiddenFolderIds.has(target.folderId)) {
    if (folderStore.selectedFolderId !== target.folderId) {
      folderStore.selectFolder(target.folderId);
    }
  } else if (
    folderStore.selectedFolderId !== null &&
    folderStore.selectedFolderId !== target.folderId
  ) {
    folderStore.selectFolder(null);
  }

  promptStore.selectPrompt(target.id);
}

export function DesktopAppCommandBridge({
  currentPage,
  onNavigate,
  onOpenUpdater,
}: DesktopAppCommandBridgeProps) {
  const appModule = useUIStore((state) => state.appModule);
  const setAppModule = useUIStore((state) => state.setAppModule);
  const [pendingWorkflow, setPendingWorkflow] =
    useState<WorkflowCommand | null>(null);
  const [pendingAgentDeepLink, setPendingAgentDeepLink] = useState<Extract<
    AppCommand,
    { type: "agent:import-provider" | "agent:import-error" }
  > | null>(null);
  const [pendingShareDeepLink, setPendingShareDeepLink] = useState<{
    sessionId: number;
    event: CommunityShareDeepLinkEvent;
  } | null>(null);
  const shareDeepLinkSessionRef = useRef(0);
  const [readyWorkflows, setReadyWorkflows] = useState<Set<"mcp" | "plugin">>(
    () => new Set(),
  );

  const handleCommand = useCallback(
    (command: AppCommand) => {
      switch (command.type) {
        case "notification:open":
          openNotificationTarget(command, onNavigate, onOpenUpdater);
          return;
        case "settings:open":
          onNavigate("settings");
          return;
        case "updater:open":
          onOpenUpdater();
          return;
        case "agent:manage":
          onNavigate("home");
          setAppModule("agents");
          return;
        case "prompt:open": {
          const targetPromptId = command.promptId?.trim();
          if (!targetPromptId) {
            return;
          }
          onNavigate("home");
          setAppModule("prompt");
          openPromptInWorkspace(targetPromptId);
          return;
        }
        case "agent:import-provider":
          onNavigate("home");
          setAppModule("agents");
          useAgentStore
            .getState()
            .selectAgent(command.preview.profile.platformId);
          setPendingAgentDeepLink(command);
          return;
        case "agent:import-error":
          onNavigate("home");
          setAppModule("agents");
          setPendingAgentDeepLink(command);
          return;
        case "asset:create":
        case "asset:manage":
        case "prompt:quick-add":
          onNavigate("home");
          setAppModule(getTargetModule(command));
          setPendingWorkflow(command);
      }
    },
    [onNavigate, onOpenUpdater, setAppModule],
  );

  useEffect(() => {
    const unsubscribe = window.electron?.onAppCommand?.(handleCommand);
    return () => {
      if (typeof unsubscribe === "function") {
        unsubscribe();
      }
    };
  }, [handleCommand]);

  useEffect(() => {
    const subscribe = window.api?.communityShare?.onShareDeepLink;
    if (typeof subscribe !== "function") {
      return;
    }
    const unsubscribe = subscribe((event) => {
      shareDeepLinkSessionRef.current += 1;
      setPendingShareDeepLink({
        sessionId: shareDeepLinkSessionRef.current,
        event,
      });
    });
    return () => {
      if (typeof unsubscribe === "function") {
        unsubscribe();
      }
    };
  }, []);

  useEffect(() => {
    const handleReady = (event: Event) => {
      const { asset, ready } = (
        event as CustomEvent<AssetWorkflowReadyEventDetail>
      ).detail;
      setReadyWorkflows((current) => {
        const next = new Set(current);
        if (ready) {
          next.add(asset);
        } else {
          next.delete(asset);
        }
        return next;
      });
    };
    document.addEventListener(APP_ASSET_WORKFLOW_READY_EVENT, handleReady);
    return () => {
      document.removeEventListener(APP_ASSET_WORKFLOW_READY_EVENT, handleReady);
    };
  }, []);

  useEffect(() => {
    const targetModule = pendingWorkflow
      ? getTargetModule(pendingWorkflow)
      : null;
    const requiresReadyWorkflow =
      targetModule === "mcp" || targetModule === "plugin";
    if (
      !pendingWorkflow ||
      currentPage !== "home" ||
      appModule !== targetModule ||
      (requiresReadyWorkflow && !readyWorkflows.has(targetModule))
    ) {
      return;
    }

    if (pendingWorkflow.type === "prompt:quick-add") {
      dispatchQuickAddPrompt(pendingWorkflow.mode);
    } else {
      dispatchAgentAssetCommand(pendingWorkflow);
    }
    setPendingWorkflow(null);
  }, [appModule, currentPage, pendingWorkflow, readyWorkflows]);

  return (
    <>
      <AgentDeepLinkImportDialog
        command={pendingAgentDeepLink}
        onClose={() => setPendingAgentDeepLink(null)}
      />
      <LazyCommunityShareImportDialog
        event={pendingShareDeepLink?.event ?? null}
        sessionId={pendingShareDeepLink?.sessionId}
        onClose={(closedSessionId) => {
          setPendingShareDeepLink((current) => {
            if (!current) {
              return null;
            }
            if (
              closedSessionId !== undefined &&
              current.sessionId !== closedSessionId
            ) {
              return current;
            }
            return null;
          });
        }}
      />
    </>
  );
}
