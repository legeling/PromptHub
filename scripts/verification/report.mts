import type {
  ChangeScope,
  ExecutionSummary,
  Surface,
  VerificationProfile,
  VerificationResult,
} from "./types.mts";

const SECRET_ASSIGNMENT =
  /\b(TOKEN|PASSWORD|SECRET|API_KEY|ACCESS_KEY|PRIVATE_KEY)=([^\s]+)/gi;
const BEARER_TOKEN = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;
const SECRET_ENVIRONMENT_KEY =
  /(?:TOKEN|PASSWORD|SECRET|API_KEY|ACCESS_KEY|PRIVATE_KEY)/i;

/**
 * 脱敏诊断文本中的凭据赋值与 Bearer Token。
 *
 * @param value - 原始诊断文本
 * @returns 脱敏后的文本或 `undefined`
 * @throws {never} 本函数仅执行正则替换，不抛出异常
 */
export function redactDiagnostic(
  value: string | undefined,
): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  return value
    .replace(SECRET_ASSIGNMENT, "$1=[REDACTED]")
    .replace(BEARER_TOKEN, "Bearer [REDACTED]");
}

function safeEnvironment(
  environment: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (!environment) {
    return undefined;
  }

  const entries: [string, string][] = [];
  for (const [key, value] of Object.entries(environment)) {
    if (SECRET_ENVIRONMENT_KEY.test(key)) {
      entries.push([key, "[REDACTED]"]);
    } else {
      entries.push([key, redactDiagnostic(value) ?? ""]);
    }
  }
  return Object.fromEntries(entries);
}

function safeResult(result: VerificationResult): VerificationResult {
  return {
    ...result,
    command: {
      ...result.command,
      executable: redactDiagnostic(result.command.executable) ?? "",
      args: result.command.args.map(
        (argument) => redactDiagnostic(argument) ?? "",
      ),
      cwd: redactDiagnostic(result.command.cwd),
      environment: safeEnvironment(result.command.environment),
    },
    outputTail: redactDiagnostic(result.outputTail),
    error: redactDiagnostic(result.error),
  };
}

function safeScope(scope: ChangeScope): ChangeScope {
  const sanitized: ChangeScope = {
    mode: scope.mode,
    status: scope.status,
    changedPaths: [...scope.changedPaths],
    unknownPaths: [...scope.unknownPaths],
    fallbackToAll: scope.fallbackToAll,
  };
  if (scope.baseRef !== undefined) {
    sanitized.baseRef = scope.baseRef;
  }
  if (scope.headRef !== undefined) {
    sanitized.headRef = scope.headRef;
  }
  if (scope.error !== undefined) {
    sanitized.error = redactDiagnostic(scope.error);
  }
  return sanitized;
}

/**
 * 构造脱敏后的验证 JSON 报告；当传入 `scope` 时附带变更范围判定证据。
 *
 * @param profile - 验证配置档
 * @param surfaces - 本次选中的验证面列表
 * @param summary - 执行器汇总结果
 * @param scope - 可选的变更范围判定明细
 * @returns 可持久化的 JSON 报告对象
 * @throws {never} 本函数仅构造纯对象，不抛出异常
 */
export function createJsonReport(
  profile: VerificationProfile,
  surfaces: Surface[],
  summary: ExecutionSummary,
  scope?: ChangeScope,
) {
  let status: "passed" | "failed" = "failed";
  if (summary.exitCode === 0) {
    status = "passed";
  }

  const report: {
    schemaVersion: number;
    profile: VerificationProfile;
    surfaces: Surface[];
    status: "passed" | "failed";
    startedAt: number;
    endedAt: number;
    durationMs: number;
    maxConcurrency: number;
    results: VerificationResult[];
    scope?: ChangeScope;
  } = {
    schemaVersion: 1,
    profile,
    surfaces: [...surfaces].sort(),
    status,
    startedAt: summary.startedAt,
    endedAt: summary.endedAt,
    durationMs: summary.durationMs,
    maxConcurrency: summary.maxConcurrency,
    results: summary.results.map(safeResult),
  };

  if (scope) {
    report.scope = safeScope(scope);
  }

  return report;
}

/**
 * 在终端打印人类可读的验证执行摘要。
 *
 * @param summary - 执行器汇总结果
 * @throws {never} 本函数仅写入标准输出，不抛出异常
 */
export function printSummary(summary: ExecutionSummary): void {
  console.log("\nVerification summary");
  for (const result of summary.results) {
    let blocked = "";
    if (result.blockedBy && result.blockedBy.length > 0) {
      blocked = ` (blocked by ${result.blockedBy.join(", ")})`;
    }
    console.log(
      `${result.status.padEnd(9)} ${result.id.padEnd(32)} ${(
        result.durationMs / 1_000
      ).toFixed(1)}s${blocked}`,
    );
  }
  console.log(
    `Total ${(summary.durationMs / 1_000).toFixed(1)}s; max concurrency ${
      summary.maxConcurrency
    }.`,
  );
}
