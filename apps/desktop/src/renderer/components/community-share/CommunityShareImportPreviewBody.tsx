import { ShieldAlertIcon } from "lucide-react";
import { useTranslation } from "react-i18next";
import type {
  CommunityShareRemotePreview,
  RuleFileDescriptor,
} from "@prompthub/shared/types";

import { McpAddressEnvFields } from "../mcp/McpAddressEnvFields";
import { MarketTrustBadge } from "../ui/MarketTrustBadge";
import { MarketUnreviewedBanner } from "../ui/MarketUnreviewedBanner";
import { CommunityShareImportRuleTarget } from "./CommunityShareImportRuleTarget";
import {
  isSafeHttpUrl,
  mapShareInputSpecsToEnvVariables,
} from "./community-share-utils";
import styles from "./CommunityShareImportDialog.module.css";

export interface CommunityShareImportPreviewBodyProps {
  preview: CommunityShareRemotePreview;
  mcpInputValues: Record<string, string>;
  revealedKeys: Record<string, boolean>;
  missingMcpKeys: ReadonlySet<string>;
  ruleFiles: RuleFileDescriptor[];
  selectedRuleTargetId: string;
  isImporting: boolean;
  onMcpInputChange: (key: string, value: string) => void;
  onToggleReveal: (key: string) => void;
  onRuleTargetChange: (targetId: string) => void;
}

/**
 * 深链导入预览弹窗主体：展示信任徽章、未审警示、安全扫描结果、脱敏内容与 MCP 本机参数表单。
 *
 * @param {CommunityShareImportPreviewBodyProps} props 预览主体参数
 * @returns {JSX.Element} 预览主体视图
 * @throws {never} 本组件不主动抛出异常
 */
export function CommunityShareImportPreviewBody({
  preview,
  mcpInputValues,
  revealedKeys,
  missingMcpKeys,
  ruleFiles,
  selectedRuleTargetId,
  isImporting,
  onMcpInputChange,
  onToggleReveal,
  onRuleTargetChange,
}: CommunityShareImportPreviewBodyProps): JSX.Element {
  const { t } = useTranslation();

  let kindLabel = t("communityShare.kind.prompt", { defaultValue: "Prompt" });
  if (preview.kind === "rule") {
    kindLabel = t("communityShare.kind.rule", { defaultValue: "Rules" });
  } else if (preview.kind === "mcp") {
    kindLabel = t("communityShare.kind.mcp", { defaultValue: "MCP" });
  }

  let bodyText = "";
  if (preview.payload.kind === "mcp") {
    bodyText = JSON.stringify(preview.payload, null, 2);
  } else if (preview.payload.kind === "rule") {
    bodyText = preview.payload.content;
  } else if (
    preview.payload.systemPrompt &&
    preview.payload.systemPrompt.trim().length > 0
  ) {
    bodyText = `[System]\n${preview.payload.systemPrompt}\n\n[Prompt]\n${preview.payload.content}`;
  } else {
    bodyText = preview.payload.content;
  }

  let mcpVariables: ReturnType<typeof mapShareInputSpecsToEnvVariables> = [];
  if (preview.payload.kind === "mcp") {
    mcpVariables = mapShareInputSpecsToEnvVariables(preview.payload.inputSpecs);
  }

  let riskVariant: "executable" | "prompt" = "prompt";
  if (preview.kind === "mcp") {
    riskVariant = "executable";
  }

  return (
    <div className={styles.container} data-testid="community-share-import-body">
      <div className={styles.metaHeader}>
        <div className={styles.metaPills}>
          <span className={styles.pill}>{kindLabel}</span>
          <MarketTrustBadge trust={preview.trust} />
          <span className={styles.pill}>v{preview.version}</span>
          <span className={styles.pill}>{preview.license}</span>
          {preview.author && (
            <span className="text-xs text-muted-foreground">
              {preview.author}
            </span>
          )}
        </div>
        <span className="text-xs text-muted-foreground">
          {t("communityShare.import.stats", {
            uses: preview.uses,
            likes: preview.likes,
            defaultValue: "{{uses}} uses · {{likes}} likes",
          })}
        </span>
      </div>

      {preview.description && (
        <p className="text-sm leading-6 text-muted-foreground">
          {preview.description}
        </p>
      )}

      {preview.trust !== "curated" && (
        <MarketUnreviewedBanner
          variant={riskVariant}
          testId="community-share-import-risk-banner"
        />
      )}

      {preview.blocked && (
        <div
          role="alert"
          className={`${styles.notice} ${styles.noticeError}`}
          data-testid="community-share-import-blocked"
        >
          <ShieldAlertIcon aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0" />
          <div className="space-y-1">
            <div className="font-semibold">
              {t("communityShare.import.blockedTitle", {
                defaultValue:
                  "This shared item failed safety checks and cannot be imported.",
              })}
            </div>
            {preview.safetyIssues.map((issue, index) => (
              <div key={`${issue.code}-${index}`} className="text-xs">
                {issue.message}
              </div>
            ))}
          </div>
        </div>
      )}

      {preview.existingImport && (
        <div
          className={styles.notice}
          data-testid="community-share-import-existing"
        >
          {preview.existingImport.hasUpdate && (
            <span>
              {t("communityShare.import.updateAvailableNotice", {
                localVersion: preview.existingImport.importedVersion,
                remoteVersion: preview.version,
                defaultValue:
                  "You imported v{{localVersion}} earlier. The author published v{{remoteVersion}}. Choose whether to update your local copy or save as a new item.",
              })}
            </span>
          )}
          {!preview.existingImport.hasUpdate && (
            <span>
              {t("communityShare.import.alreadyImportedNotice", {
                version: preview.existingImport.importedVersion,
                defaultValue:
                  "You already imported v{{version}} of this item. You can save another copy if needed.",
              })}
            </span>
          )}
        </div>
      )}

      <pre className={styles.previewBox}>{bodyText}</pre>

      {preview.media.length > 0 && (
        <div className={styles.mediaGrid}>
          {preview.media
            .filter((item) => isSafeHttpUrl(item.url))
            .map((item) => (
              <img
                key={item.sha256}
                src={item.url}
                alt={item.caption || item.filename}
                className={styles.mediaImage}
              />
            ))}
        </div>
      )}

      {preview.payload.kind === "rule" && !preview.blocked && (
        <CommunityShareImportRuleTarget
          ruleFiles={ruleFiles}
          selectedTargetId={selectedRuleTargetId}
          existingRuleId={preview.existingImport?.assetId}
          showUpdateTarget={Boolean(preview.existingImport?.hasUpdate)}
          disabled={isImporting}
          onChange={onRuleTargetChange}
        />
      )}

      {preview.payload.kind === "mcp" && mcpVariables.length > 0 && (
        <div className="space-y-2" data-testid="community-share-import-mcp-inputs">
          <p className="text-xs text-muted-foreground">
            {t("communityShare.import.mcpSecretLocalHint", {
              defaultValue:
                "Values entered below stay on this device and are never uploaded.",
            })}
          </p>
          <McpAddressEnvFields
            variables={mcpVariables}
            values={mcpInputValues}
            revealedKeys={revealedKeys}
            missingRequiredNames={missingMcpKeys}
            disabled={isImporting}
            onChangeValue={onMcpInputChange}
            onToggleReveal={onToggleReveal}
          />
        </div>
      )}
    </div>
  );
}
