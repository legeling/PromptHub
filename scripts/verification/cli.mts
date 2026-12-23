import { mkdir, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";

import { VERIFICATION_CHECKS } from "./checks.mts";
import { executeChecks } from "./execute.mts";
import {
  READ_ERROR_POLICIES,
  collectGitChangedPaths,
  validateGitRef,
} from "./git-diff.mjs";
import { createJsonReport, printSummary } from "./report.mts";
import { selectChecks, validateRegistry } from "./select.mts";
import {
  ALL_PRODUCT_SURFACES,
  selectAffectedSurfaces,
} from "./surface-graph.mjs";
import type {
  ChangeScope,
  ChangeScopeMode,
  ChangeScopeStatus,
  ReadErrorPolicy,
  RiskLayer,
  Surface,
  VerificationProfile,
} from "./types.mts";

type OutputFormat = "human" | "json";

export type CliOptions = {
  profile: VerificationProfile;
  surfaces: Surface[];
  excludeLayers: RiskLayer[];
  concurrency: number;
  format: OutputFormat;
  reportPath?: string;
  baseRef?: string;
  headRef?: string;
  onReadError?: ReadErrorPolicy;
  list: boolean;
  quiet: boolean;
  verbose: boolean;
};

export type CliRuntimeOptions = {
  cwd?: string;
};

type Selection = {
  selectedSurfaces: Set<Surface>;
  fallbackToAll: boolean;
  scope: ChangeScope;
  selectedChecks: typeof VERIFICATION_CHECKS;
};

const PROFILES = new Set<VerificationProfile>([
  "changed",
  "quick",
  "release",
  "package",
]);
const SURFACES = new Set<Surface>([
  "governance",
  ...(ALL_PRODUCT_SURFACES as readonly Surface[]),
]);
const LAYERS = new Set<RiskLayer>([
  "governance",
  "static",
  "unit",
  "contract",
  "integration",
  "security",
  "performance",
  "build",
  "e2e",
  "package",
]);
const READ_ERROR_SET = new Set<string>(READ_ERROR_POLICIES);
const VALUE_OPTIONS = new Set([
  "--profile",
  "--surface",
  "--exclude-layer",
  "--concurrency",
  "--format",
  "--report",
  "--base",
  "--head",
  "--on-read-error",
]);

function optionValue(
  args: string[],
  index: number,
  name: string,
): { value: string; nextIndex: number } {
  const current = args[index]!;
  if (current.startsWith(`${name}=`)) {
    const inline = current.slice(name.length + 1);
    if (inline.length === 0) {
      throw new Error(`Missing value for ${name}`);
    }
    return { value: inline, nextIndex: index };
  }

  const value = args[index + 1];
  if (!value || value.startsWith("--")) {
    throw new Error(`Missing value for ${name}`);
  }
  return { value, nextIndex: index + 1 };
}

function defaultOptions(): CliOptions {
  return {
    profile: "release",
    surfaces: [],
    excludeLayers: [],
    concurrency: 2,
    format: "human",
    list: false,
    quiet: false,
    verbose: false,
  };
}

const SINGLE_VALUE_OPTIONS = new Set([
  "--profile",
  "--concurrency",
  "--format",
  "--report",
  "--base",
  "--head",
  "--on-read-error",
]);

function parseFlag(
  argument: string,
  options: CliOptions,
  seenSingleOptions: Set<string>,
): boolean {
  if (argument === "--") {
    return true;
  }
  if (argument === "--quick") {
    if (seenSingleOptions.has("--profile")) {
      throw new Error("Duplicate verification profile option");
    }
    seenSingleOptions.add("--profile");
    options.profile = "quick";
    return true;
  }
  if (argument === "--list") {
    options.list = true;
    return true;
  }
  if (argument === "--quiet") {
    options.quiet = true;
    return true;
  }
  if (argument === "--verbose") {
    options.verbose = true;
    return true;
  }
  return false;
}

function parseSelectionOption(
  name: string,
  value: string,
  options: CliOptions,
): boolean {
  if (name === "--profile") {
    if (!PROFILES.has(value as VerificationProfile)) {
      throw new Error(`Unsupported verification profile: ${value}`);
    }
    options.profile = value as VerificationProfile;
    return true;
  }

  if (name === "--surface") {
    if (!SURFACES.has(value as Surface)) {
      throw new Error(`Unsupported verification surface: ${value}`);
    }
    options.surfaces.push(value as Surface);
    return true;
  }

  if (name === "--exclude-layer") {
    if (!LAYERS.has(value as RiskLayer)) {
      throw new Error(`Unsupported verification layer: ${value}`);
    }
    options.excludeLayers.push(value as RiskLayer);
    return true;
  }

  if (name === "--base") {
    options.baseRef = validateGitRef(value, "--base");
    return true;
  }

  if (name === "--head") {
    options.headRef = validateGitRef(value, "--head");
    return true;
  }

  if (name === "--on-read-error") {
    if (!READ_ERROR_SET.has(value)) {
      throw new Error(`Unsupported --on-read-error policy: ${value}`);
    }
    options.onReadError = value as ReadErrorPolicy;
    return true;
  }

  return false;
}

function parseExecutionOption(
  name: string,
  value: string,
  options: CliOptions,
): boolean {
  if (name === "--concurrency") {
    const concurrency = Number(value);
    if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 16) {
      throw new Error("Verification concurrency must be from 1 to 16");
    }
    options.concurrency = concurrency;
    return true;
  }

  if (name === "--format") {
    if (value !== "human" && value !== "json") {
      throw new Error(`Unsupported verification format: ${value}`);
    }
    options.format = value;
    return true;
  }

  if (name === "--report") {
    options.reportPath = value;
    return true;
  }

  return false;
}

