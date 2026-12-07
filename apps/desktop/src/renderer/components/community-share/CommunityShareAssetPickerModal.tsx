import { useEffect, useMemo, useState } from "react";
import { Share2Icon } from "lucide-react";
import { useTranslation } from "react-i18next";

import { Button } from "../ui/Button";
import { Input } from "../ui/Input";
import { Modal } from "../ui/Modal";

/** 商店快捷分享选择器条目。 */
export interface CommunitySharePickerItem {
  id: string;
  title: string;
  description?: string;
  meta?: string;
  disabled?: boolean;
  disabledReason?: string;
}

export interface CommunityShareAssetPickerModalProps {
  isOpen: boolean;
  title: string;
  subtitle?: string;
  emptyText: string;
  items: CommunitySharePickerItem[];
  onSelect: (item: CommunitySharePickerItem) => void;
  onClose: () => void;
}

/**
 * 四大商店「分享我的资产」快捷选择器：复用 Modal 与搜索框，选中本地资产后进入对应分享弹窗。
 *
 * @param {CommunityShareAssetPickerModalProps} props 选择器参数
 * @returns {JSX.Element | null} 选择器弹窗
 * @throws {never} 本组件不主动抛出异常
 */
export function CommunityShareAssetPickerModal({
  isOpen,
  title,
  subtitle,
  emptyText,
  items,
  onSelect,
  onClose,
}: CommunityShareAssetPickerModalProps): JSX.Element | null {
  const { t } = useTranslation();
  const [query, setQuery] = useState("");

  useEffect(() => {
    if (!isOpen) {
      setQuery("");
    }
  }, [isOpen]);

  const filteredItems = useMemo(() => {
    const keyword = query.trim().toLowerCase();
    if (keyword.length === 0) {
      return items;
    }

    return items.filter((item) => {
      const haystack = `${item.title} ${item.description ?? ""} ${item.meta ?? ""}`.toLowerCase();
      return haystack.includes(keyword);
    });
  }, [items, query]);

  if (!isOpen) {
    return null;
  }

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title={title}
      subtitle={subtitle}
      size="md"
    >
      <div className="space-y-4" data-testid="community-share-asset-picker">
        <Input
          type="search"
          variant="outlined"
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
          }}
          placeholder={t("communityShare.picker.searchPlaceholder", {
            defaultValue: "Search your local items...",
          })}
          aria-label={t("communityShare.picker.searchPlaceholder", {
            defaultValue: "Search your local items...",
          })}
        />

        {filteredItems.length === 0 && (
          <div className="rounded-xl border border-border bg-muted/40 px-5 py-10 text-center text-sm text-muted-foreground">
            {emptyText}
          </div>
        )}

        {filteredItems.length > 0 && (
          <div className="max-h-80 space-y-2 overflow-y-auto pr-1">
            {filteredItems.map((item) => (
              <button
                key={item.id}
                type="button"
                disabled={item.disabled}
                title={item.disabledReason}
                onClick={() => {
                  onSelect(item);
                }}
                className="flex w-full items-center justify-between gap-3 rounded-xl border border-border bg-card px-3.5 py-2.5 text-left transition-colors hover:border-primary/40 hover:bg-muted/40 disabled:cursor-not-allowed disabled:opacity-50"
              >
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm font-medium text-foreground">
                    {item.title}
                  </div>
                  {item.description && item.description.trim().length > 0 && (
                    <div className="mt-0.5 truncate text-xs text-muted-foreground">
                      {item.description}
                    </div>
                  )}
                  {item.disabled && item.disabledReason && (
                    <div className="mt-0.5 truncate text-xs text-destructive">
                      {item.disabledReason}
                    </div>
                  )}
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  {item.meta && (
                    <span className="rounded-full bg-muted px-2 py-0.5 text-[11px] text-muted-foreground">
                      {item.meta}
                    </span>
                  )}
                  <Share2Icon
                    aria-hidden="true"
                    className="h-4 w-4 text-muted-foreground"
                  />
                </div>
              </button>
            ))}
          </div>
        )}

        <div className="flex justify-end border-t border-border pt-3">
          <Button variant="secondary" size="sm" onClick={onClose}>
            {t("common.cancel", { defaultValue: "Cancel" })}
          </Button>
        </div>
      </div>
    </Modal>
  );
}
