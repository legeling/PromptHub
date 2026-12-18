import { Suspense, lazy } from "react";
import { Spinner } from "../ui/Spinner";
import { PromptListHeader } from "../prompt/PromptListHeader";
import type {
  PromptSummary,
  PromptRelation,
} from "@prompthub/shared/types";
import type { ViewMode } from "../../stores/prompt.store";

const PromptTableView = lazy(() =>
  import("../prompt/PromptTableView").then((m) => ({
    default: m.PromptTableView,
  })),
);
const PromptGalleryView = lazy(() =>
  import("../prompt/PromptGalleryView").then((m) => ({
    default: m.PromptGalleryView,
  })),
);
const PromptKanbanView = lazy(() =>
  import("../prompt/PromptKanbanView").then((m) => ({
    default: m.PromptKanbanView,
  })),
);
const PromptGraphView = lazy(() =>
  import("../prompt/PromptGraphView").then((m) => ({
    default: m.PromptGraphView,
  })),
);
const ImageGenerationWorkbench = lazy(() =>
  import("./ImageGenerationWorkbench").then((module) => ({
    default: module.ImageGenerationWorkbench,
  })),
);
const PromptStoreView = lazy(() =>
  import("../prompt-store/PromptStoreView").then((module) => ({
    default: module.PromptStoreView,
  })),
);

const loadingFallback = (
  <div className="flex-1 flex items-center justify-center">
    <Spinner />
  </div>
);

/** Callbacks shared by table / gallery / kanban card views. */
export interface PromptCardActions {
  onSelect: (id: string) => void;
  onToggleFavorite: (id: string) => void;
  onCopy: (prompt: PromptSummary) => void;
  onEdit: (prompt: PromptSummary) => void;
  onDelete: (prompt: PromptSummary) => void;
  onAiTest: (prompt: PromptSummary, mode?: "single" | "compare" | "image") => void;
  onVersionHistory: (prompt: PromptSummary) => void;
  onViewDetail: (prompt: PromptSummary) => void;
  onContextMenu: (event: React.MouseEvent, prompt: PromptSummary) => void;
}

/** Extra callbacks/data only the table view consumes. */
export interface PromptTableActions {
  aiResults: Record<string, string>;
  collapsedPromptIds: Set<string>;
  onCollapsedPromptIdsChange: React.Dispatch<React.SetStateAction<Set<string>>>;
  onBatchFavorite: (ids: string[], favorite: boolean) => void;
  onBatchMove: (ids: string[], folderId: string | undefined) => void;
  onBatchDelete: (ids: string[]) => void;
  onBatchTags: (ids: string[]) => void;
  onMovePrompt: (
    sourceId: string,
    targetParentId: string | null,
    order: number,
  ) => void;
}

interface PromptViewContainersProps {
  viewMode: ViewMode;
  /** Prompt list projection (graph view). */
  prompts: PromptSummary[];
  relations: PromptRelation[];
  selectedId: string | null;
  onGraphSelectPrompt: (promptId: string) => void;
  /** Sorted list for table; visible (filtered) list for gallery/kanban. */
  sortedPrompts: PromptSummary[];
  visiblePrompts: PromptSummary[];
  batchPruningAllowedIdSet?: ReadonlySet<string>;
  highlightTerms: string[];
  searchQuery?: string;
  fullTextMatchedIds?: ReadonlySet<string>;
  cardActions: PromptCardActions;
  tableActions: PromptTableActions;
}