function validateOptions(options: CliOptions): void {
  if (options.quiet && options.verbose) {
    throw new Error("--quiet and --verbose cannot be used together");
  }

  if (options.profile === "package" && options.surfaces.length !== 1) {
    throw new Error("The package profile requires exactly one --surface");
  }

  if (options.headRef !== undefined && options.baseRef === undefined) {
    throw new Error("--head requires --base");
  }

  const hasDiffScopeRefs =
    options.baseRef !== undefined || options.headRef !== undefined;
  if (hasDiffScopeRefs && options.profile !== "changed") {
    throw new Error(
      "--base and --head are only supported with --profile changed",
    );
  }

  if (hasDiffScopeRefs && options.surfaces.length > 0) {
    throw new Error(
      "--base and --head cannot be combined with explicit --surface",
    );
  }

  if (options.onReadError !== undefined && options.profile !== "changed") {
    throw new Error("--on-read-error is only supported with --profile changed");
  }

  if (options.onReadError !== undefined && options.surfaces.length > 0) {
    throw new Error(
      "--on-read-error cannot be combined with explicit --surface",
    );
  }
}

/**
 * 解析并校验验证 CLI 参数，确保发布全量门禁不可被范围参数降级。
 *
 * @param args - 命令行参数列表
 * @returns 校验通过的选项对象
 * @throws {Error} 当存在未知参数、缺失参数值或冲突选项组合时抛出
 */
export function parseArguments(args: string[]): CliOptions {
  const options = defaultOptions();
  const seenSingleOptions = new Set<string>();
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]!;
    if (parseFlag(argument, options, seenSingleOptions)) {
      continue;
    }

    const name = argument.split("=", 1)[0]!;
    if (!VALUE_OPTIONS.has(name)) {
      throw new Error(`Unsupported verification argument: ${argument}`);
    }
    if (SINGLE_VALUE_OPTIONS.has(name)) {
      if (seenSingleOptions.has(name)) {
        if (name === "--profile") {
          throw new Error("Duplicate verification profile option");
        }
        throw new Error(`Duplicate verification option: ${name}`);
      }
      seenSingleOptions.add(name);
    }

    const parsed = optionValue(args, index, name);
    index = parsed.nextIndex;
    if (
      !parseSelectionOption(name, parsed.value, options) &&
      !parseExecutionOption(name, parsed.value, options)
    ) {
      throw new Error(`Unsupported verification argument: ${argument}`);
    }
  }

  validateOptions(options);
  return options;
}

/**
 * 按显式基线到候选或工作树模式解析受影响验证面。
 *
 * 读取失败默认阻断（抛出异常）；仅当显式指定 `--on-read-error expand` 时保守扩大至全量产品面，
 * 并通过 `scope.status = "read-error"` 与 `scope.error` 明确区分真实空差异与读取失败。
 *
 * @param options - CLI 解析结果
 * @param cwd - 执行 Git 探测的工作目录
 * @returns 受影响验证面集合、是否触发保守全量回退以及结构化范围明细
 * @throws {Error} 当 Git 变更读取失败且策略为 `fail` 时抛出
 */
