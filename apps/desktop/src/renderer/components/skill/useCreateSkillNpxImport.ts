import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type {
  DiscoveredNpxSkillEntry,
  ImportNpxSkillsRequest,
  ImportNpxSkillsResult,
  NpxSkillConflictStrategy,
  ScanNpxSkillsRequest,
  ScanNpxSkillsResult,
} from "@prompthub/shared/types";
import { useSkillStore } from "../../stores/skill.store";
import { useToast } from "../ui/Toast";

function useSafeToast() {
  try {
    return useToast();
  } catch {
    return null;
  }
}

/**
 * 判断扫描出的单条 `npx skills` 记录在当前设置下是否允许被勾选导入。
 *
 * @param entry - 扫描发现的条目
 * @param includeRemote - 是否已开启远端拉取开关
 * @returns 允许勾选返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
export function isNpxSkillEntrySelectable(
  entry: DiscoveredNpxSkillEntry,
  includeRemote: boolean,
): boolean {
  if (entry.availability === "invalid") {
    return false;
  }
  if (entry.availability === "remote-only") {
    return includeRemote;
  }
  return true;
}

/**
 * 依据当前输入框构造发往主进程的扫描参数对象，过滤空白输入。
 *
 * @param projectDirInput - 项目目录输入值
 * @param lockPathInput - 锁文件路径输入值
 * @returns 清理后的扫描请求对象
 * @throws {never} 本函数不主动抛出异常
 */
export function buildNpxScanRequest(
  projectDirInput: string,
  lockPathInput: string,
): ScanNpxSkillsRequest {
  const request: ScanNpxSkillsRequest = {};
  const trimmedProjectDir = projectDirInput.trim();
  const trimmedLockPath = lockPathInput.trim();

  if (trimmedProjectDir.length > 0) {
    request.projectDir = trimmedProjectDir;
  }
  if (trimmedLockPath.length > 0) {
    request.lockPath = trimmedLockPath;
  }

  return request;
}

function getDefaultSelectedEntryIds(
  entries: readonly DiscoveredNpxSkillEntry[],
): Set<string> {
  const next = new Set<string>();
  for (const entry of entries) {
    if (entry.availability === "local" && entry.conflictStatus === "new") {
      next.add(entry.entryId);
    }
  }
  return next;
}

interface ScannedSourceSnapshot {
  projectDirInput: string;
  lockPathInput: string;
  request: ScanNpxSkillsRequest;
}

function extractImportEntryIds(
  entries: readonly DiscoveredNpxSkillEntry[],
): string[] {
  const seen = new Set<string>();
  const entryIds: string[] = [];
  for (const entry of entries) {
    const candidate = entry.entryId.trim();
    if (candidate.length === 0 || seen.has(candidate)) {
      continue;
    }
    seen.add(candidate);
    entryIds.push(candidate);
  }
  return entryIds;
}

function formatErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message.trim();
  }
  return fallback;
}

/**
 * 管理「从 `npx skills` 导入」面板的扫描、筛选勾选、冲突策略选择与增量导入全流程。
 *
 * 严格遵循 IPC 写前校验约束（零选中时不发空 `entryIds: []`）、扫描来源快照绑定、
 * 防重入锁定、异步请求代际隔离及卸载后主库同步刷新。
 *
 * @returns 面板渲染与交互所需的状态和回调集合
 * @throws {never} 所有异步异常在内部捕获并转为状态与 Toast 提示
 */
