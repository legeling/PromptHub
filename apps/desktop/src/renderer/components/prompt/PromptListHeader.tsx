import { useState, useRef, useEffect, useCallback } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { ChevronDownIcon, LayoutGridIcon, ListIcon, ImageIcon, Columns3Icon as KanbanIcon } from 'lucide-react';
import { usePromptStore, SortBy, SortOrder, ViewMode } from '../../stores/prompt.store';
import { PromptSelectionToggle } from './PromptSelectionToggle';
import { HiddenFoldersNoticeBar } from './HiddenFoldersNoticeBar';

interface SortOption {
  label: string;
  sortBy: SortBy;
  sortOrder: SortOrder;
}

interface PromptListHeaderProps {
  count: number;
}

export function PromptListHeader({ count }: PromptListHeaderProps) {
  const { t } = useTranslation();
  const [isOpen, setIsOpen] = useState(false);
  const [menuPosition, setMenuPosition] = useState({ top: 0, right: 0 });
  const dropdownRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);

  const sortBy = usePromptStore((state) => state.sortBy);
  const sortOrder = usePromptStore((state) => state.sortOrder);
  const searchQuery = usePromptStore((state) => state.searchQuery);
  const viewMode = usePromptStore((state) => state.viewMode);
  const setSort = usePromptStore((state) => state.setSort);
  const setSortBy = usePromptStore((state) => state.setSortBy);
  const setSortOrder = usePromptStore((state) => state.setSortOrder);
  const setViewMode = usePromptStore((state) => state.setViewMode);
  const galleryImageSize = usePromptStore((state) => state.galleryImageSize);
  const setGalleryImageSize = usePromptStore((state) => state.setGalleryImageSize);
  const kanbanColumns = usePromptStore((state) => state.kanbanColumns);
  const setKanbanColumns = usePromptStore((state) => state.setKanbanColumns);

  // Sort options
  // 排序选项
  const sortOptions: SortOption[] = [
    {
      label: t("prompt.sortNewest"),
      sortBy: "updatedAt",
      sortOrder: "desc",
    },
    {
      label: t("prompt.sortOldest"),
      sortBy: "updatedAt",
      sortOrder: "asc",
    },
    {
      label: t("prompt.sortCreatedNewest"),
      sortBy: "createdAt",
      sortOrder: "desc",
    },
    {
      label: t("prompt.sortCreatedOldest"),
      sortBy: "createdAt",
      sortOrder: "asc",
    },
    {
      label: t("prompt.sortTitleAsc"),
      sortBy: "title",
      sortOrder: "asc",
    },
    {
      label: t("prompt.sortTitleDesc"),
      sortBy: "title",
      sortOrder: "desc",
    },
    {
      label: t("prompt.sortMostUsed"),
      sortBy: "usageCount",
      sortOrder: "desc",
    },
    {
      label: t("prompt.sortLeastUsed"),
      sortBy: "usageCount",
      sortOrder: "asc",
    },
    {
      label: t("prompt.sortChildCountDesc"),
      sortBy: "childCount",
      sortOrder: "desc",
    },
    {
      label: t("prompt.sortChildCountAsc"),
      sortBy: "childCount",
      sortOrder: "asc",
    },
  ];

  // Get currently selected sort option
  // 获取当前选中的排序选项
  const currentOption = sortOptions.find(
    (opt) => opt.sortBy === sortBy && opt.sortOrder === sortOrder
  ) || sortOptions[0];
  const isSearchSortActive = searchQuery.trim().length > 0;
  const relevanceSortLabel = t("prompt.sortRelevance");
  const relevanceSortHint = t("prompt.sortRelevanceHint", {
    sortLabel: currentOption.label,
  });

  // 搜索态自动按相关度排序，收起已打开的常规排序菜单，避免残留浮层
  useEffect(() => {
    if (isSearchSortActive && isOpen) {
      setIsOpen(false);
    }
  }, [isOpen, isSearchSortActive]);

  // Click outside to close dropdown
  // 点击外部关闭下拉菜单
  useEffect(() => {
    if (!isOpen) {
      return;
    }

    function handleClickOutside(event: MouseEvent) {
      if (dropdownRef.current && !dropdownRef.current.contains(event.target as Node) &&
          buttonRef.current && !buttonRef.current.contains(event.target as Node)) {
        setIsOpen(false);
      }
    }
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [isOpen]);

  // Calculate dropdown position
  const updateMenuPosition = useCallback(() => {
    if (buttonRef.current) {
      const rect = buttonRef.current.getBoundingClientRect();
      setMenuPosition({
        top: rect.bottom + 4,
        right: window.innerWidth - rect.right,
      });
    }
  }, []);

  const handleToggleMenu = () => {
    if (!isOpen) {
      updateMenuPosition();
    }
    setIsOpen(!isOpen);
  };

  const handleSelectSort = (option: SortOption) => {
    if (setSort) {
      setSort(option.sortBy, option.sortOrder);
    } else {
      setSortBy(option.sortBy);
      setSortOrder(option.sortOrder);
    }
    setIsOpen(false);
  };

  const toggleViewMode = () => {
    setViewMode(viewMode === 'card' ? 'list' : 'card');
  };

  let chevronClassName =
    "w-3.5 h-3.5 text-muted-foreground transition-transform";
  if (isOpen) {
    chevronClassName =
      "w-3.5 h-3.5 text-muted-foreground transition-transform rotate-180";
  }

  let sortControl = (
    <div className="relative">
      <button
        ref={buttonRef}
        type="button"
        onClick={handleToggleMenu}
        aria-label={`${t('prompt.sortBy')}: ${currentOption.label}`}
        aria-haspopup="menu"
        aria-expanded={isOpen}
        className="flex items-center gap-1 px-2 py-1 text-xs rounded-md hover:bg-accent transition-colors"
      >
        <span className="text-muted-foreground">{currentOption.label}</span>
        <ChevronDownIcon aria-hidden="true" className={chevronClassName} />
      </button>

      {isOpen && createPortal(
        <div
          ref={dropdownRef}
          role="menu"
          className="prompt-list-sort-menu fixed w-48 py-1 rounded-lg bg-popover border border-border shadow-lg z-[9999]"
          style={{ top: menuPosition.top, right: menuPosition.right }}
        >
          {sortOptions.map((option) => {
            const isSelectedOption =
              option.sortBy === sortBy && option.sortOrder === sortOrder;
            let optionClassName =
              "w-full px-3 py-1.5 text-left text-xs hover:bg-accent transition-colors text-foreground";
            if (isSelectedOption) {
              optionClassName =
                "w-full px-3 py-1.5 text-left text-xs hover:bg-accent transition-colors text-primary font-medium";
            }

            return (
              <button
                key={`${option.sortBy}-${option.sortOrder}`}
                type="button"
                role="menuitemradio"
                aria-checked={isSelectedOption}
                onClick={() => handleSelectSort(option)}
                className={optionClassName}
              >
                {option.label}
              </button>
            );
          })}
        </div>,
        document.body
      )}
    </div>
  );

  if (isSearchSortActive) {
    sortControl = (
      <span
        role="status"
        data-testid="prompt-sort-relevance-indicator"
        aria-label={`${t('prompt.sortBy')}: ${relevanceSortLabel}`}
        title={relevanceSortHint}
        className="inline-flex items-center px-2 py-1 text-xs rounded-md bg-primary/10 text-primary font-medium whitespace-nowrap"
      >
        {relevanceSortLabel}
      </span>
    );
  }

  return (
    <>
      <div className="prompt-list-header flex flex-wrap items-center justify-between gap-2 px-3 py-2 border-b border-border app-wallpaper-toolbar sticky top-0 z-20">
      {/* Left side: Prompt count */}
      {/* 左侧：Prompt 数量 */}
      <div className="flex items-center gap-2">
        <span className="text-xs text-muted-foreground whitespace-nowrap">
          {t('prompt.promptCount', { count })}
        </span>
        <PromptSelectionToggle count={count} />
      </div>

      {/* Right side: Sort + View toggle */}
      {/* 右侧：排序 + 视图切换 */}
      <div className="ml-auto flex flex-wrap items-center gap-1">
        {/* Sort dropdown / Search relevance indicator */}
        {/* 排序下拉 / 搜索态相关度排序标识 */}
        {sortControl}

        {/* Image size control - Only shown in Gallery mode */}
        {/* 图片大小控制 - 仅在 Gallery 模式显示 */}
        {viewMode === 'gallery' && (
          <div className="flex items-center border border-border rounded-md overflow-hidden mr-2">
            <button
              type="button"
              onClick={() => setGalleryImageSize('small')}
              aria-label={t('prompt.sizeSmall', 'Small thumbnails')}
              aria-pressed={galleryImageSize === 'small'}
              className={`px-2 py-1 text-xs transition-colors ${galleryImageSize === 'small' ? 'bg-primary text-white' : 'hover:bg-accent text-muted-foreground'}`}
              title={t('prompt.sizeSmall', 'Small thumbnails')}
            >
              S
            </button>
            <button
              type="button"
              onClick={() => setGalleryImageSize('medium')}
              aria-label={t('prompt.sizeMedium', 'Medium thumbnails')}
              aria-pressed={galleryImageSize === 'medium'}
              className={`px-2 py-1 text-xs transition-colors ${galleryImageSize === 'medium' ? 'bg-primary text-white' : 'hover:bg-accent text-muted-foreground'}`}
              title={t('prompt.sizeMedium', 'Medium thumbnails')}
            >
              M
            </button>
            <button
              type="button"
              onClick={() => setGalleryImageSize('large')}
              aria-label={t('prompt.sizeLarge', 'Large thumbnails')}
              aria-pressed={galleryImageSize === 'large'}
              className={`px-2 py-1 text-xs transition-colors ${galleryImageSize === 'large' ? 'bg-primary text-white' : 'hover:bg-accent text-muted-foreground'}`}
              title={t('prompt.sizeLarge', 'Large thumbnails')}
            >
              L
            </button>
          </div>
        )}

        {/* Kanban columns control - Only shown in Kanban mode */}
        {/* 看板列数控制 - 仅在看板模式显示 */}
        {viewMode === 'kanban' && (
          <div className="flex items-center border border-border rounded-md overflow-hidden mr-2">
            <button
              type="button"
              onClick={() => setKanbanColumns(2)}
              aria-label={t('prompt.columns2', '2 Columns')}
              aria-pressed={kanbanColumns === 2}
              className={`px-2 py-1 text-xs transition-colors ${kanbanColumns === 2 ? 'bg-primary text-white' : 'hover:bg-accent text-muted-foreground'}`}
              title={t('prompt.columns2', '2 列')}
            >
              2
            </button>
            <button
              type="button"
              onClick={() => setKanbanColumns(3)}
              aria-label={t('prompt.columns3', '3 Columns')}
              aria-pressed={kanbanColumns === 3}
              className={`px-2 py-1 text-xs transition-colors ${kanbanColumns === 3 ? 'bg-primary text-white' : 'hover:bg-accent text-muted-foreground'}`}
              title={t('prompt.columns3', '3 列')}
            >
              3
            </button>
            <button
              type="button"
              onClick={() => setKanbanColumns(4)}
              aria-label={t('prompt.columns4', '4 Columns')}
              aria-pressed={kanbanColumns === 4}
              className={`px-2 py-1 text-xs transition-colors ${kanbanColumns === 4 ? 'bg-primary text-white' : 'hover:bg-accent text-muted-foreground'}`}
              title={t('prompt.columns4', '4 列')}
            >
              4
            </button>
          </div>
        )}

        {/* View toggle buttons - with sliding indicator */}
        {/* 视图切换按钮 - 带滑动指示器 */}
        <div className="prompt-list-view-toggle relative flex items-center rounded-md border border-border overflow-hidden bg-muted/30">
          {/* Sliding indicator */}
          {/* 滑动指示器 */}
          <div
            className="absolute h-full bg-primary rounded-[3px] transition-all duration-base ease-out"
            style={{
              width: 'calc(100% / 4)',
              left: viewMode === 'card' ? '0%' 
                : viewMode === 'gallery' ? 'calc(100% / 4)' 
                : viewMode === 'kanban' ? 'calc(200% / 4)' 
                : 'calc(300% / 4)',
            }}
          />
          <button
            type="button"
            onClick={() => setViewMode('card')}
            aria-label={t('prompt.viewCard')}
            aria-pressed={viewMode === 'card'}
            className={`relative z-10 p-1.5 transition-colors duration-base ${viewMode === 'card'
              ? 'text-white'
              : 'text-muted-foreground hover:text-foreground'
              }`}
            title={t('prompt.viewCard')}
          >
            <LayoutGridIcon aria-hidden="true" className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={() => setViewMode('gallery')}
            aria-label={t('prompt.viewGallery', 'Gallery View')}
            aria-pressed={viewMode === 'gallery'}
            className={`relative z-10 p-1.5 transition-colors duration-base ${viewMode === 'gallery'
              ? 'text-white'
              : 'text-muted-foreground hover:text-foreground'
              }`}
            title={t('prompt.viewGallery', '图片视图')}
          >
            <ImageIcon aria-hidden="true" className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={() => setViewMode('kanban')}
            aria-label={t('prompt.viewKanban', 'Kanban View')}
            aria-pressed={viewMode === 'kanban'}
            className={`relative z-10 p-1.5 transition-colors duration-base ${viewMode === 'kanban'
              ? 'text-white'
              : 'text-muted-foreground hover:text-foreground'
              }`}
            title={t('prompt.viewKanban', '看板视图')}
          >
            <KanbanIcon aria-hidden="true" className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={() => setViewMode('list')}
            aria-label={t('prompt.viewList')}
            aria-pressed={viewMode === 'list'}
            className={`relative z-10 p-1.5 transition-colors duration-base ${viewMode === 'list'
              ? 'text-white'
              : 'text-muted-foreground hover:text-foreground'
              }`}
            title={t('prompt.viewList')}
          >
            <ListIcon aria-hidden="true" className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>
      </div>
      <HiddenFoldersNoticeBar />
    </>
  );
}
