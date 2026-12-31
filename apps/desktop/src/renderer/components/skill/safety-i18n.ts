import { SKIPPED_REFERENCE_CODE } from "@prompthub/shared/utils/skill-skipped-references";
import type { TFunction } from "i18next";
import type {
  SkillSafetyFinding,
  SkillSafetyLevel,
  SkillSafetyReport,
} from "@prompthub/shared/types";

function getSeverityCounts(report: SkillSafetyReport) {
  const high = report.findings.filter(
    (finding) => finding.severity === "high",
  ).length;
  const warn = report.findings.filter(
    (finding) => finding.severity === "warn",
  ).length;
  const info = report.findings.filter(
    (finding) => finding.severity === "info",
  ).length;
  return { high, warn, info };
}

export function getSkillSafetyLevelLabel(
  t: TFunction,
  level: SkillSafetyLevel,
): string {
  switch (level) {
    case "safe":
      return t("skill.safetyLevelSafe", "Safe");
    case "warn":
      return t("skill.safetyLevelWarn", "Caution");
    case "high-risk":
      return t("skill.safetyLevelHighRisk", "High Risk");
    case "blocked":
      return t("skill.safetyLevelBlocked", "Blocked");
    default:
      return level;
  }
}

export function getSkillSafetySummary(
  t: TFunction,
  report: SkillSafetyReport,
): string {
  const { high, warn } = getSeverityCounts(report);

  switch (report.level) {
    case "safe":
      return t("skill.safetySummarySafe", {
        count: report.checkedFileCount,
        defaultValue:
          "No obvious malicious patterns found. {{count}} file(s) checked.",
      });
    case "warn":
      return t("skill.safetySummaryWarn", {
        warn,
        count: report.checkedFileCount,
        defaultValue:
          "Found {{warn}} caution(s) across {{count}} file(s). Review the source before adding or running.",
      });
    case "high-risk":
      return t("skill.safetySummaryHighRisk", {
        high,
        warn,
        count: report.checkedFileCount,
        defaultValue:
          "Found {{high}} high-risk issue(s) and {{warn}} warning(s) across {{count}} file(s). Manual review recommended.",
      });
    case "blocked":
      return t("skill.safetySummaryBlocked", {
        high,
        warn,
        count: report.checkedFileCount,
        defaultValue:
          "Dangerous patterns detected across {{count}} file(s). Installation is blocked.",
      });
    default:
      return report.summary;
  }
}

export function getSkillSafetyFindingTitle(
  t: TFunction,
  finding: SkillSafetyFinding,
): string {
  const key = `skill.safetyFinding.${finding.code}`;
  const localized = t(key, { defaultValue: "" });
  return localized || finding.title;
}

/**
 * 按扫描方式与安全规则编码返回安全发现条目的第二行说明文本：
 * - AI 辅助扫描（`scanMethod === "ai"`）产出的非空 `finding.detail` 是针对当前包的具体诊断，
 *   必须原样保留；本地读取器追加的跳过提示始终使用本地文案；
 * - 静态扫描（`scanMethod === "preflight"` 或未传入）按 `finding.code` 返回 7 语本地化规则说明，
 *   未命中既有静态规则编码时安全回退至原始 `finding.detail`。
 *
 * @param t - i18next 翻译函数
 * @param finding - 安全发现条目（需包含 `code` 与 `detail`）
 * @param scanMethod - 报告的扫描方式（`"ai"` 或 `"preflight"`）
 * @returns 应展示给用户的规则说明或 AI 具体诊断文本
 * @throws {never} 本函数不主动抛出异常
 */
export function getSkillSafetyFindingDetail(
  t: TFunction,
  finding: Pick<SkillSafetyFinding, "code"> & { detail?: string | null },
  scanMethod?: SkillSafetyReport["scanMethod"],
): string {
  let rawDetail = "";
  if (typeof finding.detail === "string") {
    rawDetail = finding.detail;
  }

  if (
    scanMethod === "ai" &&
    finding.code !== SKIPPED_REFERENCE_CODE &&
    rawDetail.trim().length > 0
  ) {
    return rawDetail;
  }

  const key = `skill.safetyFindingDetail.${finding.code}`;
  const localized = t(key, { defaultValue: "" });
  if (localized.length > 0) {
    return localized;
  }
  return rawDetail;
}

export function getSkillSafetyMethodLabel(
  t: TFunction,
  report: SkillSafetyReport,
): string {
  return report.scanMethod === "preflight"
    ? t("skill.safetyScanMethodPreflight")
    : t("skill.safetyScanMethodAI", "AI-assisted");
}

export function getSkillSafetyMethodDescription(
  t: TFunction,
  report: SkillSafetyReport,
): string {
  if (report.scanMethod === "preflight") {
    return t("skill.safetyScanMethodPreflightDesc");
  }
  return t(
    "skill.safetyScanMethodAIDesc",
    "AI scan reviews the SKILL.md and relevant repo files with model context, so it is the primary signal for installation decisions.",
  );
}
