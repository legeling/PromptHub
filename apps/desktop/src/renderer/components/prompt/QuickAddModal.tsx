import { capturePromptUpdateCondition, type PromptUpdateCondition } from "@prompthub/shared/utils/prompt-update-condition";
import { filterUnlockedPrompts } from "@prompthub/shared/utils/folder-visibility";
import { useAnalysisFeedback } from "./useAnalysisFeedback";
import { AIResponseError } from "../../services/ai-failure";
import { usePromptMediaManager } from "./usePromptMediaManager";
import { PromptReferenceImages } from "./PromptReferenceImages";
import { PromptTypePicker } from "./PromptTypePicker";
import type { Prompt, PromptType } from "@prompthub/shared/types";
import { useState, useRef, useEffect, useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import {
  SparklesIcon,
  XIcon,
  Loader2Icon,
  Wand2Icon,
} from "lucide-react";
import { useSettingsStore } from "../../stores/settings.store";
import { useFolderStore } from "../../stores/folder.store";
import { usePromptStore } from "../../stores/prompt.store";
import { chatCompletion } from "../../services/ai";
import { renderFolderIcon } from "../layout/folderIconHelper";
import { Select } from "../ui/Select";
import { UnsavedChangesDialog } from "../ui/UnsavedChangesDialog";
import { useToast } from "../ui/Toast";
import {
  buildQuickAddAnalysisPrompt,
  buildQuickAddGeneratePrompt,
  getQuickAddFallbackTitle,
  parseQuickAddAnalysisResult,
  parseQuickAddGeneratedDraft,
  type QuickAddMode,
  resolveQuickAddAnalysisConfig,
} from "./quick-add-utils";

interface QuickAddModalProps {
  isOpen: boolean;
  onClose: () => void;
  onCreate: (data: {
    title: string;
    userPrompt: string;
    systemPrompt?: string;
    description?: string;
    folderId?: string;
    promptType?: PromptType;
    tags?: string[];
    images?: string[];
    videos?: string[];
  }) => Promise<(Pick<Prompt, "id"> & PromptUpdateCondition) | null | undefined>;
  defaultPromptType?: PromptType;
  initialMode?: QuickAddMode;
}

export function QuickAddModal(props: QuickAddModalProps): JSX.Element | null {
  return props.isOpen ? <QuickAddDialog {...props} /> : null;
}

function QuickAddDialog({
  isOpen,
  onClose,
  onCreate,
  defaultPromptType,
  initialMode = "analyze",
}: QuickAddModalProps) {
  const { t } = useTranslation();
  const feedback = useAnalysisFeedback();
  const { showToast } = useToast();
  const media = usePromptMediaManager({ isOpen, translate: (key, fallback) => t(key, fallback), showToast });
  const [picking, setPicking] = useState(false);
  const pickMedia = async (pick: () => Promise<void>) => {
    setPicking(true);
    try { await pick(); } finally { setPicking(false); }
  };
  const folders = useFolderStore((state) => state.folders);
  const unlockedFolderIds = useFolderStore((state) => state.unlockedFolderIds);
  const aiModels = useSettingsStore((state) => state.aiModels);
  const scenarioModelDefaults = useSettingsStore(
    (state) => state.scenarioModelDefaults,
  );
  const modelRouteDefaults = useSettingsStore((state) => state.modelRouteDefaults);
  const aiProvider = useSettingsStore((state) => state.aiProvider);
  const aiApiProtocol = useSettingsStore((state) => state.aiApiProtocol);
  const aiApiKey = useSettingsStore((state) => state.aiApiKey);
  const aiApiUrl = useSettingsStore((state) => state.aiApiUrl);
  const aiModel = useSettingsStore((state) => state.aiModel);
  const prompts = usePromptStore((state) => state.prompts);

  const [promptText, setPromptText] = useState("");
  const [mode, setMode] = useState<QuickAddMode>("analyze");
  const [selectedPromptType, setSelectedPromptType] = useState<PromptType>(
    defaultPromptType || "text",
  );
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [selectedFolderId, setSelectedFolderId] = useState<string | undefined>(
    undefined,
  );
  const [showUnsavedDialog, setShowUnsavedDialog] = useState(false);

  let suggestedImageNamePrefix: string | undefined;
  if (promptText.trim().length > 0) {
    suggestedImageNamePrefix = getQuickAddFallbackTitle(promptText);
  }

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const focusTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isMountedRef = useRef(true);
  const isOpenRef = useRef(isOpen);
  const modalSessionRef = useRef(0);
  const submittingRef = useRef(false);

  const analysisConfig = useMemo(
    () =>
      resolveQuickAddAnalysisConfig({
        aiModels,
        scenarioModelDefaults,
        modelRouteDefaults,
        aiProvider,
        aiApiProtocol,
        aiApiKey,
        aiApiUrl,
        aiModel,
      }),
    [
      aiApiKey,
      aiApiProtocol,
      aiApiUrl,
      aiModel,
      aiModels,
      aiProvider,
      modelRouteDefaults,
      scenarioModelDefaults,
    ],
  );

  // Check unsaved changes
  const hasUnsavedChanges = useCallback(() => {
    return Boolean(promptText.trim() || media.images.length || media.videos.length);
  }, [promptText, media.images.length, media.videos.length]);

  // Handle close request with guard
  const handleCloseRequest = useCallback(() => {
    if (hasUnsavedChanges()) {
      setShowUnsavedDialog(true);
    } else {
      onClose();
    }
  }, [hasUnsavedChanges, onClose]);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      isOpenRef.current = false;
      modalSessionRef.current += 1;
    };
  }, []);

  useEffect(() => {
    isOpenRef.current = isOpen;
    modalSessionRef.current += 1;
  }, [isOpen]);

  const canApplyAsyncResult = useCallback(
    (session: number) =>
      isMountedRef.current &&
      isOpenRef.current &&
      modalSessionRef.current === session,
    [],
  );

  // Reset state when modal opens
  useEffect(() => {
    if (!isOpen) {
      return;
    }

    setPromptText("");
    setMode(initialMode);
    setSelectedPromptType(defaultPromptType || "text");
    setSelectedFolderId(undefined);
    setIsSubmitting(false);
    if (focusTimerRef.current) {
      clearTimeout(focusTimerRef.current);
    }
    focusTimerRef.current = setTimeout(() => {
      textareaRef.current?.focus();
      focusTimerRef.current = null;
    }, 100);

    return () => {
      if (focusTimerRef.current) {
        clearTimeout(focusTimerRef.current);
        focusTimerRef.current = null;
      }
    };
  }, [defaultPromptType, initialMode, isOpen]);

  const handleCreate = async () => {
    if (submittingRef.current) return;
    submittingRef.current = true;
    const session = modalSessionRef.current;
    try {
      await createPrompt();
    } catch (error) {
      console.error("Quick Add creation failed:", error);
      showToast(t("quickAdd.createFailed"), "error");
    } finally {
      submittingRef.current = false;
      if (canApplyAsyncResult(session)) setIsSubmitting(false);
    }
  };

  const createPrompt = async () => {

    if (!analysisConfig) {
      showToast(t("quickAdd.noAiConfigDesc"), "error");
      return;
    }

    setIsSubmitting(true);

    const folderNames = folders.map((f) => f.name).join(", ");
    const unlockedPrompts = filterUnlockedPrompts(
      prompts,
      folders,
      unlockedFolderIds,
    );
    const existingTags = [
      ...new Set(unlockedPrompts.flatMap((p) => p.tags || [])),
    ].sort();
    const tagsString = existingTags.length > 0 ? existingTags.join(", ") : "无现有标签";

    const resolveMatchedFolderId = (suggestedFolder?: string | null) => {
      if (selectedFolderId) {
        return selectedFolderId;
      }

      if (!suggestedFolder) {
        return undefined;
      }

      const matchedFolder = folders.find(
        (folder) =>
          folder.name.toLowerCase().includes(suggestedFolder.toLowerCase()) ||
          suggestedFolder.toLowerCase().includes(folder.name.toLowerCase()),
      );

      return matchedFolder?.id;
    };

    if (!promptText.trim()) {
      setIsSubmitting(false);
      return;
    }

    if (mode === "generate") {
      const generateSession = modalSessionRef.current;
      try {
        const generationPrompt = buildQuickAddGeneratePrompt(
          promptText,
          { folderNames, tagsString },
          selectedPromptType,
        );

        const aiResult = await chatCompletion(
          analysisConfig,
          [{ role: "user", content: generationPrompt }],
          { temperature: 0.6 },
        );

        if (!canApplyAsyncResult(generateSession)) {
          return;
        }

        const generatedDraft = parseQuickAddGeneratedDraft(
          aiResult.content,
          selectedPromptType,
          t("prompt.newPrompt"),
        );

        if (!generatedDraft) {
          if (!canApplyAsyncResult(generateSession)) {
            return;
          }
          showToast(t("quickAdd.parseError"), "error");
          setIsSubmitting(false);
          return;
        }

        if (!canApplyAsyncResult(generateSession)) {
          return;
        }

        await feedback.save(async () => {
          const createdPrompt = await onCreate({
            title: generatedDraft.title,
            userPrompt: generatedDraft.userPrompt,
            systemPrompt: generatedDraft.systemPrompt,
            description: generatedDraft.description,
            folderId: resolveMatchedFolderId(generatedDraft.suggestedFolder),
            promptType: generatedDraft.promptType,
            ...(media.images.length ? { images: media.images } : {}),
            ...(media.videos.length ? { videos: media.videos } : {}),
            tags: generatedDraft.tags,
          });

          if (!canApplyAsyncResult(generateSession)) {
            return;
          }

          if (!createdPrompt) throw new Error("Creation failed");
          onClose();
        });
      } catch (err) {
        if (!canApplyAsyncResult(generateSession)) {
          return;
        }
        feedback.report(err);
      } finally {
        if (canApplyAsyncResult(generateSession)) {
          setIsSubmitting(false);
        }
      }

      return;
    }

    // Persist a usable title before starting AI. A closed renderer or a failed
    // request must never leave a transient progress label in durable data.
    const title = getQuickAddFallbackTitle(promptText, t("prompt.newPrompt"));
    const session = modalSessionRef.current;
    const createdPrompt = await onCreate({
      title,
      userPrompt: promptText,
      folderId: selectedFolderId,
      promptType: selectedPromptType,
      ...(media.images.length ? { images: media.images } : {}),
      ...(media.videos.length ? { videos: media.videos } : {}),
    });

    if (!createdPrompt) {
      showToast(t("quickAdd.createFailed"), "error");
      setIsSubmitting(false);
      return;
    }

    if (canApplyAsyncResult(session)) onClose();

    // Each invocation keeps its own input and record ID across modal reopenings.
    const expected = capturePromptUpdateCondition(createdPrompt);
    const analyzeSavedPrompt = async () => {
      let parsedResult;
      try {
        const analysisPrompt = buildQuickAddAnalysisPrompt(promptText, {
          folderNames,
          tagsString,
        });
        const aiResult = await chatCompletion(
          analysisConfig,
          [{ role: "user", content: analysisPrompt }],
          { temperature: 0.3 },
        );

        parsedResult = parseQuickAddAnalysisResult(aiResult.content);
        if (!parsedResult) throw new AIResponseError("Missing title");
      } catch (err) {
        feedback.report(err, {saved: true, retry: () => void analyzeSavedPrompt()});
        return;
      }

      await feedback.save(async () => {
        await usePromptStore.getState().updatePrompt(createdPrompt.id, {
          title: parsedResult.title,
          systemPrompt: parsedResult.systemPrompt,
          description: parsedResult.description,
          folderId: resolveMatchedFolderId(parsedResult.suggestedFolder),
          tags: parsedResult.tags,
        }, expected);
      }, t("quickAdd.analysisSaveFailed", { title }));
    };
    await analyzeSavedPrompt();
  };

  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center animate-in fade-in duration-base ease-enter">
      <div
        data-testid="quick-add-backdrop"
        role="presentation"
        aria-hidden="true"
        className="absolute inset-0 bg-black/50 backdrop-blur-sm animate-in fade-in duration-base ease-enter"
        onClick={handleCloseRequest}
      />

      <div className="relative w-full max-w-2xl max-h-[min(760px,calc(100vh-32px))] mx-4 app-wallpaper-panel-strong rounded-2xl shadow-2xl border border-border overflow-hidden flex flex-col animate-in fade-in zoom-in-95 slide-in-from-bottom-2 duration-base ease-enter">
        <div className="flex items-center justify-between px-6 py-4 border-b border-border">
          <div className="flex items-center gap-2">
            <SparklesIcon className="w-5 h-5 text-primary" aria-hidden="true" />
            <h2 className="text-lg font-semibold">
              {t("quickAdd.title") || "快速添加 Prompt"}
            </h2>
          </div>
          <button
            type="button"
            onClick={handleCloseRequest}
            aria-label={t("common.close", "Close")}
            className="p-1.5 rounded-lg text-muted-foreground hover:text-foreground hover:bg-accent transition-colors"
          >
            <XIcon className="w-5 h-5" aria-hidden="true" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-6 space-y-5">
          <div className="flex items-center gap-2 rounded-xl bg-muted/30 p-1 w-fit">
            <button
              type="button"
              onClick={() => setMode("analyze")}
              aria-pressed={mode === "analyze"}
              className={`rounded-lg px-3 py-1.5 text-sm font-medium transition-colors ${
                mode === "analyze"
                  ? "bg-background text-foreground shadow-sm"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              {t("quickAdd.modeAnalyze") || "分析已有内容"}
            </button>
            <button
              type="button"
              onClick={() => setMode("generate")}
              aria-pressed={mode === "generate"}
              className={`rounded-lg px-3 py-1.5 text-sm font-medium transition-colors ${
                mode === "generate"
                  ? "bg-background text-foreground shadow-sm"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              {t("quickAdd.modeGenerate") || "AI 生成 Prompt"}
            </button>
          </div>

          <div className="space-y-2.5">
            <label className="text-sm font-medium text-muted-foreground">
              {mode === "generate"
                  ? t("quickAdd.generatePromptRequest") || "描述你想要的 Prompt"
                  : t("quickAdd.pastePrompt") || "粘贴你的 Prompt"}
              <span className="ml-1 text-destructive">*</span>
            </label>
            <textarea
              ref={textareaRef}
              value={promptText}
              onChange={(e) => setPromptText(e.target.value)}
              aria-label={
                mode === "generate"
                    ? t("quickAdd.generatePromptRequest") || "描述你想要的 Prompt"
                    : t("quickAdd.pastePrompt") || "粘贴你的 Prompt"
              }
              placeholder={
                mode === "generate"
                    ? t("quickAdd.generatePlaceholder") ||
                      "例如：帮我生成一个用于写小红书标题的 Prompt，语气年轻、有网感，输出 10 个备选标题。"
                    : t("quickAdd.placeholder") || "在这里粘贴你的 Prompt 内容..."
              }
              className="w-full min-h-[220px] px-4 py-3 rounded-xl border border-border bg-background text-foreground placeholder:text-muted-foreground resize-y focus:outline-none focus:ring-2 focus:ring-primary/50 transition-all text-sm leading-relaxed"
            />
            {mode === "generate" && (
              <p className="text-xs text-muted-foreground leading-relaxed">
                {t("quickAdd.modeGenerateDesc") ||
                  "描述你的目标，让 AI 直接生成一份可保存的 Prompt 草稿"}
              </p>
            )}
          </div>

          <div className="grid gap-4 md:grid-cols-2">
            <div className="space-y-2">
              <label className="text-sm font-medium text-muted-foreground">
                {t("prompt.type", "Prompt Type")}
              </label>
              <PromptTypePicker value={selectedPromptType} onChange={setSelectedPromptType} />
            </div>

            <div className="space-y-2">
              <label className="text-sm font-medium text-muted-foreground">
                {t("prompt.folderOptional") || "保存到文件夹（可选）"}
              </label>
              <Select
                value={selectedFolderId || ""}
                onChange={(value) => setSelectedFolderId(value || undefined)}
                placeholder={t("quickAdd.smartFolder") || "AI 智能分类"}
                options={[
                  {
                    value: "",
                    label: (
                      <div className="flex items-center gap-2">
                        <Wand2Icon
                          className="w-4 h-4 shrink-0 text-primary"
                          aria-hidden="true"
                        />
                        <span>{t("quickAdd.smartFolder") || "AI 智能分类"}</span>
                      </div>
                    ),
                    labelText: t("quickAdd.smartFolder") || "AI 智能分类",
                  },
                  ...folders.map((folder) => ({
                    value: folder.id,
                    label: (
                      <div className="flex items-center gap-2 min-w-0">
                        <span
                          className="shrink-0 flex items-center justify-center w-4 h-4 text-muted-foreground"
                          aria-hidden="true"
                        >
                          {renderFolderIcon(folder.icon)}
                        </span>
                        <span className="truncate">{folder.name}</span>
                      </div>
                    ),
                    labelText: folder.name,
                  })),
                ]}
              />
            </div>
          </div>
          <fieldset disabled={isSubmitting || picking} className="mt-3 flex flex-wrap items-center gap-2 text-sm">
            <legend className="mb-1 text-muted-foreground">{t("prompt.referenceMedia")}</legend>
            <button className="rounded-lg border px-3 py-1" type="button" onClick={() => void pickMedia(media.handleSelectImage)}>{t("videoTest.addImages")}</button>
            <button className="rounded-lg border px-3 py-1" type="button" onClick={() => void pickMedia(media.handleSelectVideo)}>{t("prompt.uploadVideo")}</button>
            <PromptReferenceImages
              images={media.images}
              onRemove={media.handleRemoveImage}
              suggestedNamePrefix={suggestedImageNamePrefix}
            />
            {media.videos.map((name, index) => <button key={name + index} type="button" title={t("common.remove")} onClick={() => media.handleRemoveVideo(index)}>{name} ×</button>)}
          </fieldset>
        </div>

        <div className="flex items-center justify-end gap-3 px-6 py-4 border-t border-border bg-muted/20">
          <button
            type="button"
            onClick={handleCloseRequest}
            className="px-4 py-2 rounded-lg text-sm text-muted-foreground hover:text-foreground hover:bg-accent transition-colors"
          >
            {t("common.cancel") || "取消"}
          </button>
          <button
            type="button"
            onClick={handleCreate}
            disabled={isSubmitting || picking || media.isPasting || !promptText.trim()}
            className="flex items-center gap-2 px-6 py-2 rounded-lg bg-primary text-white font-medium hover:bg-primary/90 transition-all disabled:opacity-50 active:scale-press-in shadow-lg shadow-primary/20"
          >
            {isSubmitting && (
              <Loader2Icon
                className="w-4 h-4 animate-spin"
                aria-hidden="true"
              />
            )}
            {mode === "generate"
                ? t("quickAdd.generateAndCreate") || "生成并创建"
                : t("quickAdd.create") || "立即创建"}
          </button>
        </div>
      </div>
      <UnsavedChangesDialog
        isOpen={showUnsavedDialog}
        onClose={() => setShowUnsavedDialog(false)}
        onSave={() => {
          setShowUnsavedDialog(false);
          handleCreate();
        }}
        onDiscard={() => {
          setShowUnsavedDialog(false);
          onClose();
        }}
      />
    </div>
  );
}
