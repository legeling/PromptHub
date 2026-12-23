import { useEffect, useMemo, useRef, useState, useCallback, type DragEvent as ReactDragEvent, type MouseEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { StarIcon, CopyIcon, PlayIcon, EditIcon, TrashIcon, CheckIcon, ChevronLeftIcon, ChevronRightIcon, ChevronDownIcon, HistoryIcon, GripVerticalIcon, CornerDownRightIcon, GitBranchIcon } from 'lucide-react';
import type { PromptSummary } from '@prompthub/shared/types';
import { getPromptSearchExplainSource } from '../../services/prompt-filter';
import { usePromptStore } from '../../stores/prompt.store';
import { useTableConfig, type ColumnConfig } from '../../hooks/useTableConfig';
import { getPromptSearchExplainLabel } from '../layout/prompt-list-highlight';
import { ResizableHeader } from './ResizableHeader';
import { ColumnConfigMenu } from './ColumnConfigMenu';
import { PromptTableThumbnail } from './PromptTableThumbnail';
import { PromptBatchActionBar } from './PromptBatchActionBar';
import { PromptListEmptyState } from './PromptListEmptyState';
import styles from './PromptTableView.module.css';
import { usePromptBatchSelection } from './usePromptBatchSelection';
import { parsePromptVariables } from './prompt-modal-utils';
import {
  flattenPromptTree,
  getPromptHierarchyMeta,
  getPromptDropPosition,
  getPromptMoveTarget,
  type PromptDropPosition,
} from './prompt-drag-utils';

const TABLE_DATE_COLUMN_ID = 'updatedAt';
const TABLE_CREATED_AT_LABEL_KEY = 'prompt.createdAt';
const FIRST_TABLE_PAGE = 1;
const DEFAULT_TABLE_PAGE_SIZE = 10;
const TABLE_TITLE_CELL_LEFT_PADDING_PX = 16;
const TABLE_TITLE_CELL_HORIZONTAL_PADDING_PX = 32;
const TABLE_TITLE_INDENT_STEP_PX = 16;
const TABLE_TITLE_GUIDE_OFFSET_PX = 6;
const TABLE_TITLE_MIN_CONTENT_WIDTH_PX = 72;
const TABLE_TITLE_MAX_VISUAL_DEPTH = 5;

/**
 * 计算表格标题列在当前列宽与节点层级下安全可用的视觉左缩进与树线横坐标。
 *
 * 在窄列宽或深层父子嵌套下，保留真实层级语义的同时为标题与来源微标签预留最小可读宽度，
 * 避免固定每层累加缩进把深层节点标题挤成 0 px。
 *
 * @param depth - 节点在树中的真实深度（根节点为 0）
 * @param columnWidth - 当前标题列宽度（px）
 * @returns 视觉缩进像素值与树线左侧偏移像素值
 * @throws {never} 本函数为纯计算，不主动抛出异常
 */
function getTableTitleIndentLayout(
  depth: number,
  columnWidth: number,
): { visualIndentPx: number; guideLeftPx: number } {
  const safeDepth = Math.max(0, depth);
  const clampedDepth = Math.min(safeDepth, TABLE_TITLE_MAX_VISUAL_DEPTH);
  const desiredIndentPx = clampedDepth * TABLE_TITLE_INDENT_STEP_PX;
  const innerWidthPx = Math.max(
    0,
    columnWidth - TABLE_TITLE_CELL_HORIZONTAL_PADDING_PX,
  );
  const maxIndentByWidthPx = Math.max(
    0,
    innerWidthPx - TABLE_TITLE_MIN_CONTENT_WIDTH_PX,
  );
  const visualIndentPx = Math.min(desiredIndentPx, maxIndentByWidthPx);
  const guideLeftPx =
    TABLE_TITLE_CELL_LEFT_PADDING_PX +
    Math.max(0, visualIndentPx - TABLE_TITLE_INDENT_STEP_PX) +
    TABLE_TITLE_GUIDE_OFFSET_PX;

  return {
    visualIndentPx,
    guideLeftPx,
  };
}

function escapeRegExp(str: string) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function renderHighlightedText(text: string, terms: string[], highlightClassName: string): ReactNode {
  if (!text || terms.length === 0) return text;

  const pattern = terms.map(escapeRegExp).join('|');
  if (!pattern) return text;

  const regex = new RegExp(`(${pattern})`, 'gi');
  const parts = text.split(regex);

  if (parts.length <= 1) return text;

  return parts.map((part, idx) => {
    if (!part) return null;
    if (idx % 2 === 1) {
      return (
        <span key={idx} className={highlightClassName}>
          {part}
        </span>
      );
    }
    return <span key={idx}>{part}</span>;
  });
}

function handleRowActionClick(
  event: MouseEvent<HTMLButtonElement>,
  action: () => void,
) {
  event.stopPropagation();
  action();
}

// Custom Checkbox component
// 自定义 Checkbox 组件
function Checkbox({
  checked,
  onChange,
  ariaLabel,
  className = '',
}: {
  checked: boolean;
  onChange: () => void;
  ariaLabel: string;
  className?: string;
}) {
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={checked}
      aria-label={ariaLabel}
      onClick={(e) => { e.stopPropagation(); onChange(); }}
      className={`w-[18px] h-[18px] rounded border-2 flex items-center justify-center transition-all ${checked
        ? 'bg-primary border-primary text-white'
        : 'border-border hover:border-primary/50 bg-card'
        } ${className}`}
    >
      {checked && (
        <svg aria-hidden="true" className="w-3 h-3" viewBox="0 0 12 12" fill="none">
          <path d="M2 6L5 9L10 3" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      )}
    </button>
  );
}

