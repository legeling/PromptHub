import type { RefObject } from "react";
import { useTranslation } from "react-i18next";
import { CopyIcon, PinIcon } from "lucide-react";
import type { Prompt, PromptSummary } from "@prompthub/shared/types";
import {
  getPromptSearchExplainSource,
  type PromptSearchExplainSource,
} from "../../services/prompt-filter";
import {
  formatSlotBadgeLabel,
  resolveQuickPickerCopyPlan,
  splitHighlightSegments,
  splitTemplateTokenSegments,
} from "./quick-picker-utils";
import styles from "./QuickPicker.module.css";

interface QuickPickerBrowseViewProps {
  items: PromptSummary[];
  activeId: string | null;
  activeDetail: Prompt | null;
  isDetailLoading: boolean;
  searchQuery: string;
  fullTextMatchedIds?: ReadonlySet<string>;
  isModifierHeld: boolean;
  isMac: boolean;
  visibleSlotIndexMap: ReadonlyMap<string, number>;
  listScrollRef: RefObject<HTMLDivElement>;
  onListScroll: () => void;
  onSelectItem: (promptId: string) => void;
  onTriggerItem: (promptId: string) => void;
}

/**
 * 将搜索命中来源枚举映射为国际化微标签文案。
 *
 * @param source - 搜索命中来源（`content` / `tag` / `description`）
 * @param t - i18next 翻译函数
 * @returns 本地化微标签文本；无来源时返回 `null`
 * @throws {never} 本函数不抛出异常
 */
function resolveExplainLabel(
  source: PromptSearchExplainSource | null,
  t: (key: string) => string,
): string | null {
  if (source === "content") {
    return t("quickPicker.matchContent");
  }
  if (source === "tag") {
    return t("quickPicker.matchTag");
  }
  if (source === "description") {
    return t("quickPicker.matchDescription");
  }
  return null;
}

/**
 * 渲染带安全关键词高亮的纯文本节点列表。
 *
 * @param text - 原始文本
 * @param query - 当前搜索词
 * @returns React 片段数组
 * @throws {RangeError} 搜索位置无法映射回原文时抛出
 */
function renderHighlighted(text: string, query: string): JSX.Element[] {
  const segments = splitHighlightSegments(text, query);
  return segments.map((segment, index) => {
    if (segment.highlighted) {
      return (
        <span key={index} className={styles.hl}>
          {segment.text}
        </span>
      );
    }
    return <span key={index}>{segment.text}</span>;
  });
}

/**
 * Quick Picker 浏览态双栏视图：左侧键盘可导结果列表（含动态 `1–9/0` 角标与来源微标签），
 * 右侧按需加载的轻量正文预览与一键主操作栏。
 *
 * @param props - 浏览视图状态与回调
 * @returns 双栏浏览区域
 * @throws {never} 本组件不抛出异常
 */
