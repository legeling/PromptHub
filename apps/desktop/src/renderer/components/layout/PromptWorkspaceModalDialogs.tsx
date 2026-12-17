import { lazy, Suspense, useMemo } from "react";
import {
  filterUnlockedPrompts,
  isPromptLockedByPrivatePolicy,
} from "@prompthub/shared/utils/folder-visibility";
import { filterRelationsForVisiblePrompts } from "../../services/prompt-filter";
import { useFolderStore } from "../../stores/folder.store";
import { usePromptStore } from "../../stores/prompt.store";
import type { PromptWorkspaceDialogsProps } from "./prompt-workspace-dialog-types";

const VideoPromptTestModal = lazy(() => import("../prompt/VideoPromptTestModal").then(m => ({ default: m.VideoPromptTestModal })));
const AiTestModal = lazy(() =>
  import("../prompt/AiTestModal").then((module) => ({
    default: module.AiTestModal,
  })),
);
const PromptDetailModal = lazy(() =>
  import("../prompt/PromptDetailModal").then((module) => ({
    default: module.PromptDetailModal,
  })),
);
const QuickTagModal = lazy(() =>
  import("../prompt/QuickTagModal").then((module) => ({
    default: module.QuickTagModal,
  })),
);

function PromptAiTestDialog({
  aiTestInitialMode,
  aiTestPrompt,
  handleSaveAiResponse,
  handleUsageIncrement,
  isAiTestModalOpen,
  setAiTestPrompt,
  setIsAiTestModalOpen,
}: Pick<
  PromptWorkspaceDialogsProps,
  | "aiTestInitialMode"
  | "aiTestPrompt"
  | "handleSaveAiResponse"
  | "handleUsageIncrement"
  | "isAiTestModalOpen"
  | "setAiTestPrompt"
  | "setIsAiTestModalOpen"
>) {
  const updatePrompt = usePromptStore((state) => state.updatePrompt);
  if (!isAiTestModalOpen) return null;
  if (aiTestPrompt?.promptType === "video") {
    return <Suspense fallback={null}><VideoPromptTestModal key={aiTestPrompt.id} prompt={aiTestPrompt}
      onClose={() => { setIsAiTestModalOpen(false); setAiTestPrompt(null); }} /></Suspense>;
  }
  return (
    <Suspense fallback={null}>
      <AiTestModal
        isOpen
        onClose={() => {
          setIsAiTestModalOpen(false);
          setAiTestPrompt(null);
        }}
        prompt={aiTestPrompt}
        initialMode={aiTestInitialMode}
        onUsageIncrement={handleUsageIncrement}
        onSaveResponse={handleSaveAiResponse}
        onAddImage={(fileName) =>
          addGeneratedImage(
            fileName,
            aiTestPrompt,
            updatePrompt,
            setAiTestPrompt,
          )
        }
      />
    </Suspense>
  );
}

async function addGeneratedImage(
  fileName: string,
  prompt: PromptWorkspaceDialogsProps["aiTestPrompt"],
  updatePrompt: ReturnType<typeof usePromptStore.getState>["updatePrompt"],
  setPrompt: PromptWorkspaceDialogsProps["setAiTestPrompt"],
) {
  if (!prompt) return;
  const images = [...(prompt.images || []), fileName];
  await updatePrompt(prompt.id, { images });
  setPrompt({ ...prompt, images });
}

function PromptDetailDialog({
  detailPrompt,
  handleCopyPrompt,
  isDetailModalOpen,
  onCreateRelation,
  onDeleteRelation,
  onDetachPrompt,
  onRevealPrompt,
  setDetailPrompt,
  setEditingPrompt,
  setIsDetailModalOpen,
}: Pick<
  PromptWorkspaceDialogsProps,
  | "detailPrompt"
  | "handleCopyPrompt"
  | "isDetailModalOpen"
  | "onCreateRelation"
  | "onDeleteRelation"
  | "onDetachPrompt"
  | "onRevealPrompt"
  | "setDetailPrompt"
  | "setEditingPrompt"
  | "setIsDetailModalOpen"
>) {
  const allPrompts = usePromptStore((state) => state.prompts);
  const allRelations = usePromptStore((state) => state.relations ?? []);
  const folders = useFolderStore((state) => state.folders);
  const unlockedFolderIds = useFolderStore((state) => state.unlockedFolderIds);
  const prompts = useMemo(
    () => filterUnlockedPrompts(allPrompts, folders, unlockedFolderIds),
    [allPrompts, folders, unlockedFolderIds],
  );
  const relations = useMemo(() => {
    const unlockedIds = new Set(prompts.map((item) => item.id));
    return filterRelationsForVisiblePrompts(allRelations, unlockedIds);
  }, [allRelations, prompts]);
  if (!isDetailModalOpen) return null;
  if (
    detailPrompt &&
    isPromptLockedByPrivatePolicy(detailPrompt, folders, unlockedFolderIds)
  ) {
    return null;
  }
  return (
    <Suspense fallback={null}>
      <PromptDetailModal
        isOpen
        onClose={() => closePromptDetail(setIsDetailModalOpen, setDetailPrompt)}
        prompt={detailPrompt}
        onCopy={handleCopyPrompt}
        onEdit={setEditingPrompt}
        onQuickRewriteEdit={setEditingPrompt}
        prompts={prompts}
        relations={relations}
        onCreateRelation={onCreateRelation}
        onDeleteRelation={onDeleteRelation}
        onDetachPrompt={onDetachPrompt}
        onSelectPrompt={onRevealPrompt}
      />
    </Suspense>
  );
}

function closePromptDetail(
  setOpen: PromptWorkspaceDialogsProps["setIsDetailModalOpen"],
  setPrompt: PromptWorkspaceDialogsProps["setDetailPrompt"],
) {
  setOpen(false);
  setPrompt(null);
}

function PromptQuickTagDialog({
  quickTagPrompts,
  setQuickTagPrompts,
}: Pick<
  PromptWorkspaceDialogsProps,
  "quickTagPrompts" | "setQuickTagPrompts"
>) {
  if (quickTagPrompts.length === 0) return null;
  return (
    <Suspense fallback={null}>
      <QuickTagModal
        isOpen
        onClose={() => setQuickTagPrompts([])}
        prompts={quickTagPrompts}
      />
    </Suspense>
  );
}

export function PromptWorkspaceModalDialogs(
  props: PromptWorkspaceDialogsProps,
) {
  return (
    <>
      <PromptAiTestDialog {...props} />
      <PromptDetailDialog {...props} />
      <PromptQuickTagDialog {...props} />
    </>
  );
}
