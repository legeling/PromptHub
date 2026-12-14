import { ReactNode, useEffect, useId, useRef } from 'react';
import { createPortal } from 'react-dom';
import { AlertTriangleIcon, Loader2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';

export type ConfirmDialogSize = 'sm' | 'md' | 'lg';

const DIALOG_SIZE_CLASS_MAP: Record<ConfirmDialogSize, string> = {
  sm: 'max-w-sm',
  md: 'max-w-md',
  lg: 'max-w-lg',
};

const CONFIRM_BUTTON_VARIANT_CLASS_MAP: Record<'default' | 'destructive', string> = {
  default: 'bg-primary hover:bg-primary/90',
  destructive: 'bg-red-600 hover:bg-red-700',
};

interface ConfirmDialogProps {
  isOpen: boolean;
  onClose: () => void;
  onConfirm: () => void;
  title?: string;
  message: string | ReactNode;
  confirmText?: string;
  cancelText?: string;
  variant?: 'default' | 'destructive';
  size?: ConfirmDialogSize;
  messageAlign?: 'center' | 'left';
  isLoading?: boolean;
  confirmDisabled?: boolean;
}

function cycleDialogFocus(dialog: HTMLElement | null, backwards: boolean): void {
  if (!dialog) return;
  const controls = Array.from(dialog.querySelectorAll<HTMLElement>(
    'button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), a[href], [tabindex="0"]',
  )).filter((control) => !control.closest('[hidden], [aria-hidden="true"]'));
  const index = controls.findIndex((control) => control === document.activeElement);
  const next = index < 0 ? (backwards ? controls.length - 1 : 0)
    : (index + (backwards ? -1 : 1) + controls.length) % controls.length;
  controls[next]?.focus();
}

/**
 * 通用确认对话框组件，支持常规与危险操作确认，按钮按文案内容自适应排版并在窄屏自动折行。
 *
 * @param props 对话框展示与回调参数
 * @returns 渲染到 document.body 的 Portal 节点；未打开时返回 null
 * @throws 无主动抛出异常
 */
export function ConfirmDialog({
  isOpen,
  onClose,
  onConfirm,
  title,
  message,
  confirmText,
  cancelText,
  variant = 'default',
  size = 'sm',
  messageAlign = 'center',
  isLoading = false,
  confirmDisabled = false,
}: ConfirmDialogProps) {
  const { t } = useTranslation();
  const confirmLabel = confirmText ?? t('common.confirm');
  const cancelLabel = cancelText ?? t('common.cancel');
  const dialogSizeClassName = DIALOG_SIZE_CLASS_MAP[size];
  const confirmVariantClassName = CONFIRM_BUTTON_VARIANT_CLASS_MAP[variant];
  const confirmButtonRef = useRef<HTMLButtonElement>(null);
  const cancelButtonRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const titleId = useId();
  const messageId = useId();

  useEffect(() => {
    if (!isOpen) return;

    previousFocusRef.current =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;

    // Focus on cancel button to prevent accidental operations
    // 聚焦到取消按钮，防止误操作
    const timer = setTimeout(() => {
      cancelButtonRef.current?.focus();
    }, 50);

    return () => {
      clearTimeout(timer);

      const previousFocus = previousFocusRef.current;
      const dialog = dialogRef.current;
      const activeElement = document.activeElement;
      const focusIsInsideDialog =
        activeElement instanceof Node && dialog?.contains(activeElement);

      if (
        previousFocus?.isConnected &&
        (!dialog || activeElement === document.body || focusIsInsideDialog)
      ) {
        previousFocus.focus({ preventScroll: true });
      }

      previousFocusRef.current = null;
    };
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      const dialogs = document.querySelectorAll('[role="alertdialog"]');
      if (dialogs[dialogs.length - 1] !== dialogRef.current) return;
      if (!['Escape', 'Enter', 'Tab'].includes(e.key)) return;
      e.stopImmediatePropagation();
      if (isLoading) { e.preventDefault(); return; }
      const active = document.activeElement;
      if (e.key === 'Enter' && active instanceof HTMLElement &&
        dialogRef.current?.contains(active) &&
        active !== confirmButtonRef.current && active !== cancelButtonRef.current) return;
      e.preventDefault();
      if (e.key === 'Escape') {
        onClose();
      } else if (e.key === 'Enter') {
        if (document.activeElement === cancelButtonRef.current) onClose();
        else if (!confirmDisabled) onConfirm();
      } else {
        cycleDialogFocus(dialogRef.current, e.shiftKey);
      }
    };

    document.addEventListener('keydown', handleKeyDown, true);
    return () => document.removeEventListener('keydown', handleKeyDown, true);
  }, [isOpen, isLoading, confirmDisabled, onClose, onConfirm]);

  if (!isOpen) return null;

  const content = (
    <div className="fixed inset-0 z-[99999] flex items-center justify-center p-4">
      {/* Background mask */}
      {/* 背景遮罩 */}
      <div
        data-testid="confirm-dialog-backdrop"
        role="presentation"
        aria-hidden="true"
        className="absolute inset-0 bg-background/60 backdrop-blur-sm"
        onClick={() => { if (!isLoading) onClose(); }}
      />

      {/* Dialog */}
      {/* 对话框 */}
      <div
        ref={dialogRef}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={title ? titleId : undefined}
        aria-label={title ? undefined : confirmLabel}
        aria-describedby={messageId}
        className={`relative app-wallpaper-panel-strong rounded-xl shadow-2xl border border-border w-full ${dialogSizeClassName} max-h-[85vh] flex flex-col p-6 animate-in fade-in zoom-in-95 duration-base`}
      >
        {/* Icon */}
        {/* 图标 */}
        {variant === 'destructive' && (
          <div className="flex justify-center mb-4 shrink-0">
            <div className="w-12 h-12 rounded-full bg-red-100 dark:bg-red-900/30 flex items-center justify-center">
              <AlertTriangleIcon aria-hidden="true" className="w-6 h-6 text-red-600 dark:text-red-400" />
            </div>
          </div>
        )}

        {/* Title */}
        {/* 标题 */}
        {title && (
          <h3 id={titleId} className="text-lg font-semibold text-center mb-2 shrink-0">{title}</h3>
        )}

        {/* Message */}
        {/* 消息 */}
        <div
          id={messageId}
          className={`min-h-0 flex-1 overflow-y-auto text-sm text-muted-foreground ${messageAlign === 'left' ? 'text-left' : 'text-center'} whitespace-pre-line break-words mb-6`}
        >
          {message}
        </div>

        {/* Buttons */}
        {/* 按钮 */}
        <div className="flex flex-wrap gap-3 shrink-0">
          <button
            type="button"
            ref={cancelButtonRef}
            onClick={onClose}
            disabled={isLoading}
            className="grow min-h-10 px-4 py-2 rounded-lg border border-border app-wallpaper-surface hover:bg-accent transition-colors text-sm font-medium leading-snug text-center whitespace-nowrap disabled:opacity-50"
          >
            {cancelLabel}
          </button>
          <button
            type="button"
            ref={confirmButtonRef}
            onClick={onConfirm}
            disabled={isLoading || confirmDisabled}
            className={`grow min-h-10 min-w-0 max-w-full px-4 py-2 rounded-lg text-white text-sm font-medium leading-snug text-center break-words transition-colors disabled:opacity-60 flex items-center justify-center gap-2 ${confirmVariantClassName}`}
          >
            {isLoading && <Loader2 aria-hidden="true" className="w-4 h-4 animate-spin shrink-0" />}
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );

  return createPortal(content, document.body);
}
