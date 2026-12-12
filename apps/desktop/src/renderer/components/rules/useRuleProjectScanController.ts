import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import type {
  ImportScannedProjectRulesInput,
  ImportScannedProjectRulesResult,
  RuleFileDescriptor,
  ScannedProjectRuleCandidate,
  ScanProjectRulesResult,
} from "@prompthub/shared/types";

import { useRulesStore } from "../../stores/rules.store";
import { useToast } from "../ui/Toast";

const STATUS_NEW = "new" as const;
const STATUS_ALREADY_MANAGED = "already-managed" as const;
const STATUS_GLOBAL_CONFLICT = "global-conflict" as const;

const ERROR_PATTERNS: ReadonlyArray<{
  readonly match: string;
  readonly key: string;
  readonly fallback: string;
}> = [
  {
    match: "non-empty string",
    key: "rules.projectScanErrorEmptyPath",
    fallback: "Please choose or enter a project root directory first.",
  },
  {
    match: "rootPath is invalid",
    key: "rules.projectScanErrorInvalidPath",
    fallback: "The project directory path is invalid. Check it and try again.",
  },
  {
    match: "root directory does not exist",
    key: "rules.projectScanErrorDirNotFound",
    fallback: "The specified project directory does not exist.",
  },
  {
    match: "root path must be a directory",
    key: "rules.projectScanErrorNotDirectory",
    fallback: "The specified path is not a folder. Choose a project root directory.",
  },
  {
    match: "symbolic link",
    key: "rules.projectScanErrorSymlink",
    fallback: "For safety, scanning or importing project rules through symbolic links is not supported.",
  },
  {
    match: "escapes project root",
    key: "rules.projectScanErrorSymlink",
    fallback: "For safety, scanning or importing project rules through symbolic links is not supported.",
  },
  {
    match: "invalid UTF-8",
    key: "rules.projectScanErrorInvalidUtf8",
    fallback: "One or more selected rule files contain invalid UTF-8 bytes. Import was canceled.",
  },
  {
    match: "conflicts with global rule",
    key: "rules.projectScanErrorGlobalConflict",
    fallback: "Selected files conflict with an existing global rule. Manage them in Global Rules instead.",
  },
  {
    match: "target file does not exist",
    key: "rules.projectScanErrorFileMissing",
    fallback: "One or more selected rule files no longer exist. Rescan the project and try again.",
  },
  {
    match: "must be a regular file",
    key: "rules.projectScanErrorFileMissing",
    fallback: "One or more selected rule files no longer exist. Rescan the project and try again.",
  },
  {
    match: "not in the supported whitelist",
    key: "rules.projectScanErrorInvalidPath",
    fallback: "The project directory path is invalid. Check it and try again.",
  },
];

function useSafeToast() {
  try {
    return useToast();
  } catch {
    return null;
  }
}

/**
 * 判断扫描发现的单条项目规则候选项是否允许被用户勾选导入。
 *
 * 仅允许状态为 `new` 的候选项勾选，防止重复导入已纳管条目或与全局规则冲突的文件。
 *
 * @param candidate - 项目规则扫描候选项
 * @returns 允许勾选返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
export function isScannedRuleSelectable(
  candidate: ScannedProjectRuleCandidate,
): boolean {
  return candidate.status === STATUS_NEW;
}

/**
 * 计算扫描完成后默认勾选的相对路径集合（默认选中全部状态为 `new` 的候选项）。
 *
 * @param candidates - 扫描返回的项目规则候选项列表
 * @returns 默认勾选的相对路径集合
 * @throws {never} 本函数不主动抛出异常
 */
export function getDefaultSelectedRelativePaths(
  candidates: readonly ScannedProjectRuleCandidate[],
): Set<string> {
  const next = new Set<string>();
  for (const candidate of candidates) {
    if (isScannedRuleSelectable(candidate)) {
      next.add(candidate.relativePath);
    }
  }
  return next;
}

/**
 * 将底层扫描/导入异常统一映射为面向用户的多语言友好文案，避免直接暴露英文原始错误串。
 *
 * @param error - 捕获到的异常对象
 * @param t - i18next 翻译函数
 * @param fallbackKey - 兜底翻译键
 * @param fallbackDefault - 兜底默认文案
 * @returns 本地化后的错误提示文案
 * @throws {never} 本函数不主动抛出异常
 */
export function localizeProjectRuleScanError(
  error: unknown,
  t: TFunction,
  fallbackKey: string,
  fallbackDefault: string,
): string {
  let rawMessage = "";
  if (error instanceof Error) {
    rawMessage = error.message;
  } else if (typeof error === "string") {
    rawMessage = error;
  }

  const normalized = rawMessage.toLowerCase();
  for (const pattern of ERROR_PATTERNS) {
    if (normalized.includes(pattern.match.toLowerCase())) {
      return t(pattern.key, pattern.fallback);
    }
  }

  return t(fallbackKey, fallbackDefault);
}

