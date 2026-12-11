import { CSSProperties, HTMLAttributes, MouseEvent, forwardRef } from 'react';
import { useSortable } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { ChevronRightIcon, EyeOffIcon, MoreHorizontalIcon, LockIcon } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { Folder } from '@prompthub/shared/types';
import { renderFolderIcon } from '../folderIconHelper';
import { indentationWidth } from './utilities';

export interface SortableTreeItemProps extends Omit<HTMLAttributes<HTMLLIElement>, 'id'> {
  id: string;
  folder: Folder;
  depth: number;
  indentationWidth: number;
  indicator?: boolean;
  collapsed?: boolean;
  hasChildren?: boolean;
  isExpanded?: boolean;
  isActive?: boolean;
  isLocked?: boolean;
  isHiddenInAll?: boolean;
  promptCount?: number;
  onSelect?: () => void;
  onEdit?: () => void;
  onFolderContextMenu?: (event: MouseEvent, folder: Folder) => void;
  onToggleExpand?: () => void;
  style?: CSSProperties;
}

export const SortableTreeItem = forwardRef<HTMLLIElement, SortableTreeItemProps>(
  ({
    id,
    folder,
    depth,
    indentationWidth,
    indicator,
    collapsed,
    hasChildren,
    isExpanded,
    isActive,
    isLocked,
    isHiddenInAll,
    promptCount = 0,
    onSelect,
    onEdit,
    onFolderContextMenu,
    onToggleExpand,
    style: styleProp,
    ...props
  }, ref) => {
    const { t } = useTranslation();
    const {
      attributes,
      listeners,
      setNodeRef,
      transform,
      transition,
      isDragging,
    } = useSortable({ id });

    const style: CSSProperties = {
      transform: CSS.Transform.toString(transform),
      transition,
      ...styleProp,
    };

    const paddingLeft = collapsed ? 0 : depth * indentationWidth;
    const hiddenInAllLabel = t(
      'folder.hiddenInAllBadge',
      'Hidden in All Prompts',
    );
    const handleContextMenu = (event: MouseEvent<HTMLDivElement>) => {
      if (!onFolderContextMenu) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      onFolderContextMenu(event, folder);
    };

    return (
      <li
        ref={setNodeRef}
        style={style}
        data-tree-item
        className={`list-none box-border mb-0.5 relative select-none transition-opacity duration-quick ${isDragging ? 'z-50 opacity-0' : 'opacity-100'}`}
        {...props}
      >
        <div
          {...attributes}
          {...listeners}
          onContextMenu={handleContextMenu}
          className={`
            group/folder relative flex items-center transition-[background-color] duration-base rounded-lg min-h-[32px] cursor-default
            ${isActive
              ? 'bg-sidebar-accent text-sidebar-foreground'
              : 'text-sidebar-foreground/70 hover:bg-sidebar-accent/50 hover:text-sidebar-foreground'
            }
            ${collapsed ? 'justify-center px-0' : ''}
          `}
          style={{
            paddingLeft: collapsed ? 0 : paddingLeft + 8,
          }}
        >
          {/* 1. Collapse/Expand Arrow - Larger hit area */}
          {!collapsed && (
            <div className="flex items-center justify-center w-6 h-6 shrink-0 mr-0.5 relative z-30">
              {hasChildren && (
                <button
                  type="button"
                  aria-label={isExpanded ? t('common.collapse', 'Collapse') : t('common.expand', 'Expand')}
                  aria-expanded={isExpanded}
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.stopPropagation();
                    onToggleExpand?.();
                  }}
                  className="p-1 rounded hover:bg-black/10 dark:hover:bg-white/10 cursor-pointer transition-colors"
                >
                  <ChevronRightIcon
                    aria-hidden="true"
                    className={`
                      w-4 h-4 transition-transform duration-base text-sidebar-foreground/40
                      ${isExpanded ? 'rotate-90' : ''}
                    `}
                  />
                </button>
              )}
            </div>
          )}

          {/* 2. Folder Content */}
          <button
            type="button"
            aria-pressed={isActive}
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              onSelect?.();
            }}
            className={`
              flex-1 flex items-center gap-2 py-1.5 rounded-lg text-left text-sm select-none overflow-hidden outline-none focus-visible:ring-2 focus-visible:ring-primary/40
              ${collapsed ? 'flex-col justify-center gap-1' : ''}
            `}
          >
            <span
              aria-hidden="true"
              className="text-base flex items-center justify-center w-5 h-5 shrink-0"
            >
              {renderFolderIcon(folder.icon)}
            </span>

            {!collapsed ? (
              <div className="flex-1 flex items-center gap-1 min-w-0">
                <span className="truncate font-normal tracking-tight">
                  {folder.name}
                </span>
                {isLocked && <LockIcon aria-hidden="true" className="w-3 h-3 flex-shrink-0 text-muted-foreground/70" />}
                {!isLocked && isHiddenInAll && (
                  <span
                    className="inline-flex shrink-0 items-center text-muted-foreground/70"
                    title={hiddenInAllLabel}
                    aria-label={hiddenInAllLabel}
                  >
                    <EyeOffIcon aria-hidden="true" className="w-3 h-3" />
                  </span>
                )}
              </div>
            ) : (
              <span className="text-[10px] leading-none text-sidebar-foreground/60 max-w-full truncate">
                {folder.name.slice(0, 2)}
              </span>
            )}
          </button>

          {/* 3. Direct prompt count + edit button */}
          {!collapsed && (
            <div className="mr-1 flex shrink-0 items-center gap-0.5">
              {promptCount > 0 && (
                <span
                  className="min-w-4 rounded-full px-1 text-center text-[10px] leading-4 text-sidebar-foreground/40"
                  aria-label={`${promptCount}`}
                >
                  {promptCount}
                </span>
              )}
              <button
                type="button"
                aria-label={t('folder.edit', 'Edit Folder')}
                onPointerDown={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation();
                  onEdit?.();
                }}
                className={`
                  p-1.5 rounded opacity-0 group-hover/folder:opacity-100 hover:bg-black/5 dark:hover:bg-white/5 transition-all z-30
                  ${isActive ? 'opacity-60' : ''}
                `}
              >
                <MoreHorizontalIcon aria-hidden="true" className="w-4 h-4 text-sidebar-foreground/50" />
              </button>
            </div>
          )}
        </div>
      </li>
    );
  }
);
