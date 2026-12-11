import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { useToast } from "../components/ui/Toast";
import { exportPromptImage } from "../utils/export-prompt-image";

const DOWNLOAD_SUCCESS_KEY = "prompt.downloadImageSuccess";
const DOWNLOAD_SUCCESS_DEFAULT = "Image saved";
const DOWNLOAD_FAILED_KEY = "prompt.downloadImageFailed";
const DOWNLOAD_FAILED_DEFAULT = "Failed to download image. Please try again.";

export interface ExportPromptImageParams {
  source: string;
  suggestedNamePrefix?: string;
  index?: number;
  total?: number;
}

export interface UsePromptImageExportResult {
  isExporting: boolean;
  exportImage: (params: ExportPromptImageParams) => Promise<void>;
}

/**
 * 按图片前缀与画廊位置生成单张原图导出建议文件名：
 * - 前缀为空或纯空白时返回 `undefined`，交由底层 `exportPromptImage` 自动兜底；
 * - 多图画廊（`total > 1`）自动追加 1-based 序号 `${prefix}-${index + 1}`；
 * - 单图直接使用清理后的 `${prefix}`。
 *
 * @param suggestedNamePrefix - Prompt 标题等可选建议前缀
 * @param index - 当前图片在画廊中的 0-based 下标
 * @param total - 画廊图片总数
 * @returns 组合后的建议文件名或 `undefined`
 * @throws {never} 本函数不主动抛出异常
 */
export function buildPromptImageExportName(
  suggestedNamePrefix: string | undefined,
  index: number,
  total: number,
): string | undefined {
  if (typeof suggestedNamePrefix !== "string") {
    return undefined;
  }

  const trimmedPrefix = suggestedNamePrefix.trim();
  if (trimmedPrefix.length === 0) {
    return undefined;
  }

  if (total > 1) {
    return `${trimmedPrefix}-${index + 1}`;
  }

  return trimmedPrefix;
}

/**
 * 安全读取既有 `useToast` 上下文：
 * - 复用 `useToast` 以保持与全仓仅 mock `useToast` 的测试替身 100% 兼容；
 * - `useToast` 内部先无条件调用 `useContext` 再按需抛错，Hook 调用顺序恒定；
 * - 无 `ToastProvider` 包裹时捕获异常并返回 `null`，静默跳过 Toast 提示。
 *
 * @returns 可用的 Toast 上下文；无 Provider 时返回 `null`
 * @throws {never} 本函数不主动抛出异常
 */
function useSafeToast(): ReturnType<typeof useToast> | null {
  try {
    return useToast();
  } catch {
    return null;
  }
}

/**
 * 封装 Prompt 图片单张原图下载的公共交互逻辑：
 * - 同步互斥防重入，避免双击或快速连点触发重复保存弹窗；
 * - 自动按画廊序号生成建议文件名；
 * - 用户取消保存框（`result.canceled === true`）静默结束，绝不弹成功或失败提示；
 * - 组件卸载后再返回的异步结果静默忽略，避免弹出旧图提示或产生游离定时器；
 * - 导出失败或底层抛出意外异常时统一提示本地化友好文案，不向界面裸露底层英文异常细节。
 *
 * @returns 当前导出中状态与触发下载函数
 * @throws {never} 底层导出异常均收敛为错误 Toast 提示，不向上抛出
 */
export function usePromptImageExport(): UsePromptImageExportResult {
  const { t } = useTranslation();
  const toast = useSafeToast();
  const [isExporting, setIsExporting] = useState(false);
  const exportingRef = useRef(false);
  const isMountedRef = useRef(true);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const exportImage = useCallback(
    async ({
      source,
      suggestedNamePrefix,
      index = 0,
      total = 1,
    }: ExportPromptImageParams): Promise<void> => {
      if (exportingRef.current) {
        return;
      }

      const trimmedSource = source.trim();
      if (trimmedSource.length === 0) {
        return;
      }

      const suggestedName = buildPromptImageExportName(
        suggestedNamePrefix,
        index,
        total,
      );

      exportingRef.current = true;
      setIsExporting(true);

      try {
        const result = await exportPromptImage({
          source: trimmedSource,
          suggestedName,
        });

        // 组件已卸载（如关闭弹窗或切换 Prompt）时静默忽略迟到结果，避免旧提示或游离定时器。
        if (!isMountedRef.current) {
          return;
        }

        if (result.canceled) {
          return;
        }

        if (typeof result.error === "string" && result.error.length > 0) {
          toast?.showToast(
            t(DOWNLOAD_FAILED_KEY, DOWNLOAD_FAILED_DEFAULT),
            "error",
          );
          return;
        }

        toast?.showToast(
          t(DOWNLOAD_SUCCESS_KEY, DOWNLOAD_SUCCESS_DEFAULT),
          "success",
        );
      } catch {
        if (isMountedRef.current) {
          toast?.showToast(
            t(DOWNLOAD_FAILED_KEY, DOWNLOAD_FAILED_DEFAULT),
            "error",
          );
        }
      } finally {
        exportingRef.current = false;
        if (isMountedRef.current) {
          setIsExporting(false);
        }
      }
    },
    [t, toast],
  );

  return {
    isExporting,
    exportImage,
  };
}
