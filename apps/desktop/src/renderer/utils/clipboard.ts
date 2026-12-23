function copyTextWithTextarea(text: string): boolean {
  if (
    typeof document === "undefined" ||
    typeof document.execCommand !== "function" ||
    !document.body
  ) {
    return false;
  }

  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "true");
  textarea.style.position = "fixed";
  textarea.style.top = "0";
  textarea.style.left = "-9999px";
  textarea.style.width = "1px";
  textarea.style.height = "1px";
  textarea.style.opacity = "0";
  textarea.style.pointerEvents = "none";

  document.body.appendChild(textarea);
  textarea.focus();
  textarea.select();
  textarea.setSelectionRange(0, textarea.value.length);

  try {
    return document.execCommand("copy");
  } finally {
    textarea.remove();
  }
}

export async function copyTextToClipboard(text: string): Promise<void> {
  const clipboard = navigator.clipboard;
  const canUseClipboardApi =
    clipboard &&
    typeof clipboard.writeText === "function" &&
    globalThis.isSecureContext !== false;
  let clipboardError: unknown;

  if (canUseClipboardApi) {
    try {
      await clipboard.writeText(text);
      return;
    } catch (error) {
      clipboardError = error;
    }
  }

  if (copyTextWithTextarea(text)) {
    return;
  }

  if (clipboardError instanceof Error) {
    throw new Error(`Clipboard copy failed: ${clipboardError.message}`);
  }
  throw new Error("Clipboard copy failed: clipboard API is unavailable");
}

/**
 * 读取系统剪贴板中的纯文本内容，供 `{{CLIPBOARD}}` 动态变量自动填充使用。
 *
 * 在 Electron 桌面环境优先走主进程 `clipboard.readText()` IPC，避免渲染进程失焦或浏览器权限限制；
 * 在自托管 Web 或单测环境回退到 `navigator.clipboard.readText()`；不可用或读取失败时安全返回空串 `""`。
 *
 * @returns 当前剪贴板纯文本；不可用或失败时返回 `""`
 * @throws {never} 本函数内部吞并平台权限与不可用异常并安全回退为空串
 */
export async function readTextFromClipboard(): Promise<string> {
  let electronReadClipboard: (() => Promise<string>) | undefined;
  if (typeof window !== "undefined") {
    electronReadClipboard = window.electron?.readClipboardText;
  }
  if (typeof electronReadClipboard === "function") {
    try {
      const text = await electronReadClipboard();
      if (typeof text === "string") {
        return text;
      }
      return "";
    } catch {
      // 主进程读取异常时回退到浏览器 Clipboard API
    }
  }

  let browserClipboard: Clipboard | undefined;
  if (typeof navigator !== "undefined") {
    browserClipboard = navigator.clipboard;
  }
  const canUseBrowserClipboardRead =
    Boolean(browserClipboard) &&
    typeof browserClipboard?.readText === "function" &&
    globalThis.isSecureContext !== false;
  if (!canUseBrowserClipboardRead || !browserClipboard) {
    return "";
  }

  try {
    const text = await browserClipboard.readText();
    if (typeof text === "string") {
      return text;
    }
    return "";
  } catch {
    return "";
  }
}