export function QuickPickerBrowseView({
  items,
  activeId,
  activeDetail,
  isDetailLoading,
  searchQuery,
  fullTextMatchedIds,
  isModifierHeld,
  isMac,
  visibleSlotIndexMap,
  listScrollRef,
  onListScroll,
  onSelectItem,
  onTriggerItem,
}: QuickPickerBrowseViewProps): JSX.Element {
  const { t } = useTranslation();

  let activeSummary: PromptSummary | null = null;
  if (activeId) {
    for (const item of items) {
      if (item.id === activeId) {
        activeSummary = item;
        break;
      }
    }
  }

  let copyPlan = null;
  if (activeDetail && activeDetail.id === activeId) {
    copyPlan = resolveQuickPickerCopyPlan(activeDetail);
  }

  let primaryHint = t("quickPicker.enterCopyHint");
  let primaryLabel = t("quickPicker.copyAndHide");
  if (copyPlan && copyPlan.needsInlineFill) {
    primaryHint = t("quickPicker.enterFillHint", {
      count: copyPlan.userVariables.length,
    });
    primaryLabel = t("quickPicker.fillAndCopy");
  }

  return (
    <div className={styles.body}>
      <div className={styles.listPane}>
        <div
          ref={listScrollRef}
          className={styles.listScroll}
          role="listbox"
          aria-label={t("quickPicker.resultListAria")}
          onScroll={onListScroll}
        >
          {items.length === 0 && (
            <div className={styles.emptyState}>
              <span>{t("quickPicker.emptyList")}</span>
            </div>
          )}

          {items.map((item) => {
            const isActive = item.id === activeId;
            let itemClassName = styles.listItem;
            if (isActive) {
              itemClassName = `${styles.listItem} ${styles.listItemActive}`;
            }

            const explainSource = getPromptSearchExplainSource(
              item,
              searchQuery,
              fullTextMatchedIds,
            );
            const explainLabel = resolveExplainLabel(explainSource, t);
            const slotIndex = visibleSlotIndexMap.get(item.id);
            const shouldShowSlotBadge =
              isModifierHeld && slotIndex !== undefined;

            return (
              <button
                key={item.id}
                type="button"
                role="option"
                aria-selected={isActive}
                data-quick-picker-id={item.id}
                className={itemClassName}
                onClick={(event) => {
                  onSelectItem(item.id);
                  if (event.metaKey || event.ctrlKey) {
                    onTriggerItem(item.id);
                  }
                }}
                onDoubleClick={() => {
                  onTriggerItem(item.id);
                }}
              >
                <div className={styles.listItemMain}>
                  <div className={styles.listItemTop}>
                    <span className={styles.listItemTitle}>
                      {renderHighlighted(item.title, searchQuery)}
                    </span>
                    {item.isPinned && (
                      <PinIcon className={styles.pinIcon} aria-hidden="true" />
                    )}
                  </div>
                  <div className={styles.listItemSub}>
                    <span className={styles.listItemDesc}>
                      {renderHighlighted(item.description || "", searchQuery)}
                    </span>
                    {explainLabel && (
                      <span className={styles.badge}>{explainLabel}</span>
                    )}
                  </div>
                </div>

                {shouldShowSlotBadge && (
                  <span
                    className={styles.slotKeycap}
                    data-testid={`quick-picker-slot-${slotIndex}`}
                    aria-hidden="true"
                  >
                    {formatSlotBadgeLabel(slotIndex, isMac)}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      </div>

      <aside
        className={styles.previewPane}
        aria-label={t("quickPicker.previewAria")}
      >
        <div className={styles.previewScroll}>
          {!activeSummary && (
            <div className={styles.emptyState}>
              <span>{t("quickPicker.emptyPreview")}</span>
            </div>
          )}

          {activeSummary && (
            <>
              <h2 className={styles.previewTitle}>
                {renderHighlighted(activeSummary.title, searchQuery)}
              </h2>
              <div className={styles.previewMeta}>
                <span>
                  {t("quickPicker.usageCount", {
                    count: activeSummary.usageCount || 0,
                  })}
                </span>
                {activeSummary.tags.map((tag) => (
                  <span key={tag} className={styles.badge}>
                    #{tag}
                  </span>
                ))}
              </div>

              {isDetailLoading && (
                <div className={styles.previewNote}>
                  {t("quickPicker.loadingPreview")}
                </div>
              )}

              {!isDetailLoading &&
                activeDetail &&
                activeDetail.id === activeSummary.id && (
                  <>
                    <pre className={styles.previewCode}>
                      {splitTemplateTokenSegments(activeDetail.userPrompt).map(
                        (segment, index) => {
                          if (segment.isToken) {
                            return (
                              <span key={index} className={styles.previewToken}>
                                {segment.text}
                              </span>
                            );
                          }
                          return <span key={index}>{segment.text}</span>;
                        },
                      )}
                    </pre>
                    {copyPlan && copyPlan.hasClipboardVariable && (
                      <div className={styles.previewNote}>
                        {t("quickPicker.clipboardAutoInjectNote")}
                      </div>
                    )}
                    {activeDetail.notes && (
                      <div className={styles.previewNote}>
                        {activeDetail.notes}
                      </div>
                    )}
                  </>
                )}
            </>
          )}
        </div>

        <div className={styles.previewActionRow}>
          <span className={styles.previewHint}>{primaryHint}</span>
          <button
            type="button"
            className={styles.primaryBtn}
            disabled={!activeSummary}
            onClick={() => {
              if (activeSummary) {
                onTriggerItem(activeSummary.id);
              }
            }}
          >
            <CopyIcon className={styles.iconSm} aria-hidden="true" />
            <span>{primaryLabel}</span>
          </button>
        </div>
      </aside>
    </div>
  );
}
