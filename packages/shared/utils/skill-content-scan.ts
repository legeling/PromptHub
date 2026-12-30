import type {
  SkillFileSnapshot,
  SkillSafetyFinding,
  SkillSafetyReport,
  SkillSafetyScanInput,
} from "../types/skill";
import {
  scanSkillPackageSecrets,
  MAX_SKILL_PACKAGE_SECRET_FINDINGS,
} from "./skill-package-policy";
import {
  findSkippedSkillReferences,
  isSkillEntryPath,
  SKILL_ENTRY_PATH,
} from "./skill-skipped-references";

interface ContentScanInput extends SkillSafetyScanInput {
  files?: readonly SkillFileSnapshot[];
  skippedPaths?: readonly string[];
}

const CONTENT_RULES = [
  {
    code: "shell-pipe-exec",
    title: "Remote content is piped into an interpreter",
    pattern:
      /\b(?:curl|wget)\b[^\n]{0,120}\|\s*(?:sh|bash|zsh|fish|pwsh|powershell|python|node)\b/i,
  },
  {
    code: "dangerous-delete",
    title: "Destructive deletion targets a broad path",
    pattern: /\brm\s+-rf\s+(?:\/(?:\s|$)|~\/(?:\s|$)|\$\w+\/(?:\s|$)|\*)/i,
  },
  {
    code: "encoded-powershell",
    title: "Encoded PowerShell content is executed",
    pattern: /\b(?:powershell|pwsh)\b[^\n]{0,80}-(?:enc|encodedcommand)\b/i,
  },
  {
    code: "encoded-shell-bootstrap",
    title: "Decoded content is piped into an interpreter",
    pattern:
      /\bbase64\b[^\n]{0,120}(?:-d|--decode)[^\n]{0,80}\|\s*(?:sh|bash|zsh|python|node)\b/i,
  },
] as const;

function scanCommands(path: string, content: string): SkillSafetyFinding[] {
  const findings: SkillSafetyFinding[] = [];
  const seen = new Set<string>();
  for (const line of content.split(/\r?\n/)) {
    // Warnings about commands are not instructions to execute those commands.
    if (/\b(?:never|avoid|do not|don't)\b|不要|禁止|切勿/iu.test(line))
      continue;
    for (const rule of CONTENT_RULES) {
      if (seen.has(rule.code) || !rule.pattern.test(line)) continue;
      seen.add(rule.code);
      findings.push({
        code: rule.code,
        severity: "high",
        title: rule.title,
        detail:
          "Review the command in context. This content assessment does not execute or block the package.",
        filePath: path,
      });
    }
  }
  return findings;
}

function selectedTextFiles(
  input: ContentScanInput,
): Array<{ path: string; content: string }> {
  const files = (input.files ?? [])
    .filter((file) => file.encoding !== "base64")
    .map((file) => ({ path: file.relativePath, content: file.content }));
  if (input.content !== undefined) {
    const entry = files.find((file) => isSkillEntryPath(file.path));
    if (entry) {
      entry.content = input.content;
    } else if (input.content) {
      files.unshift({
        path: SKILL_ENTRY_PATH,
        content: input.content,
      });
    }
  }
  return files;
}

const SAFE_SUMMARY =
  "No matching content risks found. Static analysis is not a safety guarantee.";
const RISK_SUMMARY =
  "Potential content risks found. Review the findings in context.";
export const SKIPPED_SUMMARY =
  "Some referenced files weren’t checked. Review them before following the instructions.";

/**
 * 只评估已提供的内容。未检查的文件不能当成高风险证据，更不能阻止导入或分发。
 * @throws {never} 纯本地分析，不执行命令。
 */
export function scanSkillContent(
  input: ContentScanInput,
  scannedAt = Date.now(),
): SkillSafetyReport {
  const files = selectedTextFiles(input);
  const findings = files.flatMap((file) =>
    scanCommands(file.path, file.content),
  );
  for (const finding of scanSkillPackageSecrets(files)) {
    findings.push({
      code: finding.code,
      severity: "high",
      title: "Potential credential material",
      detail: `Review potential credential material at line ${finding.line}; matched values are not included in this report.`,
      filePath: finding.path,
    });
  }

  const skipped = [...(input.skippedPaths ?? [])];
  for (const file of input.files ?? []) {
    if (file.encoding === "base64") {
      skipped.push(file.relativePath);
    }
  }
  const warnings = findSkippedSkillReferences(files, skipped);
  let level: SkillSafetyReport["level"] = "safe";
  let recommendedAction: SkillSafetyReport["recommendedAction"] = "allow";
  let summary = SAFE_SUMMARY;
  if (findings.length) {
    level = "high-risk";
    recommendedAction = "review";
    summary = RISK_SUMMARY;
  } else if (warnings.length) {
    level = "warn";
    summary = SKIPPED_SUMMARY;
  }

  return {
    level,
    summary,
    // 两类结果各自有上限，避免高危项挤掉本地跳过提示或反过来丢失高危项。
    findings: findings
      .slice(0, MAX_SKILL_PACKAGE_SECRET_FINDINGS)
      .concat(warnings),
    recommendedAction,
    scannedAt,
    checkedFileCount: files.length,
    scanMethod: "preflight",
  };
}