function updateCandidatesAfterImport(
  currentResult: ScanProjectRulesResult | null,
  importResult: ImportScannedProjectRulesResult,
): ScanProjectRulesResult | null {
  if (!currentResult) {
    return null;
  }

  const importedByRelativePath = new Map<string, RuleFileDescriptor>();
  for (const descriptor of importResult.imported) {
    importedByRelativePath.set(descriptor.name, descriptor);
  }

  const skippedByRelativePath = new Map<
    string,
    ImportScannedProjectRulesResult["skipped"][number]
  >();
  for (const skipped of importResult.skipped) {
    skippedByRelativePath.set(skipped.relativePath, skipped);
  }

  const nextCandidates = currentResult.candidates.map((candidate) => {
    const importedDescriptor = importedByRelativePath.get(
      candidate.relativePath,
    );
    if (importedDescriptor) {
      return {
        ...candidate,
        status: STATUS_ALREADY_MANAGED,
        existingRuleId: importedDescriptor.id,
      };
    }

    const skippedItem = skippedByRelativePath.get(candidate.relativePath);
    if (skippedItem) {
      if (skippedItem.reason === STATUS_GLOBAL_CONFLICT) {
        return {
          ...candidate,
          status: STATUS_GLOBAL_CONFLICT,
          conflictingGlobalRuleId: skippedItem.ruleId,
        };
      }
      return {
        ...candidate,
        status: STATUS_ALREADY_MANAGED,
        existingRuleId: skippedItem.ruleId,
      };
    }

    return candidate;
  });

  return {
    ...currentResult,
    candidates: nextCandidates,
  };
}

export interface UseRuleProjectScanControllerOptions {
  isOpen: boolean;
  onImported?: (firstImported: RuleFileDescriptor) => void;
}

/**
 * 管理「扫描并导入项目规则」弹窗的目录选择、白名单扫描、多平台勾选与批量导入流程。
 *
 * 内置防重入锁、弹窗关闭会话代际隔离、已扫描目录快照脏检查以及卸载后主库强制刷新。
 *
 * @param options - 弹窗开关状态与首条新导入规则回调
 * @returns 弹窗视图渲染与交互所需的完整状态和回调
 * @throws {never} 所有异步异常在内部捕获并转换为本地化状态与 Toast 提示
 */