interface PromptTableViewProps {
  prompts: PromptSummary[];
  batchPruningAllowedIdSet?: ReadonlySet<string>;
  highlightTerms?: string[];
  searchQuery?: string;
  fullTextMatchedIds?: ReadonlySet<string>;
  onSelect: (id: string) => void;
  onToggleFavorite: (id: string) => void;
  onCopy: (prompt: PromptSummary) => void;
  onEdit: (prompt: PromptSummary) => void;
  onDelete: (prompt: PromptSummary) => void;
  onAiTest: (prompt: PromptSummary) => void;
  onVersionHistory: (prompt: PromptSummary) => void;
  onViewDetail: (prompt: PromptSummary) => void;
  // aiResults: promptId -> AI response
  // aiResults：promptId -> AI 响应结果
  aiResults?: Record<string, string>; // promptId -> AI 响应结果
  collapsedPromptIds?: Set<string>;
  onCollapsedPromptIdsChange?: React.Dispatch<React.SetStateAction<Set<string>>>;
  onBatchFavorite?: (ids: string[], favorite: boolean) => void;
  onBatchMove?: (ids: string[], folderId: string | undefined) => void;
  onBatchDelete?: (ids: string[]) => void;
  onBatchTags?: (ids: string[]) => void;
  onContextMenu: (e: React.MouseEvent, prompt: PromptSummary) => void;
  onMovePrompt?: (
    promptId: string,
    newParentId: string | null,
    newOrder: number,
  ) => Promise<void> | void;
}

const PAGE_SIZE_OPTIONS = [10, 20, 50, 100];

