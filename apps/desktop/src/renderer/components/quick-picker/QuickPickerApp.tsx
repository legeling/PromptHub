import { useTranslation } from "react-i18next";
import { SearchIcon, XIcon } from "lucide-react";
import { QuickPickerBrowseView } from "./QuickPickerBrowseView";
import { QuickPickerInlineFill } from "./QuickPickerInlineFill";
import { useQuickPickerController } from "./useQuickPickerController";
import styles from "./QuickPicker.module.css";

/**
 * 独立轻量悬浮快速呼出面板（Quick Picker）根组件。
 *
 * 挂载于 `?window=quick-picker` 独立分包入口，与主工作区壳层完全解耦，
 * 提供 2 秒纯键盘搜索/预览/直出复制与窗内轻量变量填槽体验。
 *
 * @returns Quick Picker 根界面
 * @throws {never} 交互异常由控制器内部收敛展示
 */
export function QuickPickerApp(): JSX.Element {
  const { t } = useTranslation();
  const controller = useQuickPickerController();

  const hasQuery = controller.searchQuery.trim().length > 0;
  let sortPillClass = styles.sortPill;
  let sortPillText = t("quickPicker.sortDefault", {
    count: controller.visibleItems.length,
  });
  if (hasQuery) {
    sortPillClass = `${styles.sortPill} ${styles.sortPillRelevance}`;
    sortPillText = t("quickPicker.sortRelevance", {
      count: controller.visibleItems.length,
    });
  }

  let modSymbol = "Ctrl";
  if (controller.isMac) {
    modSymbol = "⌘";
  }

  return (
    <section
      className={styles.shell}
      role="dialog"
      aria-label={t("quickPicker.dialogAria")}
      onCompositionStart={() => controller.setIsComposing(true)}
      onCompositionEnd={() => controller.setIsComposing(false)}
    >
      <header className={styles.header}>
        <SearchIcon className={styles.searchIcon} aria-hidden="true" />
        <input
          ref={controller.searchInputRef}
          type="text"
          data-focus-ring="none"
          className={styles.searchInput}
          autoComplete="off"
          spellCheck={false}
          value={controller.searchQuery}
          placeholder={t("quickPicker.searchPlaceholder")}
          aria-label={t("quickPicker.searchAria")}
          onChange={(event) => {
            controller.handleSearchChange(event.target.value);
          }}
        />
        {hasQuery && (
          <button
            type="button"
            className={styles.clearBtn}
            aria-label={t("quickPicker.clearSearch")}
            onClick={controller.handleClearSearch}
          >
            <XIcon className={styles.iconSm} aria-hidden="true" />
          </button>
        )}
        <span className={sortPillClass}>{sortPillText}</span>
      </header>

      {controller.viewMode === "browse" && (
        <QuickPickerBrowseView
          items={controller.visibleItems}
          activeId={controller.activeId}
          activeDetail={controller.activeDetail}
          isDetailLoading={controller.isDetailLoading}
          searchQuery={controller.searchQuery}
          fullTextMatchedIds={controller.fullTextMatchedIds}
          isModifierHeld={controller.isModifierHeld}
          isMac={controller.isMac}
          visibleSlotIndexMap={controller.visibleSlotIndexMap}
          listScrollRef={controller.listScrollRef}
          onListScroll={controller.recomputeVisibleSlots}
          onSelectItem={controller.setActiveId}
          onTriggerItem={(promptId) => {
            void controller.triggerPromptById(promptId);
          }}
        />
      )}

      {controller.viewMode === "inline-fill" && controller.fillPrompt && (
        <QuickPickerInlineFill
          prompt={controller.fillPrompt}
          sessionNonce={controller.sessionNonce}
          isMac={controller.isMac}
          onBack={controller.handleExitInlineFill}
          onSubmitCopy={controller.commitCopyAndHide}
          isLocalDismissShortcut={controller.matchesLocalDismissShortcut}
          onLocalToggleHide={controller.handleLocalToggleHide}
          onCompositionChange={controller.setIsComposing}
        />
      )}

      {controller.errorMessage && (
        <div className={styles.statusError} role="alert">
          {controller.errorMessage}
        </div>
      )}

      <footer className={styles.footer}>
        <div className={styles.footerHints}>
          {controller.viewMode === "inline-fill" && (
            <>
              <span className={styles.hintItem}>
                <kbd className={styles.kbd}>{`${modSymbol}+Enter`}</kbd>
                <span>{t("quickPicker.hintSubmitFill")}</span>
              </span>
              <span className={styles.hintItem}>
                <kbd className={styles.kbd}>Esc</kbd>
                <span>{t("quickPicker.hintBack")}</span>
              </span>
            </>
          )}
          {controller.viewMode === "browse" && controller.isModifierHeld && (
            <span className={styles.hintItem}>
              <kbd className={styles.kbd}>{`${modSymbol}+1–9/0`}</kbd>
              <span>{t("quickPicker.hintQuickPick")}</span>
            </span>
          )}
          {controller.viewMode === "browse" && !controller.isModifierHeld && (
            <>
              <span className={styles.hintItem}>
                <kbd className={styles.kbd}>↑↓</kbd>
                <span>{t("quickPicker.hintNavigate")}</span>
              </span>
              <span className={styles.hintItem}>
                <kbd className={styles.kbd}>Enter</kbd>
                <span>{t("quickPicker.hintConfirm")}</span>
              </span>
              <span className={styles.hintItem}>
                <kbd className={styles.kbd}>{modSymbol}</kbd>
                <span>{t("quickPicker.hintHoldMod")}</span>
              </span>
              <span className={styles.hintItem}>
                <kbd className={styles.kbd}>Esc</kbd>
                <span>{t("quickPicker.hintClose")}</span>
              </span>
            </>
          )}
        </div>

        <button
          type="button"
          className={styles.footerLink}
          onClick={controller.handleOpenInMain}
        >
          {t("quickPicker.openInMain")}
        </button>
      </footer>
    </section>
  );
}

export default QuickPickerApp;