async function resolveChangedSurfaces(
  options: CliOptions,
  cwd: string,
): Promise<{
  surfaces: Set<Surface>;
  fallbackToAll: boolean;
  scope: ChangeScope;
}> {
  const gitResult = await collectGitChangedPaths({
    cwd,
    baseRef: options.baseRef,
    headRef: options.headRef,
  });

  if (!gitResult.ok) {
    const policy = options.onReadError ?? "fail";
    if (policy === "fail") {
      throw new Error(
        `Failed to read git changed paths (${gitResult.mode}): ${gitResult.error}`,
      );
    }

    console.error(
      `[verification] git diff read failed (${gitResult.mode}); conservatively expanding to all surfaces: ${gitResult.error}`,
    );

    const readErrorScope: ChangeScope = {
      mode: gitResult.mode as ChangeScopeMode,
      status: "read-error",
      baseRef: gitResult.baseRef,
      changedPaths: [],
      unknownPaths: [],
      fallbackToAll: true,
      error: gitResult.error,
    };
    if (gitResult.headRef !== null) {
      readErrorScope.headRef = gitResult.headRef;
    }

    return {
      surfaces: new Set(ALL_PRODUCT_SURFACES as Surface[]),
      fallbackToAll: true,
      scope: readErrorScope,
    };
  }

  const selection = selectAffectedSurfaces(gitResult.paths);
  const scope: ChangeScope = {
    mode: gitResult.mode as ChangeScopeMode,
    status: selection.status as ChangeScopeStatus,
    baseRef: gitResult.baseRef,
    changedPaths: gitResult.paths,
    unknownPaths: selection.unknownPaths,
    fallbackToAll: selection.fallbackToAll,
  };
  if (gitResult.headRef !== null) {
    scope.headRef = gitResult.headRef;
  }

  return {
    surfaces: selection.surfaces as Set<Surface>,
    fallbackToAll: selection.fallbackToAll,
    scope,
  };
}

function commandText(executable: string, args: string[]): string {
  return [executable, ...args].join(" ");
}