export function useRuleProjectScanController({
  isOpen,
  onImported,
}: UseRuleProjectScanControllerOptions) {
  const { t } = useTranslation();
  const toast = useSafeToast();

  const [rootPathInput, setRootPathInput] = useState("");
  const [projectNameInput, setProjectNameInput] = useState("");
  const [scannedRootSnapshot, setScannedRootSnapshot] = useState<string | null>(
    null,
  );
  const [isPickingFolder, setIsPickingFolder] = useState(false);
  const [isScanning, setIsScanning] = useState(false);
  const [scanResult, setScanResult] = useState<ScanProjectRulesResult | null>(
    null,
  );
  const [scanError, setScanError] = useState<string | null>(null);
  const [selectedRelativePaths, setSelectedRelativePaths] = useState<
    Set<string>
  >(() => new Set());
  const [isImporting, setIsImporting] = useState(false);
  const [importResult, setImportResult] =
    useState<ImportScannedProjectRulesResult | null>(null);
  const [importError, setImportError] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const isOpenRef = useRef(isOpen);
  const sessionGenerationRef = useRef(0);
  const scanRequestIdRef = useRef(0);
  const isPickingFolderRef = useRef(false);
  const isImportingRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      sessionGenerationRef.current += 1;
      scanRequestIdRef.current += 1;
    };
  }, []);

  useEffect(() => {
    isOpenRef.current = isOpen;
    if (!isOpen) {
      // 关闭弹窗时推进会话代际，确保滞后返回的目录选择或扫描结果被静默丢弃。
      sessionGenerationRef.current += 1;
      scanRequestIdRef.current += 1;
      setRootPathInput("");
      setProjectNameInput("");
      setScannedRootSnapshot(null);
      setIsPickingFolder(false);
      setIsScanning(false);
      setScanResult(null);
      setScanError(null);
      setSelectedRelativePaths(new Set());
      setImportResult(null);
      setImportError(null);
    }
  }, [isOpen]);

  const runScan = useCallback(
    async (overrideRootPath?: string) => {
      let targetRoot = rootPathInput;
      if (overrideRootPath !== undefined) {
        targetRoot = overrideRootPath;
      }

      const trimmedRoot = targetRoot.trim();
      if (trimmedRoot.length === 0) {
        setScanError(
          t(
            "rules.projectScanErrorEmptyPath",
            "Please choose or enter a project root directory first.",
          ),
        );
        return;
      }

      const scanApi = window.api?.rules?.scanProject;
      if (!scanApi) {
        setScanError(
          t(
            "rules.projectScanErrorUnavailable",
            "Project rule scanning is only available in the desktop app.",
          ),
        );
        return;
      }

      scanRequestIdRef.current += 1;
      const requestId = scanRequestIdRef.current;
      const sessionId = sessionGenerationRef.current;

      setIsScanning(true);
      setScanError(null);
      setImportError(null);
      setImportResult(null);

      try {
        const result = await scanApi(trimmedRoot);
        if (
          !mountedRef.current ||
          !isOpenRef.current ||
          sessionGenerationRef.current !== sessionId ||
          scanRequestIdRef.current !== requestId
        ) {
          return;
        }

        setScanResult(result);
        setScannedRootSnapshot(trimmedRoot);
        setSelectedRelativePaths(
          getDefaultSelectedRelativePaths(result.candidates),
        );
      } catch (error) {
        if (
          !mountedRef.current ||
          !isOpenRef.current ||
          sessionGenerationRef.current !== sessionId ||
          scanRequestIdRef.current !== requestId
        ) {
          return;
        }

        setScanResult(null);
        setScannedRootSnapshot(null);
        setSelectedRelativePaths(new Set());
        setScanError(
          localizeProjectRuleScanError(
            error,
            t,
            "rules.projectScanErrorScanFailed",
            "Failed to scan project rules. Check directory permissions and try again.",
          ),
        );
      } finally {
        if (
          mountedRef.current &&
          sessionGenerationRef.current === sessionId &&
          scanRequestIdRef.current === requestId
        ) {
          setIsScanning(false);
        }
      }
    },
    [rootPathInput, t],
  );

  const handlePickFolder = useCallback(async () => {
    if (isPickingFolderRef.current || isScanning || isImportingRef.current) {
      return;
    }

    const selectFolder = window.electron?.selectFolder;
    if (!selectFolder) {
      setScanError(
        t(
          "rules.projectScanErrorUnavailable",
          "Project rule scanning is only available in the desktop app.",
        ),
      );
      return;
    }

    const sessionId = sessionGenerationRef.current;
    isPickingFolderRef.current = true;
    setIsPickingFolder(true);
    setScanError(null);

    let selectedPath: string | null | undefined = null;
    try {
      selectedPath = await selectFolder();
    } catch {
      if (
        mountedRef.current &&
        isOpenRef.current &&
        sessionGenerationRef.current === sessionId
      ) {
        setScanError(
          t(
            "rules.projectScanErrorPickerFailed",
            "Could not open the folder picker. Try again or enter a path manually.",
          ),
        );
      }
      return;
    } finally {
      isPickingFolderRef.current = false;
      if (mountedRef.current) {
        setIsPickingFolder(false);
      }
    }

    if (
      !selectedPath ||
      !mountedRef.current ||
      !isOpenRef.current ||
      sessionGenerationRef.current !== sessionId
    ) {
      return;
    }

    setRootPathInput(selectedPath);
    await runScan(selectedPath);
  }, [isScanning, runScan, t]);

  const isRootPathDirty = useMemo(() => {
    if (scannedRootSnapshot === null) {
      return false;
    }
    return rootPathInput.trim() !== scannedRootSnapshot;
  }, [rootPathInput, scannedRootSnapshot]);

  const candidates = useMemo(() => {
    if (!scanResult) {
      return [];
    }
    return scanResult.candidates;
  }, [scanResult]);

  const selectableCandidates = useMemo(() => {
    return candidates.filter((candidate) => isScannedRuleSelectable(candidate));
  }, [candidates]);

  const selectedSelectableCandidates = useMemo(() => {
    return selectableCandidates.filter((candidate) =>
      selectedRelativePaths.has(candidate.relativePath),
    );
  }, [selectableCandidates, selectedRelativePaths]);

  const allSelectableSelected = useMemo(() => {
    if (selectableCandidates.length === 0) {
      return false;
    }
    return selectableCandidates.every((candidate) =>
      selectedRelativePaths.has(candidate.relativePath),
    );
  }, [selectableCandidates, selectedRelativePaths]);

  const toggleCandidate = useCallback(
    (candidate: ScannedProjectRuleCandidate) => {
      if (!isScannedRuleSelectable(candidate)) {
        return;
      }

      setSelectedRelativePaths((current) => {
        const next = new Set(current);
        if (next.has(candidate.relativePath)) {
          next.delete(candidate.relativePath);
        } else {
          next.add(candidate.relativePath);
        }
        return next;
      });
    },
    [],
  );

  const toggleSelectAll = useCallback(() => {
    if (selectableCandidates.length === 0) {
      return;
    }
    if (allSelectableSelected) {
      setSelectedRelativePaths(new Set());
      return;
    }
    setSelectedRelativePaths(
      new Set(selectableCandidates.map((candidate) => candidate.relativePath)),
    );
  }, [allSelectableSelected, selectableCandidates]);

  const handleImport = useCallback(async () => {
    if (
      isImportingRef.current ||
      isScanning ||
      isPickingFolderRef.current ||
      isRootPathDirty ||
      !scanResult ||
      selectedSelectableCandidates.length === 0
    ) {
      return;
    }

    const importApi = window.api?.rules?.importScannedProject;
    if (!importApi) {
      setImportError(
        t(
          "rules.projectScanErrorUnavailable",
          "Project rule scanning is only available in the desktop app.",
        ),
      );
      return;
    }

    const relativePaths = selectedSelectableCandidates.map(
      (candidate) => candidate.relativePath,
    );
    if (relativePaths.length === 0) {
      return;
    }

    const input: ImportScannedProjectRulesInput = {
      rootPath: scanResult.projectRootPath,
      relativePaths,
    };
    const trimmedProjectName = projectNameInput.trim();
    if (trimmedProjectName.length > 0) {
      input.projectName = trimmedProjectName;
    }

    const importSessionId = sessionGenerationRef.current;
    isImportingRef.current = true;
    setIsImporting(true);
    setImportError(null);

    try {
      const result = await importApi(input);

      // 即使弹窗在导入期间已关闭或卸载，仍必须强制刷新规则主库以保持侧栏与磁盘状态一致。
      if (result.imported.length > 0) {
        try {
          await useRulesStore.getState().loadFiles({ force: true });
        } catch {
          // 忽略刷新异常，避免覆盖已落盘的导入结果反馈。
        }
      }

      const isStillInSameOpenSession =
        mountedRef.current &&
        isOpenRef.current &&
        sessionGenerationRef.current === importSessionId;

      if (result.imported.length > 0 && isStillInSameOpenSession) {
        const firstImported = result.imported[0];
        if (firstImported) {
          try {
            await useRulesStore.getState().selectRule(firstImported.id);
          } catch {
            // 规则已入库，选中失败不影响导入成功提示。
          }
          if (onImported) {
            onImported(firstImported);
          }
        }
      }

      if (!isStillInSameOpenSession) {
        return;
      }

      setImportResult(result);
      setScanResult((current) => updateCandidatesAfterImport(current, result));
      setSelectedRelativePaths((current) => {
        const next = new Set(current);
        for (const importedItem of result.imported) {
          next.delete(importedItem.name);
        }
        for (const skippedItem of result.skipped) {
          next.delete(skippedItem.relativePath);
        }
        return next;
      });

      if (toast) {
        if (result.imported.length > 0) {
          toast.showToast(
            t("rules.projectScanImportSuccessToast", {
              count: result.imported.length,
              defaultValue: "Imported {{count}} project rule(s).",
            }),
            "success",
          );
        } else {
          toast.showToast(
            t("rules.projectScanImportSkippedOnlyToast", {
              skipped: result.skipped.length,
              defaultValue:
                "No new rules were imported; skipped {{skipped}} item(s).",
            }),
            "info",
          );
        }
      }
    } catch (error) {
      if (
        !mountedRef.current ||
        !isOpenRef.current ||
        sessionGenerationRef.current !== importSessionId
      ) {
        return;
      }

      const message = localizeProjectRuleScanError(
        error,
        t,
        "rules.projectScanErrorImportFailed",
        "Failed to import project rules. Please try again.",
      );
      setImportError(message);
      if (toast) {
        toast.showToast(message, "error");
      }
    } finally {
      isImportingRef.current = false;
      if (mountedRef.current) {
        setIsImporting(false);
      }
    }
  }, [
    isRootPathDirty,
    isScanning,
    onImported,
    projectNameInput,
    scanResult,
    selectedSelectableCandidates,
    t,
    toast,
  ]);

  return {
    rootPathInput,
    setRootPathInput,
    projectNameInput,
    setProjectNameInput,
    scannedRootSnapshot,
    isRootPathDirty,
    isPickingFolder,
    isScanning,
    scanResult,
    scanError,
    candidates,
    selectableCandidates,
    selectedRelativePaths,
    selectedSelectableCandidates,
    allSelectableSelected,
    isImporting,
    importResult,
    importError,
    runScan,
    handlePickFolder,
    toggleCandidate,
    toggleSelectAll,
    handleImport,
  };
}

export type RuleProjectScanController = ReturnType<
  typeof useRuleProjectScanController
>;
