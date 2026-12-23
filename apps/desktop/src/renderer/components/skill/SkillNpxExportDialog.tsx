import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  AlertTriangleIcon,
  CheckIcon,
  CopyIcon,
  DownloadIcon,
  FolderOpenIcon,
  LoaderIcon,
} from "lucide-react";
import type {
  ExportNpxSkillsLockRequest,
  ExportNpxSkillsLockResult,
} from "@prompthub/shared/types";
import { Button } from "../ui/Button";
import { requestConfirmation } from "../ui/confirmation";
import { Modal } from "../ui/Modal";
import { useToast } from "../ui/Toast";

interface SkillNpxExportDialogProps {
  isOpen: boolean;
  onClose: () => void;
  selectedSkillIds?: string[];
  totalSkillCount: number;
}

const DEFAULT_LOCK_FILENAME = "skills-lock.json";
const COPY_FEEDBACK_MS = 2000;

function useSafeToast() {
  try {
    return useToast();
  } catch {
    return null;
  }
}

function buildSelectedIdsKey(selectedSkillIds?: string[]): string {
  if (!selectedSkillIds || selectedSkillIds.length === 0) {
    return "";
  }
  const filtered = selectedSkillIds.filter((id) => id.trim().length > 0);
  if (filtered.length === 0) {
    return "";
  }
  return JSON.stringify(filtered);
}

function parseSelectedIdsKey(key: string): string[] | undefined {
  if (key.length === 0) {
    return undefined;
  }
  const parsed: unknown = JSON.parse(key);
  if (!Array.isArray(parsed)) {
    return undefined;
  }
  const ids = parsed.filter(
    (item): item is string => typeof item === "string",
  );
  if (ids.length === 0) {
    return undefined;
  }
  return ids;
}

function buildExportFilter(
  selectedSkillIds?: string[],
): Pick<ExportNpxSkillsLockRequest, "skillIds"> {
  if (selectedSkillIds && selectedSkillIds.length > 0) {
    return { skillIds: selectedSkillIds };
  }
  return {};
}

function isOutputExistsError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  const message = error.message;
  return (
    message.includes("OUTPUT_EXISTS") ||
    message.toLowerCase().includes("already exists")
  );
}

/**
 * 将用户选定的目标目录与 `skills-lock.json` 文件名拼接为完整路径。
 *
 * 严禁对目录名调用 `.trim()`，仅安全剥离末尾路径分隔符（保留根路径 `/` 与 Windows 盘符根如 `C:\`），
 * 确保目录名中的真实末尾空格不被误裁。
 *
 * @param directory - 系统目录选择器返回的目录路径
 * @returns 拼接后的完整锁文件路径
 * @throws {never} 本函数不主动抛出异常
 */
export function joinLockfilePath(directory: string): string {
  if (directory.length === 0) {
    return DEFAULT_LOCK_FILENAME;
  }
  const useBackslash = directory.includes("\\") && !directory.includes("/");
  let separator = "/";
  if (useBackslash) {
    separator = "\\";
  }
  if (/^[\\/]+$/.test(directory)) {
    return `${separator}${DEFAULT_LOCK_FILENAME}`;
  }
  if (/^[a-zA-Z]:[\\/]+$/.test(directory)) {
    return `${directory.slice(0, 2)}${separator}${DEFAULT_LOCK_FILENAME}`;
  }
  const normalized = directory.replace(/[\\/]+$/, "");
  return `${normalized}${separator}${DEFAULT_LOCK_FILENAME}`;
}

function extractErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message.trim();
  }
  return fallback;
}

/**
 * 反向导出 `skills-lock.json` 预览与保存对话框。
 *
 * 按需通过 `React.lazy` 挂载：常规模式省略过滤字段导出全部托管 Skill，
 * 批量选择模式传入非空 `skillIds` 导出勾选子集；支持一键复制 JSON 与安全保存到文件
 * （含目录选择取消静默、已存在覆盖确认与失败提示）。
 *
 * @param props - 弹窗开关、目标选中集合与总 Skill 数量
 * @returns 导出预览对话框节点
 * @throws {never} 本组件不主动抛出异常
 */
