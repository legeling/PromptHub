import { isRuleFileId } from "@prompthub/shared";
import type {
  CommunityShareRemotePreview,
  ImportCommunityShareMode,
  ImportCommunityShareRequest,
  ImportCommunityShareResult,
} from "@prompthub/shared/types";

import { useMcpStore } from "../../stores/mcp.store";
import { usePromptStore } from "../../stores/prompt.store";
import { useRulesStore } from "../../stores/rules.store";
import { useUIStore } from "../../stores/ui.store";
import { AUTO_CREATE_RULE_TARGET } from "./CommunityShareImportRuleTarget";
import { splitShareMcpInputValues } from "./community-share-utils";

/** 构造导入请求时的校验与封装结果。 */
export type BuildImportRequestResult =
  | { ok: true; request: ImportCommunityShareRequest }
  | { ok: false; missingMcpKeys: Set<string> };

/**
 * 按资产类型与导入模式封装 `importShare` 请求，执行 MCP 必填项校验与 Rules 安全目标解析。
 *
 * @param {CommunityShareRemotePreview} preview 远端预览快照
 * @param {ImportCommunityShareMode} mode 导入模式
 * @param {Record<string, string>} mcpInputValues 用户填写的 MCP 本机配置值
 * @param {string} selectedRuleTargetId 用户选择的 Rules 目标 ID 或自动新建标记
 * @returns {BuildImportRequestResult} 合法请求或缺失的 MCP 键集合
 * @throws {never} 纯函数不抛出异常
 */
export function buildShareImportRequest(
  preview: CommunityShareRemotePreview,
  mode: ImportCommunityShareMode,
  mcpInputValues: Record<string, string>,
  selectedRuleTargetId: string,
  options?: { confirmRuleOverwrite?: boolean },
): BuildImportRequestResult {
  let mcpEnvValues: Record<string, string> | undefined = undefined;
  let mcpHeaderValues: Record<string, string> | undefined = undefined;
  if (preview.payload.kind === "mcp") {
    const parsed = splitShareMcpInputValues(
      preview.payload.inputSpecs,
      mcpInputValues,
    );
    if (parsed.missingKeys.size > 0) {
      return { ok: false, missingMcpKeys: parsed.missingKeys };
    }
    mcpEnvValues = parsed.envValues;
    mcpHeaderValues = parsed.headerValues;
  }

  let targetAssetId: string | undefined = undefined;
  let ruleTargetId: string | undefined = undefined;
  if (mode === "update") {
    targetAssetId = preview.existingImport?.assetId;
    if (preview.payload.kind === "rule") {
      ruleTargetId = preview.existingImport?.assetId;
    }
  } else if (
    preview.payload.kind === "rule" &&
    selectedRuleTargetId !== AUTO_CREATE_RULE_TARGET &&
    selectedRuleTargetId.length > 0
  ) {
    if (
      mode !== "save-as-new" ||
      selectedRuleTargetId !== preview.existingImport?.assetId
    ) {
      ruleTargetId = selectedRuleTargetId;
    }
  }

  return {
    ok: true,
    request: {
      kind: preview.kind,
      shareId: preview.shareId,
      mode,
      targetAssetId,
      ruleTargetId,
      ...(options?.confirmRuleOverwrite === true
        ? { confirmRuleOverwrite: true }
        : {}),
      mcpEnvValues,
      mcpHeaderValues,
    },
  };
}

/**
 * 社区分享导入成功后刷新对应资产列表 store，确保本地视图与数据库一致。
 *
 * @param {ImportCommunityShareResult} result 导入成功结果
 * @returns {Promise<void>} 刷新完成
 * @throws {never} 刷新失败被安全兜底以免阻断用户提示
 */
export async function refreshImportedAssetStore(
  result: ImportCommunityShareResult,
): Promise<void> {
  if (result.kind === "prompt") {
    await usePromptStore.getState().fetchPrompts().catch(() => undefined);
    return;
  }

  if (result.kind === "mcp") {
    await useMcpStore.getState().refreshLibrary().catch(() => undefined);
    return;
  }

  if (isRuleFileId(result.assetId)) {
    useRulesStore
      .getState()
      .clearUnsavedDraft(result.assetId, { reloadIfSelected: true });
  }
  await useRulesStore
    .getState()
    .loadFiles({ force: true, selectInitial: false })
    .catch(() => undefined);
}

/**
 * 在当前深链会话仍为活跃会话时，将工作区定位至刚导入的本地资产。
 *
 * @param {ImportCommunityShareResult} result 导入成功结果
 * @returns {void}
 * @throws {never} 本函数不主动抛出异常
 */
export function navigateToImportedAsset(
  result: ImportCommunityShareResult,
): void {
  if (result.kind === "prompt") {
    useUIStore.getState().setAppModule("prompt");
    usePromptStore.getState().selectPrompt(result.assetId);
    return;
  }

  if (result.kind === "mcp") {
    useUIStore.getState().setAppModule("mcp");
    useMcpStore.getState().selectServer(result.assetId);
    useMcpStore.getState().setSelectedTab("library");
    return;
  }

  useUIStore.getState().setAppModule("rules");
  useRulesStore.getState().setActiveView("editor");
  if (isRuleFileId(result.assetId)) {
    void useRulesStore
      .getState()
      .selectRule(result.assetId)
      .catch(() => undefined);
  }
}