async function writeReport(reportPath: string, report: unknown): Promise<void> {
  const absolutePath = path.resolve(reportPath);
  const directory = path.dirname(absolutePath);
  const temporaryPath = `${absolutePath}.${process.pid}.tmp`;
  await mkdir(directory, { recursive: true });
  try {
    await writeFile(temporaryPath, `${JSON.stringify(report, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    await rename(temporaryPath, absolutePath);
  } catch (error) {
    await unlink(temporaryPath).catch(() => undefined);
    throw error;
  }
}

async function resolveSelection(
  options: CliOptions,
  cwd: string,
): Promise<Selection> {
  let selectedSurfaces: Set<Surface>;
  let fallbackToAll = false;
  let scope: ChangeScope;

  if (options.surfaces.length > 0) {
    selectedSurfaces = new Set<Surface>(options.surfaces);
    scope = {
      mode: "explicit",
      status: "explicit-surfaces",
      changedPaths: [],
      unknownPaths: [],
      fallbackToAll: false,
    };
  } else if (options.profile === "changed") {
    const changed = await resolveChangedSurfaces(options, cwd);
    selectedSurfaces = changed.surfaces;
    fallbackToAll = changed.fallbackToAll;
    scope = changed.scope;
  } else {
    selectedSurfaces = new Set<Surface>(ALL_PRODUCT_SURFACES as Surface[]);
    scope = {
      mode: "all",
      status: "all-surfaces",
      changedPaths: [],
      unknownPaths: [],
      fallbackToAll: false,
    };
  }

  const selectedChecks = selectChecks(VERIFICATION_CHECKS, {
    profile: options.profile,
    surfaces: selectedSurfaces,
    excludeLayers: new Set(options.excludeLayers),
  });
  return { selectedSurfaces, fallbackToAll, scope, selectedChecks };
}

function printCheckList(options: CliOptions, selection: Selection): void {
  const checks = selection.selectedChecks.map((check) => ({
    id: check.id,
    label: check.label,
    surfaces: check.surfaces,
    layers: check.layers,
    dependsOn: check.dependsOn ?? [],
    timeoutMs: check.timeoutMs,
    command: check.command,
  }));

  if (options.format === "json") {
    console.log(
      JSON.stringify({
        profile: options.profile,
        surfaces: [...selection.selectedSurfaces].sort(),
        fallbackToAll: selection.fallbackToAll,
        scope: selection.scope,
        checks,
      }),
    );
    return;
  }

  if (
    selection.selectedChecks.length === 0 &&
    selection.scope.status === "no-changes"
  ) {
    console.log(
      "No changed files detected (no-changes); 0 verification checks selected.",
    );
    return;
  }

  for (const check of selection.selectedChecks) {
    console.log(
      `${check.id}: ${commandText(
        check.command.executable,
        check.command.args,
      )}`,
    );
  }
}

function formatScopeLabel(scope: ChangeScope): string {
  if (scope.mode === "ref-range" && scope.baseRef && scope.headRef) {
    return `${scope.mode} (${scope.baseRef}..${scope.headRef})`;
  }
  if (scope.mode === "base-to-working-tree" && scope.baseRef) {
    return `${scope.mode} (${scope.baseRef} -> working-tree)`;
  }
  if (scope.mode === "working-tree") {
    return "working-tree (HEAD -> working-tree + untracked)";
  }
  return scope.mode;
}

function printRunHeader(options: CliOptions, selection: Selection): void {
  if (options.format !== "human" || options.quiet) {
    return;
  }

  console.log(`PromptHub verification profile: ${options.profile}`);
  console.log(
    `Scope: ${formatScopeLabel(selection.scope)}; status: ${selection.scope.status}; changed paths: ${selection.scope.changedPaths.length}`,
  );

  const sortedSurfaces = [...selection.selectedSurfaces].sort();
  let surfaceLine = "none";
  if (sortedSurfaces.length > 0) {
    surfaceLine = sortedSurfaces.join(", ");
  }
  if (selection.fallbackToAll) {
    surfaceLine = `${surfaceLine} (safe fallback)`;
  }
  console.log(`Surfaces: ${surfaceLine}`);

  if (selection.scope.status === "no-changes") {
    if (selection.scope.mode === "working-tree") {
      console.log(
        "No changed files in working tree; pass --base <ref> [--head <ref>] to verify a committed candidate range.",
      );
    } else {
      console.log("Confirmed empty diff; 0 verification checks selected.");
    }
  }

  console.log(
    `Checks: ${selection.selectedChecks.length}; concurrency: ${options.concurrency}`,
  );
}

async function executeSelection(
  options: CliOptions,
  selection: Selection,
): Promise<number> {
  const controller = new AbortController();
  const interrupt = (): void => controller.abort();
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", interrupt);
  try {
    const summary = await executeChecks(selection.selectedChecks, {
      concurrency: options.concurrency,
      quiet: options.quiet || options.format === "json",
      verbose: options.verbose,
      signal: controller.signal,
    });
    const report = createJsonReport(
      options.profile,
      [...selection.selectedSurfaces],
      summary,
      selection.scope,
    );
    if (options.reportPath) {
      await writeReport(options.reportPath, report);
    }
    if (options.format === "json") {
      console.log(JSON.stringify(report));
    } else if (!options.quiet) {
      printSummary(summary);
    }
    return summary.exitCode;
  } finally {
    process.removeListener("SIGINT", interrupt);
    process.removeListener("SIGTERM", interrupt);
  }
}

/**
 * 运行 PromptHub 统一验证 CLI 入口。
 *
 * @param args - 命令行参数数组
 * @param runtimeOptions - 可选运行时选项（如测试隔离目录 `cwd`）
 * @returns 进程退出码（`0` 通过，`1` 失败）
 * @throws {Error} 当参数非法、注册表校验失败或范围读取失败（`fail` 策略）时抛出
 */
export async function runVerificationCli(
  args: string[],
  runtimeOptions: CliRuntimeOptions = {},
): Promise<number> {
  const options = parseArguments(args);
  validateRegistry(VERIFICATION_CHECKS, { requireCompleteInventory: true });
  const cwd = runtimeOptions.cwd ?? process.cwd();
  const selection = await resolveSelection(options, cwd);
  if (options.list) {
    printCheckList(options, selection);
    return 0;
  }
  printRunHeader(options, selection);
  return executeSelection(options, selection);
}