export function PromptViewContainers({
  viewMode,
  prompts,
  relations,
  selectedId,
  onGraphSelectPrompt,
  sortedPrompts,
  visiblePrompts,
  batchPruningAllowedIdSet,
  highlightTerms,
  searchQuery,
  fullTextMatchedIds,
  cardActions,
  tableActions,
}: PromptViewContainersProps) {
  if (viewMode === "card") return null;

  if (viewMode === "generation") {
    return (
      <div className="absolute inset-0 flex flex-col">
        <Suspense fallback={loadingFallback}>
          <ImageGenerationWorkbench />
        </Suspense>
      </div>
    );
  }

  if (viewMode === "store") {
    return (
      <div className="absolute inset-0 flex flex-col">
        <Suspense fallback={loadingFallback}>
          <PromptStoreView />
        </Suspense>
      </div>
    );
  }

  if (viewMode === "graph") {
    return (
      <div className="absolute inset-0 flex flex-col">
        <Suspense fallback={loadingFallback}>
          <PromptGraphView
            prompts={prompts}
            relations={relations}
            selectedPromptId={selectedId}
            onSelectPrompt={onGraphSelectPrompt}
          />
        </Suspense>
      </div>
    );
  }

  if (viewMode === "list") {
    return (
      <div
        data-testid="prompt-table-view"
        className="absolute inset-0 flex flex-col"
      >
        <PromptListHeader count={sortedPrompts.length} />
        <div className="flex-1 overflow-hidden">
          <Suspense fallback={loadingFallback}>
            <PromptTableView
              prompts={sortedPrompts}
              batchPruningAllowedIdSet={batchPruningAllowedIdSet}
              highlightTerms={highlightTerms}
              searchQuery={searchQuery}
              fullTextMatchedIds={fullTextMatchedIds}
              onSelect={cardActions.onSelect}
              onToggleFavorite={cardActions.onToggleFavorite}
              onCopy={cardActions.onCopy}
              onEdit={cardActions.onEdit}
              onDelete={cardActions.onDelete}
              onAiTest={cardActions.onAiTest}
              onVersionHistory={cardActions.onVersionHistory}
              onViewDetail={cardActions.onViewDetail}
              aiResults={tableActions.aiResults}
              collapsedPromptIds={tableActions.collapsedPromptIds}
              onCollapsedPromptIdsChange={
                tableActions.onCollapsedPromptIdsChange
              }
              onBatchFavorite={tableActions.onBatchFavorite}
              onBatchMove={tableActions.onBatchMove}
              onBatchDelete={tableActions.onBatchDelete}
              onBatchTags={tableActions.onBatchTags}
              onContextMenu={cardActions.onContextMenu}
              onMovePrompt={tableActions.onMovePrompt}
            />
          </Suspense>
        </div>
      </div>
    );
  }

  if (viewMode === "gallery") {
    return (
      <div
        data-testid="prompt-gallery-view"
        className="absolute inset-0 flex flex-col"
      >
        <PromptListHeader count={sortedPrompts.length} />
        <Suspense fallback={loadingFallback}>
          <PromptGalleryView
            prompts={visiblePrompts}
            batchPruningAllowedIdSet={batchPruningAllowedIdSet}
            highlightTerms={highlightTerms}
            onSelect={cardActions.onSelect}
            onToggleFavorite={cardActions.onToggleFavorite}
            onCopy={cardActions.onCopy}
            onEdit={cardActions.onEdit}
            onDelete={cardActions.onDelete}
            onAiTest={cardActions.onAiTest}
            onVersionHistory={cardActions.onVersionHistory}
            onViewDetail={cardActions.onViewDetail}
            onContextMenu={cardActions.onContextMenu}
            onBatchTags={tableActions.onBatchTags}
            onBatchFavorite={tableActions.onBatchFavorite}
            onBatchMove={tableActions.onBatchMove}
            onBatchDelete={tableActions.onBatchDelete}
          />
        </Suspense>
      </div>
    );
  }

  return (
    <div
      data-testid="prompt-kanban-view"
      className="absolute inset-0 flex flex-col"
    >
      <PromptListHeader count={sortedPrompts.length} />
      <Suspense fallback={loadingFallback}>
        <PromptKanbanView
          onBatchFavorite={tableActions.onBatchFavorite}
          onBatchMove={tableActions.onBatchMove}
          onBatchDelete={tableActions.onBatchDelete}
          onBatchTags={tableActions.onBatchTags}
          prompts={visiblePrompts}
          batchPruningAllowedIdSet={batchPruningAllowedIdSet}
          highlightTerms={highlightTerms}
          onSelect={cardActions.onSelect}
          onToggleFavorite={cardActions.onToggleFavorite}
          onCopy={cardActions.onCopy}
          onEdit={cardActions.onEdit}
          onDelete={cardActions.onDelete}
          onAiTest={cardActions.onAiTest}
          onVersionHistory={cardActions.onVersionHistory}
          onViewDetail={cardActions.onViewDetail}
          onContextMenu={cardActions.onContextMenu}
        />
      </Suspense>
    </div>
  );
}