export function PromptTableView({
  prompts,
  batchPruningAllowedIdSet,
  highlightTerms = [],
  searchQuery,
  fullTextMatchedIds,
  onSelect,
  onToggleFavorite,
  onCopy,
  onEdit,
  onDelete,
  onAiTest,
  onVersionHistory,
  onViewDetail,
  aiResults = {},
  collapsedPromptIds: controlledCollapsedPromptIds,
  onCollapsedPromptIdsChange,
  onBatchFavorite,
  onBatchMove,
  onBatchDelete,
  onBatchTags,
  onContextMenu,
  onMovePrompt,
}: PromptTableViewProps) {
  const { t, i18n } = useTranslation();
  const sortBy = usePromptStore((state) => state.sortBy);
  const selectedId = usePromptStore((state) => state.selectedId);
  const storeSearchQuery = usePromptStore((state) => state.searchQuery);
  let effectiveSearchQuery = storeSearchQuery;
  if (searchQuery !== undefined) {
    effectiveSearchQuery = searchQuery;
  }
  const isCreatedSort = sortBy === 'createdAt';
  const getColumnLabel = useCallback(
    (column: ColumnConfig): string => {
      if (column.id === TABLE_DATE_COLUMN_ID && isCreatedSort) {
        return t(TABLE_CREATED_AT_LABEL_KEY);
      }

      return t(column.label) || column.label;
    },
    [isCreatedSort, t],
  );
  const highlightClassName = 'bg-primary/15 text-primary rounded px-0.5';
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isMountedRef = useRef(true);
  const [currentPage, setCurrentPage] = useState(FIRST_TABLE_PAGE);
  const [pageSize, setPageSize] = useState(DEFAULT_TABLE_PAGE_SIZE);
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [dropTargetId, setDropTargetId] = useState<string | null>(null);
  const [dropPosition, setDropPosition] = useState<PromptDropPosition | null>(null);
  const [localCollapsedPromptIds, setLocalCollapsedPromptIds] = useState<Set<string>>(() => new Set());
  const collapsedPromptIds = controlledCollapsedPromptIds ?? localCollapsedPromptIds;
  const setCollapsedPromptIds = onCollapsedPromptIdsChange ?? setLocalCollapsedPromptIds;
  const promptIds = useMemo(() => new Set(prompts.map((prompt) => prompt.id)), [prompts]);
  const effectiveCollapsedPromptIds = useMemo(
    () => (highlightTerms.length > 0 ? new Set<string>() : collapsedPromptIds),
    [collapsedPromptIds, highlightTerms.length],
  );
  const tablePromptNodes = useMemo(
    () =>
      flattenPromptTree(prompts, effectiveCollapsedPromptIds, {
        siblingOrder: "input",
      }),
    [effectiveCollapsedPromptIds, prompts],
  );
  const promptOrderKey = useMemo(
    () => tablePromptNodes.map((node) => node.prompt.id).join("\u001f"),
    [tablePromptNodes],
  );
  const tableNodeIndexById = useMemo(() => {
    const indexMap = new Map<string, number>();
    for (let index = 0; index < tablePromptNodes.length; index += 1) {
      indexMap.set(tablePromptNodes[index].prompt.id, index);
    }
    return indexMap;
  }, [tablePromptNodes]);
  const previousPaginationSyncRef = useRef<{
    hasSynced: boolean;
    pageSize: number;
    promptOrderKey: string;
    selectedId: string | null;
  }>({
    hasSynced: false,
    pageSize,
    promptOrderKey,
    selectedId,
  });
  const nodeDepthById = useMemo(
    () => new Map(tablePromptNodes.map((node) => [node.prompt.id, node.depth])),
    [tablePromptNodes],
  );
  const hierarchyMeta = useMemo(() => getPromptHierarchyMeta(prompts), [prompts]);

  // Table column configuration
  // 表格列配置
  const {
    columns,
    toggleColumnVisibility,
    updateColumnWidth,
    resetToDefaults,
    getVisibleColumns,
  } = useTableConfig();

  const preferEnglish = useMemo(() => {
    const lang = (i18n.language || '').toLowerCase();
    return !(lang.startsWith('zh'));
  }, [i18n.language]);
  const copyLabel = t('prompt.copy');
  const aiTestLabel = t('prompt.aiTest');
  const historyLabel = t('prompt.history');
  const editLabel = t('prompt.edit');
  const deleteLabel = t('prompt.delete');

  const clearCopyTimer = useCallback(() => {
    if (copyTimerRef.current) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    isMountedRef.current = true;

    return () => {
      isMountedRef.current = false;
      clearCopyTimer();
    };
  }, [clearCopyTimer]);

  const renderTextPreview = (content?: string, multiline = false) => {
    if (!content) {
      return <span className="text-muted-foreground/40 text-xs">-</span>;
    }
    const plainText = content.replace(/\n/g, ' ').trim();
    return (
      <span className={`text-sm leading-relaxed text-muted-foreground ${multiline ? 'line-clamp-2 break-words' : 'truncate block'}`} title={content}>
        {renderHighlightedText(plainText, highlightTerms, highlightClassName)}
      </span>
    );
  };

  // Pagination
  // 分页
  const totalPages = Math.max(1, Math.ceil(tablePromptNodes.length / pageSize));
  const startIndex = (currentPage - 1) * pageSize;
  const endIndex = startIndex + pageSize;
  const currentPrompts = tablePromptNodes
    .slice(startIndex, endIndex)
    .map((node) => node.prompt);

  // Prefetch full content for the current page so the content columns
  // (systemPrompt / userPrompt / aiResponse) can render. Only loads ids not
  // already in the detail cache; repeat page visits hit the cache.
  // 预取当前页完整内容，供内容列渲染；缓存命中后不再发 IPC。
  const promptDetailCache = usePromptStore((state) => state.promptDetailCache);
  const getPromptDetail = usePromptStore((state) => state.getPromptDetail);
  useEffect(() => {
    const missing = currentPrompts
      .map((prompt) => prompt.id)
      .filter((id) => !promptDetailCache[id]);
    if (missing.length === 0) return;
    let cancelled = false;
    void Promise.all(missing.map((id) => getPromptDetail(id))).then(() => {
      if (cancelled) return;
    });
    return () => {
      cancelled = true;
    };
  }, [currentPrompts, getPromptDetail, promptDetailCache]);

  const selection = usePromptBatchSelection({
    allIdSet: promptIds,
    pruningIdSet: batchPruningAllowedIdSet,
    scopeIds: currentPrompts.map((prompt) => prompt.id),
  });

  // 选中项、列表顺序或每页条数变化时同步页码：
  // 非批选态下若当前 selectedId 仍在表格节点中，则自动定位到其所在页（支持顶栏 Tab/Shift+Tab 跨页导航、
  // 切换 pageSize 后保持选中行在视口内，且避免搜索结果增量刷新时把当前页弹回第 1 页）；否则复位第 1 页。
  useEffect(() => {
    const previous = previousPaginationSyncRef.current;
    const isInitialSync = !previous.hasSynced;
    const hasPageSizeChanged = previous.pageSize !== pageSize;
    const hasOrderChanged = previous.promptOrderKey !== promptOrderKey;
    const hasSelectedIdChanged = previous.selectedId !== selectedId;

    previousPaginationSyncRef.current = {
      hasSynced: true,
      pageSize,
      promptOrderKey,
      selectedId,
    };

    if (
      !isInitialSync &&
      !hasPageSizeChanged &&
      !hasOrderChanged &&
      !hasSelectedIdChanged
    ) {
      return;
    }

    if (!selection.active && selectedId) {
      const selectedIndex = tableNodeIndexById.get(selectedId);
      if (selectedIndex !== undefined) {
        const targetPage = Math.floor(selectedIndex / pageSize) + FIRST_TABLE_PAGE;
        setCurrentPage(targetPage);
        return;
      }
    }

    if (hasOrderChanged || hasPageSizeChanged) {
      setCurrentPage(FIRST_TABLE_PAGE);
    }
  }, [
    pageSize,
    promptOrderKey,
    selectedId,
    selection.active,
    tableNodeIndexById,
  ]);

  useEffect(() => {
    setCurrentPage((page) => Math.min(page, totalPages));
  }, [totalPages]);

  useEffect(() => {
    setCollapsedPromptIds((currentIds) => {
      const visibleIds = new Set(Array.from(currentIds).filter((id) => promptIds.has(id)));
      return visibleIds.size === currentIds.size ? currentIds : visibleIds;
    });
  }, [promptIds]);

  // Extract variable count
  // 提取变量数量
  const getVariableCount = (prompt: PromptSummary) => {
    const detail = promptDetailCache[prompt.id];
    const text =
      (detail?.systemPrompt || '') +
      (detail?.userPrompt || '') +
      (detail?.systemPromptEn || '') +
      (detail?.userPromptEn || '');
    return new Set(parsePromptVariables(text).map((variable) => variable.name)).size;
  };

  // Format date
  // 格式化日期
  const formatDate = (dateStr: string) => {
    const date = new Date(dateStr);
    return date.toLocaleDateString(undefined, {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit'
    });
  };

  // Handle copy
  // 处理复制
  const handleCopy = async (prompt: PromptSummary) => {
    await onCopy(prompt);
    if (!isMountedRef.current) {
      return;
    }
    clearCopyTimer();
    setCopiedId(prompt.id);
    copyTimerRef.current = setTimeout(() => {
      setCopiedId(null);
      copyTimerRef.current = null;
    }, 2000);
  };

  // Change page
  // 切换页面
  const goToPage = (page: number) => {
    if (page >= 1 && page <= totalPages) {
      setCurrentPage(page);
    }
  };

  // Multi-select state and batch action handlers live in
  // usePromptBatchSelection + PromptBatchActionBar (shared with
  // gallery/card views since v0.6.2).
  // 多选与批量操作已抽到共享 hook 与批量条（v0.6.2 起三视图共用）。

  const togglePromptCollapse = (promptId: string) => {
    setCollapsedPromptIds((currentIds) => {
      const nextIds = new Set(currentIds);
      if (nextIds.has(promptId)) {
        nextIds.delete(promptId);
      } else {
        nextIds.add(promptId);
      }
      return nextIds;
    });
  };

  const resetDropState = useCallback(() => {
    setDraggingId(null);
    setDropTargetId(null);
    setDropPosition(null);
  }, []);

  const handleDragStart = useCallback(
    (event: ReactDragEvent<HTMLTableRowElement>, promptId: string) => {
      if (!onMovePrompt) return;
      setDraggingId(promptId);
      setDropTargetId(null);
      setDropPosition(null);
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData('application/x-prompthub-prompt-id', promptId);
      event.dataTransfer.setData('text/plain', promptId);
    },
    [onMovePrompt],
  );

  const updateDropTarget = useCallback(
    (event: ReactDragEvent<HTMLTableRowElement>, targetPromptId: string) => {
      if (!onMovePrompt) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'move';

      const sourcePromptId =
        draggingId ||
        event.dataTransfer.getData('application/x-prompthub-prompt-id') ||
        event.dataTransfer.getData('text/plain');
      if (!sourcePromptId || sourcePromptId === targetPromptId) {
        setDropTargetId(null);
        setDropPosition(null);
        return;
      }

      const nextDropPosition = getPromptDropPosition(
        event.clientY,
        event.currentTarget.getBoundingClientRect(),
      );
      const moveTarget = getPromptMoveTarget(
        prompts,
        sourcePromptId,
        targetPromptId,
        nextDropPosition,
      );

      if (!moveTarget) {
        setDropTargetId(null);
        setDropPosition(null);
        return;
      }

      setDropTargetId(targetPromptId);
      setDropPosition(nextDropPosition);
    },
    [draggingId, onMovePrompt, prompts],
  );

  const handleDragLeave = useCallback((event: ReactDragEvent<HTMLTableRowElement>) => {
    const nextTarget = event.relatedTarget;
    if (nextTarget instanceof Node && event.currentTarget.contains(nextTarget)) {
      return;
    }

    setDropTargetId(null);
    setDropPosition(null);
  }, []);

  const handleDrop = useCallback(
    async (event: ReactDragEvent<HTMLTableRowElement>, targetPromptId: string) => {
      if (!onMovePrompt) return;
      event.preventDefault();

      const sourcePromptId =
        draggingId ||
        event.dataTransfer.getData('application/x-prompthub-prompt-id') ||
        event.dataTransfer.getData('text/plain');
      if (!sourcePromptId || sourcePromptId === targetPromptId || !dropPosition) {
        resetDropState();
        return;
      }

      const moveTarget = getPromptMoveTarget(
        prompts,
        sourcePromptId,
        targetPromptId,
        dropPosition,
      );
      resetDropState();

      if (!moveTarget) {
        return;
      }

      await onMovePrompt(sourcePromptId, moveTarget.parentId, moveTarget.order);
    },
    [draggingId, dropPosition, onMovePrompt, prompts, resetDropState],
  );

  // Whether there are selected items
  // 是否有选中项
  const hasSelection = selection.active;
  const visibleColumns = getVisibleColumns().filter(column => column.id !== 'checkbox' || selection.active);

  return (
    <div className="flex flex-col h-full bg-card">
      <div className="flex shrink-0 items-center gap-3 border-b border-border px-4 py-2">
        {hasSelection && (
          <PromptBatchActionBar
            layout="table"
            selectedIds={selection.selectedIdList}
            totalCount={prompts.length}
            onSelectAll={selection.selectAllScope}
            onInvertSelection={selection.invertScopeSelection}
            onClear={selection.clear}
            onFavorite={(ids, favorite) => onBatchFavorite?.(ids, favorite)}
            onMove={(ids, folderId) => onBatchMove?.(ids, folderId)}
            onDelete={(ids) => onBatchDelete?.(ids)}
            onTag={onBatchTags}
          />
        )}
        <div className="ml-auto shrink-0">
          <ColumnConfigMenu
            columns={columns}
            getColumnLabel={getColumnLabel}
            onToggleVisibility={toggleColumnVisibility}
            onReset={resetToDefaults}
          />
        </div>
      </div>

      {/* Table - supports horizontal scrolling */}
      {/* 表格 - 支持横向滚动 */}
      <div className="flex-1 overflow-auto">
        <div className="min-w-full">
          <table className="w-full table-fixed text-sm min-w-[860px]">
            <thead className="sticky top-0 z-20">
              <tr className="bg-muted border-b border-border text-xs">
                {visibleColumns.map((column) => {
                  // Render different content based on column id
                  // 根据列 ID 渲染不同内容
                  if (column.id === 'checkbox') {
                    return (
                      <th key={column.id} className="px-4 py-3" style={{ width: column.width }}>
                        <Checkbox
                          checked={selection.allScopeSelected}
                          onChange={selection.toggleSelectAllScope}
                          ariaLabel={t('prompt.selectAllPrompts', 'Select all prompts')}
                        />
                      </th>
                    );
                  }

                  if (column.id === 'actions') {
                    return (
                      <th
                        key={column.id}
                        className="sticky right-0 z-40 p-0 bg-muted"
                        style={{ width: column.width }}
                      >
                        <div className="relative flex items-center justify-center px-4 py-3 font-medium text-muted-foreground whitespace-nowrap">
                          <span>{t('prompt.actions')}</span>
                        </div>
                      </th>
                    );
                  }

                  // Regular columns with resizable headers
                  // 常规列，支持拖拽调整宽度
                  const isCenter = column.id === 'variables' || column.id === 'usageCount';
                  const headerLabel = getColumnLabel(column);
                  return (
                    <ResizableHeader
                      key={column.id}
                      column={column}
                      onResize={updateColumnWidth}
                      className={`${isCenter ? 'text-center' : 'text-left'} px-4 py-3 font-medium text-muted-foreground whitespace-nowrap`}
                    >
                      {headerLabel}
                    </ResizableHeader>
                  );
                })}
              </tr>
            </thead>
            <tbody>
              {currentPrompts.map((prompt) => {
                const isSelected = selection.selectedIds.has(prompt.id);
                const isActiveSingleSelection =
                  !selection.active && selectedId === prompt.id;
                const isRowHighlighted = isSelected || isActiveSingleSelection;
                let rowSelectedAttr: 'true' | undefined;
                if (isRowHighlighted) {
                  rowSelectedAttr = 'true';
                }
                // Full content may still be loading for this row; fall back to
                // summary-only display until the page prefetch resolves.
                // 完整内容可能仍在加载，先按摘要字段渲染，预取完成后刷新。
                const detail = promptDetailCache[prompt.id];
                const aiContent = detail?.lastAiResponse || aiResults[prompt.id] || '';
                const promptDepth = nodeDepthById.get(prompt.id) ?? 0;
                const promptChildCount = hierarchyMeta.childCountById.get(prompt.id) ?? 0;
                const promptParentTitle = hierarchyMeta.parentTitleById.get(prompt.id);
                const isPromptCollapsed = effectiveCollapsedPromptIds.has(prompt.id);
                const searchMatchSource = getPromptSearchExplainSource(
                  prompt,
                  effectiveSearchQuery,
                  fullTextMatchedIds,
                );
                let searchMatchBadge: ReactNode = null;
                if (searchMatchSource) {
                  const searchMatchLabel = getPromptSearchExplainLabel(
                    searchMatchSource,
                    t,
                  );
                  searchMatchBadge = (
                    <span
                      data-testid="prompt-table-search-match-source"
                      data-match-source={searchMatchSource}
                      title={searchMatchLabel}
                      className={`${styles.searchMatchBadge} rounded border border-border/70 bg-muted/40 px-1.5 py-0.5 text-[11px] leading-none text-muted-foreground`}
                    >
                      {searchMatchLabel}
                    </span>
                  );
                }

                // Helper to render cell content based on column id
                // 根据列 ID 渲染单元格内容的辅助函数
                const renderCell = (column: ColumnConfig) => {
                  const colWidth = { width: column.width, minWidth: column.minWidth };
                  const favoriteLabel = prompt.isFavorite
                    ? t('prompt.removeFromFavorites')
                    : t('prompt.addToFavorites');

                  switch (column.id) {
                    case 'checkbox':
                      return (
                        <td key={column.id} className="px-4 py-3" style={colWidth}>
                          <Checkbox
                            checked={isSelected}
                            onChange={() => selection.toggle(prompt.id)}
                            ariaLabel={t('prompt.selectPromptRow', {
                              title: prompt.title,
                              defaultValue: 'Select {{title}}',
                            })}
                          />
                        </td>
                      );

                    case 'title': {
                      const { visualIndentPx, guideLeftPx } =
                        getTableTitleIndentLayout(promptDepth, column.width);
                      let collapseToggleButton: ReactNode = null;
                      if (promptChildCount > 0) {
                        let collapseLabel = t('prompt.collapsePrompt', {
                          title: prompt.title,
                        });
                        let collapseIcon = (
                          <ChevronDownIcon
                            aria-hidden="true"
                            className="h-3.5 w-3.5"
                          />
                        );
                        if (isPromptCollapsed) {
                          collapseLabel = t('prompt.expandPrompt', {
                            title: prompt.title,
                          });
                          collapseIcon = (
                            <ChevronRightIcon
                              aria-hidden="true"
                              className="h-3.5 w-3.5"
                            />
                          );
                        }

                        collapseToggleButton = (
                          <button
                            type="button"
                            onClick={(event) => {
                              event.stopPropagation();
                              togglePromptCollapse(prompt.id);
                            }}
                            aria-label={collapseLabel}
                            title={collapseLabel}
                            className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                          >
                            {collapseIcon}
                          </button>
                        );
                      }

                      return (
                        <td
                          key={column.id}
                          className={`relative px-4 py-3 ${styles.titleCell}`}
                          style={colWidth}
                        >
                          {promptDepth > 0 && (
                            <>
                              <span
                                aria-hidden="true"
                                className="absolute bottom-3 top-3 w-px bg-primary/30"
                                style={{ left: `${guideLeftPx}px` }}
                              />
                              <span
                                aria-hidden="true"
                                className="absolute h-px w-3 bg-primary/30"
                                style={{ left: `${guideLeftPx}px`, top: '1.35rem' }}
                              />
                            </>
                          )}
                          <div
                            className={styles.titleCellRow}
                            style={{ paddingLeft: `${visualIndentPx}px` }}
                          >
                            <div className={styles.titleLeading}>
                              {collapseToggleButton}
                              <GripVerticalIcon
                                aria-hidden="true"
                                className="h-3.5 w-3.5 shrink-0 cursor-grab text-muted-foreground/55"
                              />
                              {promptDepth > 0 && (
                                <CornerDownRightIcon
                                  aria-hidden="true"
                                  className="h-3.5 w-3.5 shrink-0 text-primary/70"
                                />
                              )}
                              <PromptTableThumbnail prompt={prompt} />
                            </div>
                            <div className={styles.titleMain}>
                              <button
                                type="button"
                                onClick={(event) => {
                                  event.stopPropagation();
                                  if (selection.active) {
                                    selection.toggle(prompt.id);
                                    return;
                                  }
                                  onSelect(prompt.id);
                                  onViewDetail(prompt);
                                }}
                                className={`${styles.titleButton} font-medium text-foreground hover:text-primary truncate text-left block`}
                                title={prompt.title}
                              >
                                {renderHighlightedText(prompt.title, highlightTerms, highlightClassName)}
                              </button>
                              {promptChildCount > 0 && (
                                <span
                                  className="inline-flex shrink-0 items-center gap-1 rounded border border-border/70 bg-muted/40 px-1.5 py-0.5 text-[11px] leading-none text-muted-foreground"
                                  aria-label={t('prompt.childPromptCountShort', { count: promptChildCount })}
                                >
                                  <GitBranchIcon aria-hidden="true" className="h-3 w-3" />
                                  {t('prompt.childPromptCountShort', { count: promptChildCount })}
                                </span>
                              )}
                              {searchMatchBadge}
                            </div>
                          </div>
                          {promptParentTitle && (
                            <div
                              className="sr-only"
                            >
                              <CornerDownRightIcon aria-hidden="true" className="h-3 w-3 shrink-0" />
                              <span className="shrink-0">{t('prompt.parentPrompt')}</span>
                              <span className="truncate">{promptParentTitle}</span>
                            </div>
                          )}
                        </td>
                      );
                    }

                    case 'description':
                      return (
                        <td key={column.id} className="px-4 py-3" style={colWidth}>
                          <span
                            className="text-xs text-muted-foreground truncate block"
                            style={{ maxWidth: column.width - 32 }}
                            title={prompt.description}
                          >
                            {renderHighlightedText(prompt.description || '-', highlightTerms, highlightClassName)}
                          </span>
                        </td>
                      );

                    case 'systemPrompt':
                      return (
                        <td key={column.id} className="px-4 py-3" style={colWidth}>
                          <span
                            className="text-xs text-muted-foreground truncate block"
                            style={{ maxWidth: column.width - 32 }}
                            title={preferEnglish ? (detail?.systemPromptEn || detail?.systemPrompt || '') : (detail?.systemPrompt || '')}
                          >
                            {renderTextPreview(preferEnglish ? (detail?.systemPromptEn || detail?.systemPrompt) : detail?.systemPrompt)}
                          </span>
                        </td>
                      );

                    case 'userPrompt':
                      return (
                        <td key={column.id} className="px-4 py-3" style={colWidth}>
                          <span
                            className="block min-w-0"
                            title={preferEnglish ? (detail?.userPromptEn || detail?.userPrompt || '') : (detail?.userPrompt || '')}
                          >
                            {renderTextPreview(preferEnglish ? (detail?.userPromptEn || detail?.userPrompt) : detail?.userPrompt, prompt.promptType === 'image')}
                          </span>
                        </td>
                      );

                    case 'aiResponse':
                      return (
                        <td key={column.id} className="px-4 py-3" style={colWidth}>
                          <span
                            className="text-xs text-muted-foreground truncate block"
                            style={{ maxWidth: column.width - 32 }}
                            title={aiContent}
                          >
                            {renderTextPreview(aiContent)}
                          </span>
                        </td>
                      );

                    case 'variables':
                      return (
                        <td key={column.id} className="px-4 py-3 text-center" style={colWidth}>
                          <span className={`text-xs ${getVariableCount(prompt) > 0 ? 'text-primary font-medium' : 'text-muted-foreground'}`}>
                            {getVariableCount(prompt) || '-'}
                          </span>
                        </td>
                      );

                    case 'usageCount':
                      return (
                        <td key={column.id} className="px-4 py-3 text-center text-muted-foreground text-xs" style={colWidth}>
                          {prompt.usageCount || 0}
                        </td>
                      );

                    case 'tags':
                      return (
                        <td key={column.id} className="px-4 py-3" style={colWidth}>
                          <div className="flex flex-wrap gap-1 max-w-full overflow-hidden">
                            {prompt.tags && prompt.tags.length > 0 ? (
                              prompt.tags.slice(0, 2).map((tag) => (
                                <span key={tag} className="px-1.5 py-0.5 rounded-md bg-muted text-[10px] text-muted-foreground truncate max-w-[80px]">
                                  {tag}
                                </span>
                              ))
                            ) : (
                              <span className="text-xs text-muted-foreground/50">-</span>
                            )}
                            {prompt.tags && prompt.tags.length > 2 && (
                              <span className="text-[10px] text-muted-foreground/50">+{prompt.tags.length - 2}</span>
                            )}
                          </div>
                        </td>
                      );

                    case 'updatedAt': {
                      let displayTimestamp = prompt.updatedAt;
                      let activeDateField: 'createdAt' | 'updatedAt' = 'updatedAt';
                      if (isCreatedSort) {
                        displayTimestamp = prompt.createdAt;
                        activeDateField = 'createdAt';
                      }
                      return (
                        <td key={column.id} className="px-4 py-3 text-xs text-muted-foreground" style={colWidth}>
                          <span
                            data-testid="table-row-date"
                            data-date-field={activeDateField}
                            title={new Date(displayTimestamp).toLocaleString()}
                          >
                            {new Date(displayTimestamp).toLocaleDateString()}
                          </span>
                        </td>
                      );
                    }

                    case 'actions':
                      return (
                        <td
                          key={column.id}
                           className="sticky right-0 z-10 p-0 bg-card group-hover:bg-accent"
                          style={colWidth}
                        >
                          {isRowHighlighted && <div className="absolute inset-0 bg-primary/5 pointer-events-none" />}
                          <div className="relative flex items-center justify-center gap-0.5 px-2 py-3">
                            {/* Copy */}
                            <button
                              type="button"
                              onClick={(event) => handleRowActionClick(event, () => handleCopy(prompt))}
                              className="p-1.5 rounded-lg text-muted-foreground hover:text-foreground hover:bg-accent transition-colors"
                              title={copyLabel}
                              aria-label={copyLabel}
                            >
                              {copiedId === prompt.id ? (
                                <CheckIcon aria-hidden="true" className="w-4 h-4 text-green-500" />
                              ) : (
                                <CopyIcon aria-hidden="true" className="w-4 h-4" />
                              )}
                            </button>

                            {/* AI test */}
                            <button
                              type="button"
                              onClick={(event) => handleRowActionClick(event, () => onAiTest(prompt))}
                              className="p-1.5 rounded-lg text-muted-foreground hover:text-primary hover:bg-primary/10 transition-colors"
                              title={aiTestLabel}
                              aria-label={aiTestLabel}
                            >
                              <PlayIcon aria-hidden="true" className="w-4 h-4" />
                            </button>

                            {/* Version history */}
                            <button
                              type="button"
                              onClick={(event) => handleRowActionClick(event, () => onVersionHistory(prompt))}
                              className="p-1.5 rounded-lg text-muted-foreground hover:text-foreground hover:bg-accent transition-colors"
                              title={historyLabel}
                              aria-label={historyLabel}
                            >
                              <HistoryIcon aria-hidden="true" className="w-4 h-4" />
                            </button>

                            {/* Favorite */}
                            <button
                              type="button"
                              onClick={(event) => handleRowActionClick(event, () => onToggleFavorite(prompt.id))}
                              className={`p-1.5 rounded-lg transition-colors ${prompt.isFavorite
                                ? 'text-yellow-500 hover:bg-yellow-500/10'
                                : 'text-muted-foreground hover:text-yellow-500 hover:bg-accent'
                                }`}
                              title={favoriteLabel}
                              aria-label={favoriteLabel}
                            >
                              <StarIcon aria-hidden="true" className={`w-4 h-4 ${prompt.isFavorite ? 'fill-current' : ''}`} />
                            </button>

                            {/* Edit */}
                            <button
                              type="button"
                              onClick={(event) => handleRowActionClick(event, () => onEdit(prompt))}
                              className="p-1.5 rounded-lg text-muted-foreground hover:text-foreground hover:bg-accent transition-colors"
                              title={editLabel}
                              aria-label={editLabel}
                            >
                              <EditIcon aria-hidden="true" className="w-4 h-4" />
                            </button>

                            {/* Delete */}
                            <button
                              type="button"
                              onClick={(event) => handleRowActionClick(event, () => onDelete(prompt))}
                              className="p-1.5 rounded-lg text-muted-foreground hover:text-destructive hover:bg-destructive/10 transition-colors"
                              title={deleteLabel}
                              aria-label={deleteLabel}
                            >
                              <TrashIcon aria-hidden="true" className="w-4 h-4" />
                            </button>
                          </div>
                        </td>
                      );

                    default:
                      return null;
                  }
                };

                let rowHighlightClass = '';
                if (isRowHighlighted) {
                  rowHighlightClass = 'bg-primary/5';
                }

                return (
                  <tr
                    key={prompt.id}
                    data-selected={rowSelectedAttr}
                    draggable={Boolean(onMovePrompt)}
                    onClick={() => {
                      if (selection.active) {
                        return;
                      }
                      onSelect(prompt.id);
                    }}
                    onDragStart={(event) => handleDragStart(event, prompt.id)}
                    onDragEnd={resetDropState}
                    onDragOver={(event) => updateDropTarget(event, prompt.id)}
                    onDragEnter={(event) => updateDropTarget(event, prompt.id)}
                    onDragLeave={handleDragLeave}
                    onDrop={(event) => handleDrop(event, prompt.id)}
                    onContextMenu={(e) => onContextMenu(e, prompt)}
                    className={`group border-b border-border/50 hover:bg-accent transition-colors ${rowHighlightClass} ${
                      draggingId === prompt.id ? 'opacity-50' : ''
                    } ${
                      dropTargetId === prompt.id && dropPosition === 'inside'
                        ? 'bg-primary/10 outline outline-2 outline-primary/30 outline-offset-[-2px]'
                        : ''
                    } ${
                      dropTargetId === prompt.id && dropPosition === 'before'
                        ? 'border-t-2 border-t-primary'
                        : ''
                    } ${
                      dropTargetId === prompt.id && dropPosition === 'after'
                        ? 'border-b-2 border-b-primary'
                        : ''
                    }`}
                  >
                    {visibleColumns.map(renderCell)}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        {prompts.length === 0 && (
          <div className="flex items-center justify-center h-40 text-muted-foreground rounded-xl border border-border app-wallpaper-surface mt-2">
            <PromptListEmptyState />
          </div>
        )}
      </div>

      {/* Pagination */}
      {/* 分页 */}
      {prompts.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border px-5 py-4">
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <span>{t('prompt.promptCount', { count: prompts.length })}</span>
          </div>

          <div className="flex items-center gap-4">
            {/* Page size */}
            {/* 每页条数 */}
            <div className="flex items-center gap-2 text-sm">
              <span className="text-muted-foreground">{t('prompt.pageSize') || '每页'}</span>
              <select
                value={pageSize}
                aria-label={t('prompt.pageSize', 'Per page')}
                onChange={(e) => {
                  setPageSize(Number(e.target.value));
                }}
                className="px-2 py-1 rounded-md bg-muted border border-border text-foreground text-sm"
              >
                {PAGE_SIZE_OPTIONS.map((size) => (
                  <option key={size} value={size}>{size}</option>
                ))}
              </select>
            </div>

            {/* Page navigation */}
            {/* 页码 */}
            <div className="flex items-center gap-1">
	              <button
	                type="button"
	                onClick={() => goToPage(currentPage - 1)}
	                disabled={currentPage === 1}
                aria-label={t('prompt.previousPage', 'Previous page')}
                className="p-1.5 rounded-md hover:bg-accent disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
              >
                <ChevronLeftIcon aria-hidden="true" className="w-4 h-4" />
              </button>

              <div className="flex items-center gap-1">
                {Array.from({ length: Math.min(5, totalPages) }, (_, i) => {
                  let page: number;
                  if (totalPages <= 5) {
                    page = i + 1;
                  } else if (currentPage <= 3) {
                    page = i + 1;
                  } else if (currentPage >= totalPages - 2) {
                    page = totalPages - 4 + i;
                  } else {
                    page = currentPage - 2 + i;
                  }
                  return (
	                    <button
	                      key={page}
	                      type="button"
	                      onClick={() => goToPage(page)}
                      aria-label={t('prompt.pageNumber', {
                        page,
                        defaultValue: 'Page {{page}}',
                      })}
                      aria-current={currentPage === page ? 'page' : undefined}
                      className={`w-8 h-8 rounded-md text-sm transition-colors ${currentPage === page
                        ? 'bg-primary text-white'
                        : 'hover:bg-accent'
                        }`}
                    >
                      {page}
                    </button>
                  );
                })}
              </div>

	              <button
	                type="button"
	                onClick={() => goToPage(currentPage + 1)}
	                disabled={currentPage === totalPages}
                aria-label={t('prompt.nextPage', 'Next page')}
                className="p-1.5 rounded-md hover:bg-accent disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
              >
                <ChevronRightIcon aria-hidden="true" className="w-4 h-4" />
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
