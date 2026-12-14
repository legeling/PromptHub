import { useEffect, type ReactElement } from "react";
import { useTranslation } from "react-i18next";
import { ConfirmDialog } from "./ConfirmDialog";
import { settleConfirmation, useConfirmationState } from "./confirmation";

export function ConfirmationHost(): ReactElement | null {
  const { t } = useTranslation();
  const pending = useConfirmationState((state) => state.pending);
  useEffect(() => () => settleConfirmation(false), []);
  if (!pending) return null;
  return (
    <ConfirmDialog
      isOpen
      title={pending.title}
      message={pending.message}
      variant={pending.variant}
      size={pending.size}
      messageAlign={pending.messageAlign}
      confirmText={pending.confirmText ?? t("common.confirm")}
      cancelText={pending.cancelText ?? t("common.cancel")}
      onConfirm={() => settleConfirmation(true)}
      onClose={() => settleConfirmation(false)}
    />
  );
}
