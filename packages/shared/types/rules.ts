import {
  KNOWN_RULE_FILE_TEMPLATES,
  PROJECT_RULE_FILE_TEMPLATES,
  RULE_FILE_GROUPS,
} from "../constants/rules";
import type { AIProtocol } from "./ai";

export type KnownRuleFileId = keyof typeof KNOWN_RULE_FILE_TEMPLATES;
export type CustomRuleFileId = `custom:${string}`;
export type RulePlatformId =
  | (typeof KNOWN_RULE_FILE_TEMPLATES)[keyof typeof KNOWN_RULE_FILE_TEMPLATES]["platformId"]
  | (typeof PROJECT_RULE_FILE_TEMPLATES)[keyof typeof PROJECT_RULE_FILE_TEMPLATES]["platformId"]
  | `custom:${string}`
  | "workspace";
export type RuleProjectKind = keyof typeof PROJECT_RULE_FILE_TEMPLATES;

export type RuleFileId =
  | KnownRuleFileId
  | CustomRuleFileId
  | `project:${string}`;

export type RuleFileGroup = (typeof RULE_FILE_GROUPS)[number];

export type RuleSyncStatus =
  | "synced"
  | "target-missing"
  | "out-of-sync"
  | "sync-error";

export interface RuleVersionSnapshot {
  id: string;
  savedAt: string;
  content: string;
  source: "manual-save" | "ai-rewrite" | "create";
}

export interface RuleFileDescriptor {
  id: RuleFileId;
  platformId: RulePlatformId;
  platformName: string;
  platformIcon: string;
  platformDescription: string;
  name: string;
  description: string;
  path: string;
  exists: boolean;
  group: RuleFileGroup;
  managedPath?: string;
  targetPath?: string;
  projectRootPath?: string | null;
  syncStatus?: RuleSyncStatus;
  /** 同目录下真实存在且优先级更高的只读覆写规则文件绝对路径（如 Codex / Pi 的 `AGENTS.override.md`）。 */
  overrideRulePath?: string;
  /** 同目录下触发覆写提示的覆写规则文件名（如 `"AGENTS.override.md"`）。 */
  overriddenByFileName?: string;
}

export interface RuleFileContent extends RuleFileDescriptor {
  content: string;
  managedExists?: boolean;
  targetContent?: string;
  versions: RuleVersionSnapshot[];
}

export type RuleConflictResolutionStrategy = "use-managed" | "use-target";

export interface CreateRuleProjectInput {
  id?: string;
  kind?: RuleProjectKind;
  name: string;
  rootPath: string;
}

export type ScannedProjectRuleFormat =
  | "md"
  | "mdc"
  | "instructions-md"
  | "cursorrules"
  | "windsurfrules";

export type ScannedProjectRuleStatus =
  | "new"
  | "already-managed"
  | "global-conflict";

export interface ScannedProjectRuleCandidate {
  relativePath: string;
  targetPath: string;
  platformId: RulePlatformId;
  platformName: string;
  platformIcon: string;
  format: ScannedProjectRuleFormat;
  status: ScannedProjectRuleStatus;
  existingRuleId?: RuleFileId;
  conflictingGlobalRuleId?: RuleFileId;
}

export interface ScanProjectRulesResult {
  projectRootPath: string;
  candidates: ScannedProjectRuleCandidate[];
}

export interface ImportScannedProjectRulesInput {
  rootPath: string;
  projectName?: string;
  relativePaths: string[];
}

export interface ImportScannedProjectRulesSkippedItem {
  relativePath: string;
  reason: "already-managed" | "global-conflict";
  ruleId?: RuleFileId;
}

export interface ImportScannedProjectRulesResult {
  projectRootPath: string;
  imported: RuleFileDescriptor[];
  skipped: ImportScannedProjectRulesSkippedItem[];
}

export interface RuleMissingCleanupResult {
  removed: RuleFileId[];
  skipped: string[];
  failed: string[];
}

export interface RuleBackupRecord {
  id: RuleFileId;
  platformId: RulePlatformId;
  platformName: string;
  platformIcon: string;
  platformDescription: string;
  name: string;
  description: string;
  path: string;
  managedPath?: string;
  targetPath?: string;
  projectRootPath?: string | null;
  syncStatus?: RuleSyncStatus;
  content: string;
  versions: RuleVersionSnapshot[];
}

export interface RuleRecord {
  id: RuleFileId;
  scope: "global" | "project";
  platformId: RulePlatformId;
  platformName: string;
  platformIcon: string;
  platformDescription: string;
  canonicalFileName: string;
  description: string;
  managedPath: string;
  targetPath: string;
  projectRootPath?: string | null;
  syncStatus: RuleSyncStatus;
  currentVersion: number;
  contentHash: string;
  createdAt: string;
  updatedAt: string;
}

export interface RuleVersionRecord {
  id: string;
  ruleId: RuleFileId;
  version: number;
  filePath: string;
  source: RuleVersionSnapshot["source"];
  createdAt: string;
}

export interface RuleRewriteRequest {
  aiConfig?: {
    apiKey: string;
    apiUrl: string;
    model: string;
    provider: string;
    apiProtocol: AIProtocol;
  };
  instruction: string;
  currentContent: string;
  fileName: string;
  platformName: string;
}

export interface RuleRewriteResult {
  content: string;
  summary: string;
}

export function isRuleFileId(value: string): value is RuleFileId {
  return (
    value.startsWith("project:") ||
    value.startsWith("custom:") ||
    value in KNOWN_RULE_FILE_TEMPLATES
  );
}

export function isRulePlatformId(value: string): value is RulePlatformId {
  if (
    Object.values(PROJECT_RULE_FILE_TEMPLATES).some(
      (template) => template.platformId === value,
    )
  ) {
    return true;
  }

  if (value.startsWith("custom:")) {
    return true;
  }

  return Object.values(KNOWN_RULE_FILE_TEMPLATES).some(
    (template) => template.platformId === value,
  );
}