export function useCreateSkillNpxImport() {
  const { t } = useTranslation();
  const toast = useSafeToast();

  const [projectDirInput, setProjectDirInput] = useState("");
  const [lockPathInput, setLockPathInput] = useState("");
  const [lastScannedSnapshot, setLastScannedSnapshot] =
    useState<ScannedSourceSnapshot | null>(null);
  const [isScanning, setIsScanning] = useState(false);
  const [scanResult, setScanResult] = useState<ScanNpxSkillsResult | null>(null);
  const [scanError, setScanError] = useState<string | null>(null);
  const [selectedEntryIds, setSelectedEntryIds] = useState<Set<string>>(
    () => new Set(),
  );
  const [includeRemote, setIncludeRemoteState] = useState(false);
  const [strategy, setStrategy] = useState<NpxSkillConflictStrategy>("skip");
  const [isImporting, setIsImporting] = useState(false);
  const [importResult, setImportResult] =
    useState<ImportNpxSkillsResult | null>(null);
  const [importError, setImportError] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const scanRequestIdRef = useRef(0);
  const importingRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      scanRequestIdRef.current += 1;
    };
  }, []);

  const runScan = useCallback(
    async (overrideProjectDir?: string, overrideLockPath?: string) => {
      let nextProjectDir = projectDirInput;
      if (overrideProjectDir !== undefined) {
        nextProjectDir = overrideProjectDir;
      }
      let nextLockPath = lockPathInput;
      if (overrideLockPath !== undefined) {
        nextLockPath = overrideLockPath;
      }

      const scanApi = window.api?.skill?.scanNpxSkills;
      if (!scanApi) {
        setScanError(
          t(
            "skill.npxApiUnavailable",
            "npx skills import is only available in the desktop app.",
          ),
        );
        return;
      }

      scanRequestIdRef.current += 1;
      const requestId = scanRequestIdRef.current;
      setIsScanning(true);
      setScanError(null);
      setImportError(null);
      setImportResult(null);

      try {
        const request = buildNpxScanRequest(nextProjectDir, nextLockPath);
        const result = await scanApi(request);
        if (!mountedRef.current || scanRequestIdRef.current !== requestId) {
          return;
        }
        setScanResult(result);
        setLastScannedSnapshot({
          projectDirInput: nextProjectDir,
          lockPathInput: nextLockPath,
          request,
        });
        setSelectedEntryIds(getDefaultSelectedEntryIds(result.entries));
      } catch (error) {
        if (!mountedRef.current || scanRequestIdRef.current !== requestId) {
          return;
        }
        setScanResult(null);
        setLastScannedSnapshot(null);
        setSelectedEntryIds(new Set());
        setScanError(
          formatErrorMessage(
            error,
            t("skill.npxScanFailed", "Failed to scan npx skills lockfile."),
          ),
        );
      } finally {
        if (mountedRef.current && scanRequestIdRef.current === requestId) {
          setIsScanning(false);
        }
      }
    },
    [lockPathInput, projectDirInput, t],
  );

  useEffect(() => {
    void runScan("", "");
  }, []);

  const currentScanRequest = useMemo(
    () => buildNpxScanRequest(projectDirInput, lockPathInput),
    [lockPathInput, projectDirInput],
  );

  const isSourceInputDirty = useMemo(() => {
    if (!lastScannedSnapshot) {
      return false;
    }
    const scannedProjectDir = lastScannedSnapshot.request.projectDir ?? "";
    const scannedLockPath = lastScannedSnapshot.request.lockPath ?? "";
    const currentProjectDir = currentScanRequest.projectDir ?? "";
    const currentLockPath = currentScanRequest.lockPath ?? "";
    return (
      currentProjectDir !== scannedProjectDir ||
      currentLockPath !== scannedLockPath
    );
  }, [currentScanRequest, lastScannedSnapshot]);

  const entries = useMemo(() => {
    if (!scanResult) {
      return [];
    }
    return scanResult.entries;
  }, [scanResult]);

  const selectableEntries = useMemo(() => {
    return entries.filter((entry) =>
      isNpxSkillEntrySelectable(entry, includeRemote),
    );
  }, [entries, includeRemote]);

  const selectedSelectableEntries = useMemo(() => {
    return selectableEntries.filter((entry) =>
      selectedEntryIds.has(entry.entryId),
    );
  }, [selectableEntries, selectedEntryIds]);

  const allSelectableSelected = useMemo(() => {
    if (selectableEntries.length === 0) {
      return false;
    }
    return selectableEntries.every((entry) =>
      selectedEntryIds.has(entry.entryId),
    );
  }, [selectableEntries, selectedEntryIds]);

  const setIncludeRemote = useCallback(
    (enabled: boolean) => {
      setIncludeRemoteState(enabled);
      if (!enabled) {
        setSelectedEntryIds((current) => {
          const next = new Set<string>();
          for (const entry of entries) {
            if (
              current.has(entry.entryId) &&
              entry.availability !== "remote-only"
            ) {
              next.add(entry.entryId);
            }
          }
          return next;
        });
      }
    },
    [entries],
  );

  const toggleEntry = useCallback(
    (entry: DiscoveredNpxSkillEntry) => {
      if (!isNpxSkillEntrySelectable(entry, includeRemote)) {
        return;
      }
      setSelectedEntryIds((current) => {
        const next = new Set(current);
        if (next.has(entry.entryId)) {
          next.delete(entry.entryId);
        } else {
          next.add(entry.entryId);
        }
        return next;
      });
    },
    [includeRemote],
  );

  const toggleSelectAll = useCallback(() => {
    if (selectableEntries.length === 0) {
      return;
    }
    if (allSelectableSelected) {
      setSelectedEntryIds(new Set());
      return;
    }
    setSelectedEntryIds(
      new Set(selectableEntries.map((entry) => entry.entryId)),
    );
  }, [allSelectableSelected, selectableEntries]);

  const handlePickProjectDir = useCallback(async () => {
    const selected = await window.electron?.selectFolder?.();
    if (!selected || !mountedRef.current) {
      return;
    }
    setProjectDirInput(selected);
    await runScan(selected, lockPathInput);
  }, [lockPathInput, runScan]);

  const handlePickLockFile = useCallback(async () => {
    const selected = await window.electron?.selectMcpConfigFile?.();
    if (!selected || !mountedRef.current) {
      return;
    }
    setLockPathInput(selected);
    await runScan(projectDirInput, selected);
  }, [projectDirInput, runScan]);

  const handleImport = useCallback(async () => {
    if (
      importingRef.current ||
      isScanning ||
      isSourceInputDirty ||
      !lastScannedSnapshot ||
      selectedSelectableEntries.length === 0
    ) {
      return;
    }

    const importApi = window.api?.skill?.importNpxSkills;
    if (!importApi) {
      setImportError(
        t(
          "skill.npxApiUnavailable",
          "npx skills import is only available in the desktop app.",
        ),
      );
      return;
    }

    const entryIds = extractImportEntryIds(selectedSelectableEntries);
    if (entryIds.length === 0) {
      return;
    }

    importingRef.current = true;
    setIsImporting(true);
    setImportError(null);

    try {
      const request: ImportNpxSkillsRequest = {
        ...lastScannedSnapshot.request,
        strategy,
        entryIds,
        includeRemote,
      };
      const result = await importApi(request);
      const changedCount =
        result.summary.imported +
        result.summary.overwritten +
        result.summary.renamed;

      if (changedCount > 0) {
        try {
          await useSkillStore.getState().loadSkills();
        } catch {
          // 保持当前导入明细可见，不覆盖已完成的结果。
        }
      }

      if (!mountedRef.current) {
        return;
      }

      setImportResult(result);

      if (toast) {
        if (result.summary.failed === 0 && changedCount > 0) {
          toast.showToast(
            t("skill.npxImportSuccessToast", {
              count: changedCount,
              defaultValue: "Imported {{count}} skill(s) from npx skills.",
            }),
            "success",
          );
        } else if (result.summary.failed > 0) {
          toast.showToast(
            t("skill.npxImportPartialFailedToast", {
              failed: result.summary.failed,
              defaultValue:
                "Import finished with {{failed}} failed item(s). Check details below.",
            }),
            "error",
          );
        }
      }
    } catch (error) {
      if (!mountedRef.current) {
        return;
      }
      const message = formatErrorMessage(
        error,
        t("skill.npxImportFailed", "Failed to import skills from npx skills."),
      );
      setImportError(message);
      if (toast) {
        toast.showToast(message, "error");
      }
    } finally {
      importingRef.current = false;
      if (mountedRef.current) {
        setIsImporting(false);
      }
    }
  }, [
    includeRemote,
    isScanning,
    isSourceInputDirty,
    lastScannedSnapshot,
    selectedSelectableEntries,
    strategy,
    t,
    toast,
  ]);

  return {
    projectDirInput,
    setProjectDirInput,
    lockPathInput,
    setLockPathInput,
    isSourceInputDirty,
    isScanning,
    scanResult,
    scanError,
    entries,
    selectableEntries,
    selectedEntryIds,
    selectedSelectableEntries,
    allSelectableSelected,
    includeRemote,
    setIncludeRemote,
    strategy,
    setStrategy,
    isImporting,
    importResult,
    importError,
    runScan,
    toggleEntry,
    toggleSelectAll,
    handlePickProjectDir,
    handlePickLockFile,
    handleImport,
  };
}

export type CreateSkillNpxImportController = ReturnType<
  typeof useCreateSkillNpxImport
>;