export function SkillNpxExportDialog({
  isOpen,
  onClose,
  selectedSkillIds,
  totalSkillCount,
}: SkillNpxExportDialogProps) {
  const { t } = useTranslation();
  const toast = useSafeToast();

  const [isLoading, setIsLoading] = useState(false);
  const [result, setResult] = useState<ExportNpxSkillsLockResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [outputPathInput, setOutputPathInput] = useState("");
  const [savedPath, setSavedPath] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [copied, setCopied] = useState(false);

  const mountedRef = useRef(true);
  const translateRef = useRef(t);
  const requestIdRef = useRef(0);
  const dialogSessionRef = useRef(0);
  const activeSaveSessionRef = useRef<number | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    translateRef.current = t;
  }, [t]);

  const selectedIdsKey = buildSelectedIdsKey(selectedSkillIds);
  const normalizedSelectedIds = useMemo(
    () => parseSelectedIdsKey(selectedIdsKey),
    [selectedIdsKey],
  );

  const isBatchScope = Boolean(
    normalizedSelectedIds && normalizedSelectedIds.length > 0,
  );
  const isEmptyLibrary = !isBatchScope && totalSkillCount === 0;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      requestIdRef.current += 1;
      dialogSessionRef.current += 1;
      activeSaveSessionRef.current = null;
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    dialogSessionRef.current += 1;
    activeSaveSessionRef.current = null;
    setIsSaving(false);

    if (!isOpen) {
      requestIdRef.current += 1;
      setError(null);
      setSavedPath(null);
      setCopied(false);
      return;
    }

    setSavedPath(null);
    setCopied(false);
    setError(null);

    if (isEmptyLibrary) {
      setResult(null);
      setIsLoading(false);
      return;
    }

    const exportApi = window.api?.skill?.exportNpxSkillsLock;
    if (!exportApi) {
      setResult(null);
      setError(
        translateRef.current(
          "skill.npxExportApiUnavailable",
          "Exporting skills-lock.json is only available in the desktop app.",
        ),
      );
      return;
    }

    requestIdRef.current += 1;
    const currentRequestId = requestIdRef.current;
    setIsLoading(true);
    setResult(null);

    const request = buildExportFilter(normalizedSelectedIds);
    void exportApi(request)
      .then((preview) => {
        if (!mountedRef.current || requestIdRef.current !== currentRequestId) {
          return;
        }
        setResult(preview);
      })
      .catch((loadError: unknown) => {
        if (!mountedRef.current || requestIdRef.current !== currentRequestId) {
          return;
        }
        setError(
          extractErrorMessage(
            loadError,
            translateRef.current(
              "skill.npxExportFailed",
              "Failed to generate skills-lock.json preview.",
            ),
          ),
        );
      })
      .finally(() => {
        if (mountedRef.current && requestIdRef.current === currentRequestId) {
          setIsLoading(false);
        }
      });
  }, [isEmptyLibrary, isOpen, normalizedSelectedIds]);

  const handleCopyJson = useCallback(async () => {
    if (!result || !result.json) {
      return;
    }
    try {
      await navigator.clipboard.writeText(result.json);
      if (!mountedRef.current) {
        return;
      }
      setCopied(true);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        if (mountedRef.current) {
          setCopied(false);
        }
      }, COPY_FEEDBACK_MS);
      if (toast) {
        toast.showToast(
          t("skill.npxExportCopied", "Copied skills-lock.json to clipboard."),
          "success",
        );
      }
    } catch {
      if (!mountedRef.current || !toast) {
        return;
      }
      toast.showToast(
        t("skill.npxExportCopyFailed", "Failed to copy JSON to clipboard."),
        "error",
      );
    }
  }, [result, t, toast]);

  const handlePickOutputFolder = useCallback(async () => {
    if (activeSaveSessionRef.current === dialogSessionRef.current) {
      return;
    }
    const currentSession = dialogSessionRef.current;
    try {
      const selected = await window.electron?.selectFolder?.();
      if (
        !selected ||
        !mountedRef.current ||
        dialogSessionRef.current !== currentSession
      ) {
        return;
      }
      setOutputPathInput(joinLockfilePath(selected));
    } catch (pickError) {
      if (
        !mountedRef.current ||
        dialogSessionRef.current !== currentSession
      ) {
        return;
      }
      const message = extractErrorMessage(
        pickError,
        t("skill.npxExportSaveFailed", "Failed to save skills-lock.json."),
      );
      setError(message);
      if (toast) {
        toast.showToast(message, "error");
      }
    }
  }, [t, toast]);

  const handleSaveToFile = useCallback(async () => {
    const currentSession = dialogSessionRef.current;
    if (activeSaveSessionRef.current === currentSession || !result) {
      return;
    }

    const exportApi = window.api?.skill?.exportNpxSkillsLock;
    if (!exportApi) {
      return;
    }

    activeSaveSessionRef.current = currentSession;
    setIsSaving(true);
    setError(null);

    try {
      let targetPath = outputPathInput.trim();
      if (targetPath.length === 0) {
        const selectedFolder = await window.electron?.selectFolder?.();
        if (
          !selectedFolder ||
          !mountedRef.current ||
          dialogSessionRef.current !== currentSession
        ) {
          return;
        }
        targetPath = joinLockfilePath(selectedFolder);
        setOutputPathInput(targetPath);
      }

      const filter = buildExportFilter(normalizedSelectedIds);
      let written: ExportNpxSkillsLockResult;
      try {
        written = await exportApi({
          ...filter,
          outputPath: targetPath,
          overwrite: false,
        });
      } catch (firstError) {
        if (!isOutputExistsError(firstError)) {
          throw firstError;
        }
        if (
          !mountedRef.current ||
          dialogSessionRef.current !== currentSession
        ) {
          return;
        }
        const confirmed = await requestConfirmation({
          title: t("skill.npxExportOverwriteTitle", "Overwrite existing file?"),
          message: t("skill.npxExportOverwriteMessage", {
            path: targetPath,
            defaultValue:
              "{{path}} already exists. Do you want to overwrite it?",
          }),
          confirmText: t("skill.npxExportOverwriteConfirm", "Overwrite"),
        });
        if (
          !confirmed ||
          !mountedRef.current ||
          dialogSessionRef.current !== currentSession
        ) {
          return;
        }
        written = await exportApi({
          ...filter,
          outputPath: targetPath,
          overwrite: true,
        });
      }

      if (
        !mountedRef.current ||
        dialogSessionRef.current !== currentSession
      ) {
        return;
      }
      setResult(written);
      const finalPath = written.outputPath || targetPath;
      setSavedPath(finalPath);
      if (toast) {
        toast.showToast(
          t("skill.npxExportSavedToast", {
            path: finalPath,
            defaultValue: "Saved skills-lock.json to {{path}}",
          }),
          "success",
        );
      }
    } catch (saveError) {
      if (
        !mountedRef.current ||
        dialogSessionRef.current !== currentSession
      ) {
        return;
      }
      const message = extractErrorMessage(
        saveError,
        t("skill.npxExportSaveFailed", "Failed to save skills-lock.json."),
      );
      setError(message);
      if (toast) {
        toast.showToast(message, "error");
      }
    } finally {
      if (activeSaveSessionRef.current === currentSession) {
        activeSaveSessionRef.current = null;
      }
      if (mountedRef.current && dialogSessionRef.current === currentSession) {
        setIsSaving(false);
      }
    }
  }, [normalizedSelectedIds, outputPathInput, result, t, toast]);

  let subtitle = t(
    "skill.npxExportSubtitleAll",
    "Generate a standard skills-lock.json manifest for all managed skills.",
  );
  if (isBatchScope && normalizedSelectedIds) {
    subtitle = t("skill.npxExportSubtitleSelected", {
      count: normalizedSelectedIds.length,
      defaultValue:
        "Generate a standard skills-lock.json manifest for {{count}} selected skill(s).",
    });
  }

  let copyLabel = t("skill.npxExportCopyButton", "Copy JSON");
  if (copied) {
    copyLabel = t("common.copied", "Copied");
  }

  let saveLabel = t("skill.npxExportSaveButton", "Save to File");
  if (isSaving) {
    saveLabel = t("common.saving", "Saving...");
  }

  const footer = (
    <div className="flex w-full flex-wrap items-center justify-between gap-2">
      <Button variant="secondary" size="sm" onClick={onClose}>
        {t("common.close", "Close")}
      </Button>
      <div className="flex items-center gap-2">
        <Button
          variant="secondary"
          size="sm"
          disabled={!result || isLoading || isEmptyLibrary}
          onClick={() => void handleCopyJson()}
        >
          {copied && <CheckIcon aria-hidden="true" className="h-3.5 w-3.5" />}
          {!copied && <CopyIcon aria-hidden="true" className="h-3.5 w-3.5" />}
          <span>{copyLabel}</span>
        </Button>
        <Button
          variant="primary"
          size="sm"
          disabled={!result || isLoading || isSaving || isEmptyLibrary}
          onClick={() => void handleSaveToFile()}
        >
          {isSaving && (
            <LoaderIcon aria-hidden="true" className="h-3.5 w-3.5 animate-spin" />
          )}
          {!isSaving && (
            <DownloadIcon aria-hidden="true" className="h-3.5 w-3.5" />
          )}
          <span>{saveLabel}</span>
        </Button>
      </div>
    </div>
  );

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title={t("skill.npxExportTitle", "Export skills-lock.json")}
      subtitle={subtitle}
      size="xl"
      footer={footer}
    >
      <div className="space-y-3">
        {isEmptyLibrary && (
          <div className="rounded-xl border border-border bg-muted/40 px-4 py-8 text-center text-sm text-muted-foreground">
            {t(
              "skill.npxExportEmptyLibrary",
              "No managed skills available to export yet.",
            )}
          </div>
        )}

        {isLoading && (
          <div className="flex items-center justify-center gap-2 rounded-xl border border-border bg-muted/30 py-8 text-sm text-muted-foreground">
            <LoaderIcon aria-hidden="true" className="h-4 w-4 animate-spin" />
            <span>
              {t("skill.npxExportLoading", "Generating skills-lock.json...")}
            </span>
          </div>
        )}

        {error && (
          <div
            role="alert"
            className="rounded-xl border border-destructive/25 bg-destructive/10 px-3 py-2 text-xs text-destructive"
          >
            {error}
          </div>
        )}

        {savedPath && (
          <div className="rounded-xl border border-primary/25 bg-primary/10 px-3 py-2 text-xs text-primary">
            {t("skill.npxExportSavedInline", {
              path: savedPath,
              defaultValue: "Saved to {{path}}",
            })}
          </div>
        )}

        {!isEmptyLibrary && !isLoading && result && (
          <>
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
              <span>
                {t("skill.npxExportStats", {
                  exported: result.exportedCount,
                  skipped: result.skippedSkills.length,
                  defaultValue:
                    "Ready to export {{exported}} skill(s), {{skipped}} skipped.",
                })}
              </span>
              <span className="font-mono text-[11px] text-foreground">
                v{result.document.version}
              </span>
            </div>

            <div className="flex items-center gap-2">
              <input
                type="text"
                value={outputPathInput}
                onChange={(event) => setOutputPathInput(event.target.value)}
                aria-label={t(
                  "skill.npxExportOutputPathLabel",
                  "Target file path (optional)",
                )}
                placeholder={t(
                  "skill.npxExportOutputPathPlaceholder",
                  "Leave empty to choose a folder when saving",
                )}
                className="h-9 min-w-0 flex-1 rounded-lg border border-border bg-background px-2.5 text-xs text-foreground outline-none transition-colors focus:border-primary/50 focus:ring-2 focus:ring-primary/20"
              />
              <Button
                variant="secondary"
                size="sm"
                disabled={isSaving}
                onClick={() => void handlePickOutputFolder()}
                aria-label={t("skill.npxExportChooseFolder", "Choose folder")}
              >
                <FolderOpenIcon aria-hidden="true" className="h-3.5 w-3.5" />
                <span>{t("skill.npxPickFolderShort", "Folder")}</span>
              </Button>
            </div>

            {result.skippedSkills.length > 0 && (
              <div className="space-y-1.5 rounded-xl border border-border bg-muted/40 p-3">
                <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                  <AlertTriangleIcon
                    aria-hidden="true"
                    className="h-3.5 w-3.5 text-amber-600 dark:text-amber-400"
                  />
                  <span>
                    {t("skill.npxExportSkippedTitle", {
                      count: result.skippedSkills.length,
                      defaultValue: "Skipped skills ({{count}})",
                    })}
                  </span>
                </div>
                <ul className="max-h-28 space-y-1 overflow-y-auto text-xs text-muted-foreground">
                  {result.skippedSkills.map((item) => (
                    <li key={item.id} className="flex flex-wrap gap-1.5">
                      <span className="font-medium text-foreground">
                        {item.name}
                      </span>
                      <span>{item.reason}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            <pre
              data-testid="npx-export-json-preview"
              className="max-h-72 overflow-auto rounded-xl border border-border bg-card p-3 font-mono text-xs leading-relaxed text-foreground"
            >
              {result.json}
            </pre>
          </>
        )}
      </div>
    </Modal>
  );
}
