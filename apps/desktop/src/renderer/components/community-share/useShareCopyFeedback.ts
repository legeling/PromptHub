import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { copyTextToClipboard } from "../../utils/clipboard";
import { useToast } from "../ui/Toast";
import { COMMUNITY_SHARE_COPY_FEEDBACK_MS } from "./community-share-utils";

/**
 * 统一的剪贴板复制反馈 Hook：自动处理定时复位、卸载清理与复制失败 Toast 兜底。
 *
 * @returns {{ copiedKey: string | null; copyText: (key: string, value: string) => Promise<boolean> }} 当前已复制键与复制函数
 * @throws {never} 复制失败在内部转为 Toast 提示
 */
export function useShareCopyFeedback(): {
  copiedKey: string | null;
  copyText: (key: string, value: string) => Promise<boolean>;
} {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
    };
  }, []);

  const copyText = useCallback(
    async (key: string, value: string): Promise<boolean> => {
      try {
        await copyTextToClipboard(value);
        setCopiedKey(key);
        if (timerRef.current !== null) {
          window.clearTimeout(timerRef.current);
        }
        timerRef.current = window.setTimeout(() => {
          setCopiedKey(null);
        }, COMMUNITY_SHARE_COPY_FEEDBACK_MS);
        return true;
      } catch {
        showToast(
          t("communityShare.copyFailed", {
            defaultValue: "Could not copy to clipboard.",
          }),
          "error",
        );
        return false;
      }
    },
    [showToast, t],
  );

  return {
    copiedKey,
    copyText,
  };
}
