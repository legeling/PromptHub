import i18n from "../i18n";
import type { SkillPlatformErrorCode } from "@prompthub/shared/types/skill-platform-operation";

const messageKeys: Record<SkillPlatformErrorCode, string> = {
  "cherry-copy-only": "skill.platformErrorCherryCopyOnly",
  "cherry-database-unavailable": "skill.platformErrorCherryUnavailable",
  "cherry-schema-unsupported": "skill.platformErrorCherryUnsupported",
  "permission-denied": "skill.platformErrorPermission",
  "target-busy": "skill.platformErrorBusy",
  "platform-unsupported": "skill.platformErrorUnsupported",
  "target-conflict": "skill.platformErrorConflict",
  "target-protected": "skill.platformErrorProtected",
  "source-dangling": "skill.platformErrorSourceDangling",
  "path-unavailable": "skill.platformErrorPath",
  "storage-full": "skill.platformErrorStorage",
  "operation-failed": "skill.platformErrorGeneric",
};

const CONFLICT_CODE = /(?:^|:\s)SKILL_PLATFORM:([a-z-]+)(?=$|[\s:])/u;
const CONFLICT_FALLBACK = "skill.sameNameConflict.resolveFailed";

/**
 * 只信任平台错误码白名单。即使 IPC 附带本机路径、凭据或堆栈，也不把原文拼入回执或标题。
 * @throws {never} 未识别的错误只显示当前语言的通用提示。
 */
export function formatSkillConflictError(
  error: unknown,
  translate: (key: string) => string = i18n.t.bind(i18n),
): string {
  let message = "";
  if (error instanceof Error) {
    message = error.message;
  } else if (typeof error === "string") {
    message = error;
  }

  const code = CONFLICT_CODE.exec(message)?.[1];
  const entry = Object.entries(messageKeys).find(([key]) => key === code);
  return translate(entry?.[1] ?? CONFLICT_FALLBACK);
}

export function getSkillPlatformErrorFeedback(error: unknown): {
  reason: string;
  severity: "warning" | "error";
} {
  const message = error instanceof Error ? error.message : "";
  const entry = Object.entries(messageKeys).find(
    ([code]) => message === `SKILL_PLATFORM:${code}`,
  );
  return {
    reason: i18n.t(entry?.[1] ?? messageKeys["operation-failed"]),
    severity: entry && entry[0] !== "operation-failed" ? "warning" : "error",
  };
}

export function formatSkillPlatformError(error: unknown): string {
  return getSkillPlatformErrorFeedback(error).reason;
}

export function getSkillPlatformFailureSeverity(
  failures: ReadonlyArray<{ severity?: "warning" | "error" }>,
): "warning" | "error" {
  return failures.every((failure) => failure.severity === "warning")
    ? "warning"
    : "error";
}

export function formatSkillPlatformFallbackReason(): string {
  return i18n.t("skill.platformSymlinkUnavailable");
}
