import { PromptTypePicker } from "./PromptTypePicker";
import type { PromptType } from "@prompthub/shared/types";
import { useWorkspaceDraft } from "../../hooks/useWorkspaceDraft";
import { useState, useEffect, useCallback, useMemo, useRef, useId } from "react";
import { hasPromptContent } from "@prompthub/shared/utils/prompt-content";
import { filterUnlockedPrompts } from "@prompthub/shared/utils/folder-visibility";
import { Modal, Button, Input, Textarea, UnsavedChangesDialog, CollapsibleSection } from "../ui";
import { PromptSourceNotesFields } from "./PromptSourceNotesFields";
import { Select } from "../ui/Select";
import {
  HashIcon,
  XIcon,
  ImageIcon,
  Maximize2Icon,
  Minimize2Icon,
  PlusIcon,
  GlobeIcon,
  PlayIcon,
  VideoIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  SaveIcon,
} from "lucide-react";
import { useFolderStore } from "../../stores/folder.store";
import {
  IMAGE_DOWNLOAD_MAX_MB,
  MEDIA_SAVE_MAX_MB,
} from "@prompthub/shared/constants";
import { usePromptStore } from "../../stores/prompt.store";
import { useSettingsStore } from "../../stores/settings.store";
import { useTranslation } from "react-i18next";
import { useToast } from "../ui/Toast";
import { renderFolderIcon } from "../layout/folderIconHelper";
import {
  buildPromptPayload,
  mergePromptTagCatalog,
  hasPromptFormChanges,
} from "./prompt-modal-utils";
import {
  usePromptMediaManager,
  type AddedPromptImagePayload,
} from "./usePromptMediaManager";
import { usePromptNativeFullscreen } from "./usePromptNativeFullscreen";
import { resolveLocalVideoSrc } from "../../utils/media-url";
import { PromptReferenceImages } from "./PromptReferenceImages";
import {
  IMAGE_METADATA_BANNER_MODE_CREATE,
  ImageMetadataDetectedBanner,
} from "./ImageMetadataDetectedBanner";
import {
  detectImageGenerationMetadata,
  mergeImageMetadataNotes,
  type DetectedImageGenerationMetadata,
} from "./image-generation-metadata-format";

const PROMPT_TYPE_IMAGE: PromptType = "image";

interface CreatePromptModalProps {
  isOpen: boolean;
  onClose: () => void;
  onCreate: (data: {
    title: string;
    description?: string;
    promptType?: PromptType;
    systemPrompt?: string;
    systemPromptEn?: string;
    userPrompt: string;
    userPromptEn?: string;
    tags: string[];
    images?: string[];
    videos?: string[];
    folderId?: string;
    source?: string;
    notes?: string;
  }) => void;
  defaultFolderId?: string;
  defaultPromptType?: PromptType;
}

export function CreatePromptModal({
  isOpen,
  onClose,
  onCreate,
  defaultFolderId,
  defaultPromptType,
}: CreatePromptModalProps) {
  const { t, i18n } = useTranslation();
  const { showToast } = useToast();
  const titleInputId = useId();
  const systemPromptInputId = useId();
  const systemPromptEnInputId = useId();
  const userPromptInputId = useId();
  const userPromptEnInputId = useId();
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [promptType, setPromptType] = useState<PromptType>(
    defaultPromptType || "text",
  );
  const [systemPrompt, setSystemPrompt] = useState("");
  const [systemPromptEn, setSystemPromptEn] = useState("");
  const [userPrompt, setUserPrompt] = useState("");
  const [userPromptEn, setUserPromptEn] = useState("");
  const [tags, setTags] = useState<string[]>([]);
  const [tagInput, setTagInput] = useState("");
  const [folderId, setFolderId] = useState<string>("");
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [showEnglishVersion, setShowEnglishVersion] = useState(false);
  const [source, setSource] = useState("");
  const [notes, setNotes] = useState("");
  const [showSourceSuggestions, setShowSourceSuggestions] = useState(false);
  const [showAttributes, setShowAttributes] = useState(false);
  const [userTab, setUserTab] = useState<"edit" | "preview">("edit");
  const [systemTab, setSystemTab] = useState<"edit" | "preview">("edit");
  const [showUnsavedDialog, setShowUnsavedDialog] = useState(false);
  const [detectedImageMetadata, setDetectedImageMetadata] =
    useState<DetectedImageGenerationMetadata | null>(null);
  const [showMetadataOverwriteChoice, setShowMetadataOverwriteChoice] =
    useState(false);
  const isMountedRef = useRef(true);
  const isOpenRef = useRef(isOpen);
  const lastAcceptedProbeRef = useRef<{ sessionId: number; probeSeq: number }>({
    sessionId: 0,
    probeSeq: 0,
  });
  const imagesRef = useRef<string[]>([]);
  const sourceSuggestionsCloseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const folders = useFolderStore((state) => state.folders);
  const unlockedFolderIds = useFolderStore((state) => state.unlockedFolderIds);
  const prompts = usePromptStore((state) => state.prompts);
  const promptTagCatalog = useSettingsStore((state) => state.promptTagCatalog);
  const sourceHistory = useSettingsStore((state) => state.sourceHistory);
  const addSourceHistory = useSettingsStore((state) => state.addSourceHistory);

  const clearSourceSuggestionsCloseTimer = useCallback(() => {
    if (sourceSuggestionsCloseTimerRef.current) {
      clearTimeout(sourceSuggestionsCloseTimerRef.current);
      sourceSuggestionsCloseTimerRef.current = null;
    }
  }, []);

  const handleSourceFocus = useCallback(() => {
    clearSourceSuggestionsCloseTimer();
    setShowSourceSuggestions(true);
  }, [clearSourceSuggestionsCloseTimer]);

  const handleSourceBlur = useCallback(() => {
    clearSourceSuggestionsCloseTimer();
    sourceSuggestionsCloseTimerRef.current = setTimeout(() => {
      setShowSourceSuggestions(false);
      sourceSuggestionsCloseTimerRef.current = null;
    }, 150);
  }, [clearSourceSuggestionsCloseTimer]);

  useEffect(() => {
    return () => {
      clearSourceSuggestionsCloseTimer();
    };
  }, [clearSourceSuggestionsCloseTimer]);

  // 获取所有当前可见（非上锁私密目录）的已存在标签，保留用户主动维护的静态目录标签
  const existingTags = useMemo(() => {
    const unlockedPrompts = filterUnlockedPrompts(
      prompts,
      folders,
      unlockedFolderIds,
    );
    return mergePromptTagCatalog(unlockedPrompts, promptTagCatalog);
  }, [folders, promptTagCatalog, prompts, unlockedFolderIds]);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      isOpenRef.current = false;
    };
  }, []);

  useEffect(() => {
    isOpenRef.current = isOpen;
    if (!isOpen) {
      setDetectedImageMetadata(null);
      setShowMetadataOverwriteChoice(false);
    }
  }, [isOpen]);

  const handleImagesAdded = useCallback((items: AddedPromptImagePayload[]) => {
    if (items.length === 0 || !isMountedRef.current || !isOpenRef.current) {
      return;
    }

    // 校验来自媒体管理器的单调会话与探测序号，拒绝任何旧会话或旧序号的延迟回调覆盖新图状态
    const latestItem = items[items.length - 1];
    const previous = lastAcceptedProbeRef.current;
    if (latestItem.sessionId < previous.sessionId) {
      return;
    }
    if (
      latestItem.sessionId === previous.sessionId &&
      latestItem.probeSeq < previous.probeSeq
    ) {
      return;
    }
    lastAcceptedProbeRef.current = {
      sessionId: latestItem.sessionId,
      probeSeq: latestItem.probeSeq,
    };

    let matched: DetectedImageGenerationMetadata | null = null;
    for (let index = items.length - 1; index >= 0; index -= 1) {
      const candidateItem = items[index];
      const candidate = detectImageGenerationMetadata(
        candidateItem.bytes,
        candidateItem.fileName,
      );
      if (candidate !== null) {
        matched = candidate;
        break;
      }
    }

    if (matched !== null) {
      setDetectedImageMetadata(matched);
      setShowMetadataOverwriteChoice(false);
    }
  }, []);

  const {
    imageUrl,
    images,
    isDownloadingImage,
    setImageUrl,
    setImages,
    setShowUrlInput,
    setVideos,
    showUrlInput,
    videos,
    handleRemoveImage,
    handleRemoveVideo,
    handleSelectImage,
    handleSelectVideo,
    handleMediaDragLeave,
    handleMediaDragOver,
    handleMediaDrop,
    handleUrlUpload,
    invalidateImageProbe,
    isDraggingMedia,
  } = usePromptMediaManager({
    isOpen,
    translate: (key, fallback) => t(key, fallback),
    showToast,
    onImagesAdded: handleImagesAdded,
  });

  imagesRef.current = images;

  useEffect(() => {
    if (images.length === 0) {
      setDetectedImageMetadata(null);
      setShowMetadataOverwriteChoice(false);
      return;
    }

    if (
      detectedImageMetadata !== null &&
      !images.includes(detectedImageMetadata.fileName)
    ) {
      setDetectedImageMetadata(null);
      setShowMetadataOverwriteChoice(false);
    }
  }, [detectedImageMetadata, images]);

  const handleRemoveReferenceImage = useCallback(
    (index: number) => {
      const removedFileName = images[index];
      handleRemoveImage(index);
      if (
        removedFileName &&
        detectedImageMetadata &&
        detectedImageMetadata.fileName === removedFileName
      ) {
        setDetectedImageMetadata(null);
        setShowMetadataOverwriteChoice(false);
      }
    },
    [detectedImageMetadata, handleRemoveImage, images],
  );

  const applyDetectedMetadata = useCallback(
    (replacePromptBody: boolean) => {
      if (
        !detectedImageMetadata ||
        !imagesRef.current.includes(detectedImageMetadata.fileName)
      ) {
        setDetectedImageMetadata(null);
        setShowMetadataOverwriteChoice(false);
        return;
      }

      const positivePrompt =
        detectedImageMetadata.metadata.positivePrompt.trim();
      const didReplacePrompt = replacePromptBody && positivePrompt.length > 0;
      if (didReplacePrompt) {
        setUserPrompt(positivePrompt);
      }

      setNotes((prevNotes) =>
        mergeImageMetadataNotes(
          prevNotes,
          detectedImageMetadata.formattedNotes,
        ),
      );

      if (promptType !== PROMPT_TYPE_IMAGE) {
        setPromptType(PROMPT_TYPE_IMAGE);
      }

      setShowMetadataOverwriteChoice(false);
      setDetectedImageMetadata(null);

      if (didReplacePrompt) {
        showToast(
          t(
            "imageMetadata.appliedToast",
            "Filled prompt and parameters from image metadata",
          ),
          "success",
        );
        return;
      }

      showToast(
        t(
          "imageMetadata.notesAppendedToast",
          "Appended generation parameters to notes",
        ),
        "success",
      );
    },
    [detectedImageMetadata, promptType, showToast, t],
  );

  const handleApplyMetadataClick = useCallback(() => {
    if (
      !detectedImageMetadata ||
      !imagesRef.current.includes(detectedImageMetadata.fileName)
    ) {
      setDetectedImageMetadata(null);
      setShowMetadataOverwriteChoice(false);
      return;
    }

    const hasExistingPromptBody = userPrompt.trim().length > 0;
    if (hasExistingPromptBody && detectedImageMetadata.hasPositivePrompt) {
      setShowMetadataOverwriteChoice(true);
      return;
    }

    applyDetectedMetadata(true);
  }, [applyDetectedMetadata, detectedImageMetadata, userPrompt]);

  const handleDismissDetectedMetadata = useCallback(() => {
    invalidateImageProbe();
    setDetectedImageMetadata(null);
    setShowMetadataOverwriteChoice(false);
  }, [invalidateImageProbe]);

  const {
    fullscreenTitle,
    fullscreenValue,
    isNativeFullscreen,
    enterNativeFullscreen,
    exitNativeFullscreen,
    updateFullscreenValue,
  } = usePromptNativeFullscreen({
    getFieldValue: (field) => {
      switch (field) {
        case "system":
          return systemPrompt;
        case "systemEn":
          return systemPromptEn;
        case "user":
          return userPrompt;
        case "userEn":
          return userPromptEn;
      }
    },
    setFieldValue: (field, value) => {
      switch (field) {
        case "system":
          setSystemPrompt(value);
          break;
        case "systemEn":
          setSystemPromptEn(value);
          break;
        case "user":
          setUserPrompt(value);
          break;
        case "userEn":
          setUserPromptEn(value);
          break;
      }
    },
    getFieldTitle: (field) => {
      switch (field) {
        case "system":
          return t("prompt.systemPromptOptional");
        case "systemEn":
          return `${t("prompt.systemPromptOptional")} (EN)`;
        case "user":
          return t("prompt.userPromptLabel");
        case "userEn":
          return `${t("prompt.userPromptLabel")} (EN)`;
      }
    },
  });

  const formState = useMemo(
    () => ({
      title,
      description,
      promptType,
      systemPrompt,
      systemPromptEn,
      userPrompt,
      userPromptEn,
      tags,
      folderId: folderId || undefined,
      images,
      videos,
      source,
      notes,
    }),
    [
      title,
      description,
      promptType,
      systemPrompt,
      systemPromptEn,
      userPrompt,
      userPromptEn,
      tags,
      folderId,
      images,
      videos,
      source,
      notes,
    ],
  );

  // 当弹窗打开时，设置默认文件夹
  useEffect(() => {
    if (isOpen && defaultFolderId) {
      setFolderId(defaultFolderId);
    }
  }, [isOpen, defaultFolderId]);

  // 当弹窗打开时，同步默认 promptType
  useEffect(() => {
    if (isOpen && defaultPromptType) {
      setPromptType(defaultPromptType);
    }
  }, [isOpen, defaultPromptType]);

  // 检查是否有未保存的更改
  const hasUnsavedChanges = useCallback(() => {
    return hasPromptFormChanges(formState);
  }, [formState]);

  useWorkspaceDraft("prompt", {
    dirty: isOpen && hasUnsavedChanges(),
    saving: false,
    discard: onClose,
  });

  // 处理关闭请求
  const handleCloseRequest = useCallback(() => {
    if (hasUnsavedChanges()) {
      setShowUnsavedDialog(true);
    } else {
      onClose();
    }
  }, [hasUnsavedChanges, onClose]);

  const resetForm = useCallback(() => {
    setTitle("");
    setDescription("");
    setPromptType(defaultPromptType || "text");
    setSystemPrompt("");
    setSystemPromptEn("");
    setUserPrompt("");
    setUserPromptEn("");
    setTags([]);
    setTagInput("");
    setImages([]);
    setVideos([]);
    setFolderId(defaultFolderId || "");
    setSource("");
    setNotes("");
    setShowEnglishVersion(false);
    setShowAttributes(false);
    setUserTab("edit");
    setSystemTab("edit");
    setShowUnsavedDialog(false);
    invalidateImageProbe();
    setDetectedImageMetadata(null);
    setShowMetadataOverwriteChoice(false);
    clearSourceSuggestionsCloseTimer();
  }, [
    clearSourceSuggestionsCloseTimer,
    defaultFolderId,
    defaultPromptType,
    invalidateImageProbe,
    setImages,
    setVideos,
  ]);

  const handleSubmit = useCallback(() => {
    if (!formState.title.trim() || !hasPromptContent(formState)) return;

    onCreate(buildPromptPayload(formState) as Parameters<typeof onCreate>[0]);

    // 保存来源到历史
    if (source.trim()) {
      addSourceHistory(source.trim());
    }

    resetForm();
    onClose();
  }, [addSourceHistory, formState, onClose, onCreate, resetForm, source]);

  const handleDiscardChanges = useCallback(() => {
    resetForm();
    onClose();
  }, [onClose, resetForm]);

  const handleAddTag = () => {
    const tag = tagInput.trim();
    if (tag && !tags.includes(tag)) {
      setTags([...tags, tag]);
      setTagInput("");
    }
  };

  const handleRemoveTag = (tagToRemove: string) => {
    setTags(tags.filter((t) => t !== tagToRemove));
  };

  const handleTagKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Enter") {
      e.preventDefault();
      handleAddTag();
    }
  };

  // 监听快捷键
  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (
        (e.metaKey || e.ctrlKey) &&
        (e.key === "s" || e.key === "S" || e.key === "Enter")
      ) {
        e.preventDefault();
        handleSubmit();
      }
      if (
        (e.metaKey || e.ctrlKey) &&
        e.shiftKey &&
        (e.key === "f" || e.key === "F")
      ) {
        e.preventDefault();
        setIsFullscreen((prev) => !prev);
      }
      if (e.key === "Escape" && isNativeFullscreen) {
        exitNativeFullscreen();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isOpen, handleSubmit, isNativeFullscreen, exitNativeFullscreen]);

  const renderReferenceMediaSection = () => (
    <div
      className={`space-y-2 rounded-xl border border-dashed p-3 transition-colors ${
        isDraggingMedia
          ? "border-primary bg-primary/5"
          : "border-transparent"
      }`}
      onDragOver={handleMediaDragOver}
      onDragLeave={handleMediaDragLeave}
      onDrop={handleMediaDrop}
    >
      <label className="block text-sm font-medium text-foreground">
            {t("prompt.referenceMedia")}
          </label>
          {/* v0.6.3 #64: real limits next to the upload affordance (shared
              constants with the main-process enforcement).
              上传入口旁直接写明真实限制。 */}
          <p className="text-xs text-muted-foreground">
            {t("prompt.mediaLimitHint", {
              local: MEDIA_SAVE_MAX_MB,
              remote: IMAGE_DOWNLOAD_MAX_MB,
            })}
          </p>
      <div className="flex flex-wrap gap-3">
        <PromptReferenceImages
          images={images}
          onRemove={handleRemoveReferenceImage}
          suggestedNamePrefix={title}
        />
        {videos.map((video, index) => (
          <div
            key={`vid-${index}`}
            className="relative group w-24 h-24 rounded-lg overflow-hidden border border-border bg-black"
          >
            <video
              src={resolveLocalVideoSrc(video)}
              className="w-full h-full object-cover opacity-70"
            />
            <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
              <PlayIcon className="w-6 h-6 text-white/80" aria-hidden="true" />
            </div>
            <button
              type="button"
              aria-label={t("prompt.removeReferenceVideo", {
                defaultValue: "Remove reference video {{index}}",
                index: index + 1,
              })}
              onClick={() => handleRemoveVideo(index)}
              className="absolute top-1 right-1 p-1 rounded-full bg-black/50 text-white opacity-0 group-hover:opacity-100 transition-opacity"
            >
              <XIcon className="w-3 h-3" aria-hidden="true" />
            </button>
          </div>
        ))}
        <button
          type="button"
          onClick={handleSelectImage}
          className="w-24 h-24 rounded-lg border-2 border-dashed border-muted-foreground/25 hover:border-primary/50 flex flex-col items-center justify-center text-muted-foreground hover:text-primary transition-colors text-center p-2"
        >
          <ImageIcon className="w-6 h-6 mb-1" aria-hidden="true" />
          <span className="text-[10px] leading-tight">
            {t("prompt.uploadImage", "Upload/Add Link")}
          </span>
        </button>
        <button
          type="button"
          onClick={handleSelectVideo}
          className="w-24 h-24 rounded-lg border-2 border-dashed border-muted-foreground/25 hover:border-primary/50 flex flex-col items-center justify-center text-muted-foreground hover:text-primary transition-colors text-center p-2"
        >
          <VideoIcon className="w-6 h-6 mb-1" aria-hidden="true" />
          <span className="text-[10px] leading-tight">
            {t("prompt.uploadVideo", "Upload Video")}
          </span>
        </button>
      </div>
      <p className="text-[11px] text-muted-foreground/70">
        {t("prompt.mediaUploadHint")}
      </p>
      {!showUrlInput ? (
        <button
          type="button"
          onClick={() => setShowUrlInput(true)}
          className="text-xs text-primary hover:underline"
        >
          {t("prompt.addImageByUrl", "Add by URL")}
        </button>
      ) : (
        <div className="flex gap-2 mt-2">
          <input
            type="text"
            placeholder={t("prompt.enterImageUrl")}
            value={imageUrl}
            onChange={(e) => setImageUrl(e.target.value)}
            className="flex-1 h-8 px-3 rounded-lg bg-muted/50 border-0 text-sm placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-primary/30"
            onKeyDown={(e) => {
              if (e.key === "Enter" && imageUrl && !isDownloadingImage) {
                handleUrlUpload(imageUrl);
                setImageUrl("");
                setShowUrlInput(false);
              }
              if (e.key === "Escape") {
                setShowUrlInput(false);
                setImageUrl("");
              }
            }}
          />
          <button
            type="button"
            onClick={() => {
              if (imageUrl && !isDownloadingImage) {
                handleUrlUpload(imageUrl);
                setImageUrl("");
                setShowUrlInput(false);
              }
            }}
            disabled={isDownloadingImage || !imageUrl}
            className="h-8 px-3 rounded-lg bg-primary text-white text-sm hover:bg-primary/90 disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {isDownloadingImage
              ? t("common.loading", "Loading...")
              : t("common.confirm", "Confirm")}
          </button>
          <button
            type="button"
            onClick={() => {
              setShowUrlInput(false);
              setImageUrl("");
            }}
            disabled={isDownloadingImage}
            className="h-8 px-3 rounded-lg bg-muted text-sm hover:bg-muted/80 disabled:opacity-50"
          >
            {t("common.cancel", "Cancel")}
          </button>
        </div>
      )}
    </div>
  );

  // 如果是真正的全屏模式，渲染全屏编辑器
  if (isNativeFullscreen) {
    return (
      <div className="fixed inset-0 z-[9999] bg-background flex flex-col">
        <div className="flex items-center justify-between px-6 py-4 border-b border-border bg-muted/30 shrink-0">
          <div className="flex items-center gap-3">
            <h2 className="text-lg font-semibold">{fullscreenTitle}</h2>
            <span className="text-sm text-muted-foreground">
              {t("common.markdownSupported")}
            </span>
          </div>
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={exitNativeFullscreen}
              className="flex items-center gap-2 px-4 py-2 rounded-lg hover:bg-muted text-sm font-medium transition-colors"
            >
              <Minimize2Icon className="w-4 h-4" aria-hidden="true" />
              {t("common.exitFullscreen", "Exit Fullscreen")}
            </button>
            <Button variant="primary" onClick={exitNativeFullscreen}>
              {t("common.done", "Done")}
            </Button>
          </div>
        </div>
        <div className="flex-1 overflow-hidden">
          <textarea
            className="w-full h-full p-8 resize-none bg-background border-none outline-none focus-visible:ring-0 text-lg font-mono leading-relaxed"
            value={fullscreenValue}
            onChange={(e) => updateFullscreenValue(e.target.value)}
            autoFocus data-focus-ring="none"
            placeholder={t("prompt.typeYourPrompt")}
          />
        </div>
      </div>
    );
  }

  return (
    <>
      <Modal
        isOpen={isOpen}
        onClose={handleCloseRequest}
        title={t("prompt.createPrompt")}
        size={isFullscreen ? "fullscreen" : "xl"}
        headerActions={
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setIsFullscreen(!isFullscreen)}
              aria-label={
                isFullscreen
                  ? t("prompt.exitFullscreen", "Exit Fullscreen")
                  : t("prompt.fullscreen", "Fullscreen")
              }
              className="p-2 rounded-lg text-muted-foreground hover:text-foreground hover:bg-accent transition-colors"
              title={
                isFullscreen
                  ? t("prompt.exitFullscreen", "Exit Fullscreen")
                  : t("prompt.fullscreen", "Fullscreen")
              }
            >
              {isFullscreen ? (
                <Minimize2Icon className="w-4 h-4" aria-hidden="true" />
              ) : (
                <Maximize2Icon className="w-4 h-4" aria-hidden="true" />
              )}
            </button>
            <Button
              variant="primary"
              size="sm"
              onClick={handleSubmit}
              disabled={!title.trim() || !hasPromptContent(formState)}
            >
              <SaveIcon className="w-4 h-4" aria-hidden="true" />
              {t("prompt.create")}
            </Button>
          </div>
        }
      >
        <div
          className="space-y-5"
          onDragOver={handleMediaDragOver}
          onDragLeave={handleMediaDragLeave}
          onDrop={handleMediaDrop}
        >
          {/* 标题 */}
          <div className="space-y-1.5">
            <label
              htmlFor={titleInputId}
              className="block text-sm font-medium text-foreground"
            >
              {t("prompt.titleLabel")}
              <span className="ml-1 text-destructive">*</span>
            </label>
            <input
              id={titleInputId}
              type="text"
              placeholder={t("prompt.titlePlaceholder")}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              className="w-full h-12 px-4 rounded-xl bg-muted/50 border-0 text-xl font-semibold placeholder:text-muted-foreground/50 focus:outline-none focus:ring-2 focus:ring-primary/30 focus:bg-background transition-all duration-base"
            />
          </div>

          <div className="space-y-2">
            <label className="block text-sm font-medium text-foreground">
              {t("prompt.type", "Prompt Type")}
            </label>
            <PromptTypePicker value={promptType} onChange={setPromptType} />
          </div>

          {promptType === "video" && renderReferenceMediaSection()}

          {/* 可折叠的更多设置面板 */}
          <div className="border border-border/50 rounded-xl bg-muted/20 overflow-hidden">
            <button
              type="button"
              aria-expanded={showAttributes}
              onClick={() => setShowAttributes(!showAttributes)}
              className="flex items-center gap-2 px-4 py-3 w-full text-sm font-medium text-foreground hover:bg-muted/50 transition-colors"
            >
              {showAttributes ? (
                <ChevronDownIcon
                  className="w-4 h-4 text-muted-foreground"
                  aria-hidden="true"
                />
              ) : (
                <ChevronRightIcon
                  className="w-4 h-4 text-muted-foreground"
                  aria-hidden="true"
                />
                )}
              <span>{t("prompt.moreSettings", "More Settings")}</span>
              {!showAttributes && (
                <span className="text-xs text-muted-foreground ml-2 font-normal truncate max-w-[400px]">
                  {[
                    description ? t("prompt.description") : null,
                    systemPrompt ? t("prompt.systemPrompt") : null,
                    folders.find((f) => f.id === folderId)?.name,
                    tags.length > 0
                      ? `${tags.length} ${t("prompt.tags", "tags")}`
                      : null,
                    promptType !== "video" && images.length + videos.length > 0
                      ? `${images.length + videos.length} ${t("prompt.media", "media")}`
                      : null,
                  ]
                    .filter(Boolean)
                    .join(" • ")}
                </span>
              )}
            </button>

            {showAttributes && (
              <div className="px-4 pb-4 space-y-4 animate-in fade-in slide-in-from-top-1">
                <Input
                  label={t("prompt.descriptionOptional")}
                  placeholder={t("prompt.descriptionPlaceholder")}
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                />

                {/* 文件夹 */}
                <div className="space-y-1.5">
                  <label className="block text-sm font-medium text-foreground">
                    {t("prompt.folderOptional")}
                  </label>
                  <Select
                    value={folderId || ""}
                    onChange={(val) => setFolderId(val || "")}
                    placeholder={t("prompt.noFolder")}
                    options={[
                      { value: "", label: t("prompt.noFolder") },
                      ...folders.map((folder) => ({
                        value: folder.id,
                        label: (
                          <div className="flex items-center gap-2">
                            <span className="shrink-0 flex items-center justify-center w-4 h-4 text-muted-foreground">
                              {renderFolderIcon(folder.icon)}
                            </span>
                            <span className="truncate">{folder.name}</span>
                          </div>
                        ),
                      })),
                    ]}
                  />
                </div>

                {!i18n.language.startsWith("en") && (
                  <div className="flex items-center justify-between p-3 rounded-xl bg-accent/30 border border-border">
                  <div className="flex items-center gap-2">
                      <GlobeIcon
                        className="w-4 h-4 text-primary"
                        aria-hidden="true"
                      />
                      <div className="text-sm font-medium">
                        {t("prompt.bilingualHint")}
                      </div>
                    </div>
                    <button
                      type="button"
                      aria-pressed={showEnglishVersion}
                      onClick={() => setShowEnglishVersion(!showEnglishVersion)}
                      className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium transition-colors ${
                        showEnglishVersion
                          ? "bg-primary text-white"
                          : "bg-muted hover:bg-accent text-foreground"
                      }`}
                    >
                      {showEnglishVersion ? (
                        <>
                          <XIcon className="w-3.5 h-3.5" aria-hidden="true" />
                          {t("prompt.removeEnglishVersion")}
                        </>
                      ) : (
                        <>
                          <PlusIcon
                            className="w-3.5 h-3.5"
                            aria-hidden="true"
                          />
                          {t("prompt.addEnglishVersion")}
                        </>
                      )}
                    </button>
                  </div>
                )}

                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <label
                      htmlFor={systemPromptInputId}
                      className="block text-sm font-medium text-foreground"
                    >
                      {t("prompt.systemPromptOptional")}
                    </label>
                    <div className="flex items-center gap-2">
                      <div className="flex items-center gap-1 rounded-lg border border-border bg-muted/50 p-1">
                        <button
                          type="button"
                          aria-pressed={systemTab === "edit"}
                          onClick={() => setSystemTab("edit")}
                          className={`px-3 py-1 rounded-md text-xs font-medium transition-colors ${
                            systemTab === "edit"
                              ? "bg-background text-foreground shadow-sm"
                              : "text-muted-foreground hover:text-foreground"
                          }`}
                        >
                          {t("prompt.edit", "Edit")}
                        </button>
                        <button
                          type="button"
                          aria-pressed={systemTab === "preview"}
                          onClick={() => setSystemTab("preview")}
                          className={`px-3 py-1 rounded-md text-xs font-medium transition-colors ${
                            systemTab === "preview"
                              ? "bg-background text-foreground shadow-sm"
                              : "text-muted-foreground hover:text-foreground"
                          }`}
                        >
                          {t("prompt.preview", "Preview")}
                        </button>
                      </div>
                      <button
                        type="button"
                        aria-label={t("prompt.fullscreen", "Fullscreen Edit")}
                        onClick={() => enterNativeFullscreen("system")}
                        className="p-1.5 rounded-lg hover:bg-muted text-muted-foreground hover:text-foreground transition-colors border border-border"
                        title={t("prompt.fullscreen", "Fullscreen Edit")}
                      >
                        <Maximize2Icon className="w-4 h-4" aria-hidden="true" />
                      </button>
                    </div>
                  </div>
                  {systemTab === "edit" ? (
                    <Textarea
                      id={systemPromptInputId}
                      placeholder={t("prompt.systemPromptPlaceholder")}
                      value={systemPrompt}
                      onChange={(e) => setSystemPrompt(e.target.value)}
                      className="min-h-[120px]"
                    />
                  ) : (
                    <div className="p-4 rounded-xl app-wallpaper-panel border border-border text-sm break-words min-h-[120px] whitespace-pre-wrap">
                      {systemPrompt || (
                        <span className="text-muted-foreground italic">
                          {t("prompt.noContent")}
                        </span>
                      )}
                    </div>
                  )}
                  {showEnglishVersion && (
                    <div className="mt-2 pl-4 border-l-2 border-primary/20 space-y-2">
                      <div className="flex items-center gap-2">
                        <label
                          htmlFor={systemPromptEnInputId}
                          className="text-xs font-medium text-muted-foreground flex items-center gap-1.5"
                        >
                          <span className="bg-primary/10 text-primary px-1 rounded text-[10px]">
                            EN
                          </span>
                          {t("prompt.systemPromptEn")}
                        </label>
                        <button
                          type="button"
                          aria-label={t("prompt.fullscreen")}
                          onClick={() => enterNativeFullscreen("systemEn")}
                          className="p-1 rounded hover:bg-muted text-muted-foreground hover:text-foreground transition-colors"
                          title={t("prompt.fullscreen")}
                        >
                          <Maximize2Icon
                            className="w-3 h-3"
                            aria-hidden="true"
                          />
                        </button>
                      </div>
                      <Textarea
                        id={systemPromptEnInputId}
                        placeholder={t("prompt.enterEnglishSystemPrompt")}
                        value={systemPromptEn}
                        onChange={(e) => setSystemPromptEn(e.target.value)}
                        className="min-h-[80px]"
                      />
                    </div>
                  )}
                </div>

                {promptType !== "video" && renderReferenceMediaSection()}

                {/* 标签 */}
                <div className="space-y-1.5">
                  <label className="block text-sm font-medium text-foreground">
                    {t("prompt.tagsOptional")}
                  </label>
                  <div className="flex flex-wrap gap-2 mb-2">
                    {tags.map((tag) => (
                      <span
                        key={tag}
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-medium bg-primary text-white"
                      >
                        <HashIcon className="w-3 h-3" aria-hidden="true" />
                        {tag}
                        <button
                          type="button"
                          aria-label={t("prompt.removeTag", { tag })}
                          onClick={() => handleRemoveTag(tag)}
                          className="ml-1 hover:text-white/70"
                        >
                          <XIcon className="w-3 h-3" aria-hidden="true" />
                        </button>
                      </span>
                    ))}
                  </div>
                  {existingTags.length > 0 && (
                    <div className="mb-2">
                      <div className="text-xs text-muted-foreground mb-1.5">
                        {t("prompt.selectExistingTags")}
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        {existingTags
                          .filter((t) => !tags.includes(t))
                          .map((tag) => (
                            <button
                              key={tag}
                              type="button"
                              onClick={() => setTags([...tags, tag])}
                              className="inline-flex items-center gap-1 px-2 py-1 rounded-full text-xs font-medium bg-muted hover:bg-accent transition-colors"
                            >
                              <HashIcon className="w-3 h-3" aria-hidden="true" />
                              {tag}
                            </button>
                          ))}
                      </div>
                    </div>
                  )}
                  <div className="flex gap-2">
                    <input
                      type="text"
                      placeholder={t("prompt.enterTagHint")}
                      value={tagInput}
                      onChange={(e) => setTagInput(e.target.value)}
                      onKeyDown={handleTagKeyDown}
                      className="flex-1 h-10 px-4 rounded-xl bg-muted/50 border-0 text-sm placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-primary/30 focus:bg-background transition-all duration-base"
                    />
                    <Button
                      variant="secondary"
                      size="md"
                      onClick={handleAddTag}
                    >
                      {t("prompt.addTag")}
                    </Button>
                  </div>
                </div>

                {/* v0.6.2 #76: source & notes collapsible; content stays
                    mounted, collapsing never affects saved values.
                    来源与备注折叠分组：收起仅隐藏，保存内容不受影响。 */}
                <CollapsibleSection title={t("prompt.supplementaryInfo")}>
                  <PromptSourceNotesFields
                    source={source}
                    setSource={setSource}
                    notes={notes}
                    setNotes={setNotes}
                    handleSourceFocus={handleSourceFocus}
                    handleSourceBlur={handleSourceBlur}
                    showSourceSuggestions={showSourceSuggestions}
                    setShowSourceSuggestions={setShowSourceSuggestions}
                    sourceHistory={sourceHistory}
                  />
                </CollapsibleSection>

              </div>
            )}
          </div>

          {detectedImageMetadata !== null &&
            images.includes(detectedImageMetadata.fileName) && (
              <ImageMetadataDetectedBanner
                detected={detectedImageMetadata}
                mode={IMAGE_METADATA_BANNER_MODE_CREATE}
                onPrimaryAction={handleApplyMetadataClick}
                onDismiss={handleDismissDetectedMetadata}
                showOverwriteChoice={showMetadataOverwriteChoice}
                onOverwritePromptAndNotes={() => applyDetectedMetadata(true)}
                onAppendNotesOnly={() => applyDetectedMetadata(false)}
                onCancelOverwrite={() => setShowMetadataOverwriteChoice(false)}
              />
            )}

          {/* User Prompt */}
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <div className="space-y-1">
                <label
                  htmlFor={userPromptInputId}
                  className="block text-sm font-medium text-foreground"
                >
                  {t("prompt.userPromptLabel")}
                </label>
                <p className="text-xs text-muted-foreground">
                  {t("prompt.variableTipContent")}
                </p>
              </div>
              <div className="flex items-center gap-2">
                <div className="flex items-center gap-1 rounded-lg border border-border bg-muted/50 p-1">
                  <button
                    type="button"
                    aria-pressed={userTab === "edit"}
                    onClick={() => setUserTab("edit")}
                    className={`px-3 py-1 rounded-md text-xs font-medium transition-colors ${
                      userTab === "edit"
                        ? "bg-background text-foreground shadow-sm"
                        : "text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    {t("prompt.edit", "Edit")}
                  </button>
                  <button
                    type="button"
                    aria-pressed={userTab === "preview"}
                    onClick={() => setUserTab("preview")}
                    className={`px-3 py-1 rounded-md text-xs font-medium transition-colors ${
                      userTab === "preview"
                        ? "bg-background text-foreground shadow-sm"
                        : "text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    {t("prompt.preview", "Preview")}
                  </button>
                </div>
                <button
                  type="button"
                  aria-label={t("prompt.fullscreen", "Fullscreen Edit")}
                  onClick={() => enterNativeFullscreen("user")}
                  className="p-1.5 rounded-lg hover:bg-muted text-muted-foreground hover:text-foreground transition-colors border border-border"
                  title={t("prompt.fullscreen", "Fullscreen Edit")}
                >
                  <Maximize2Icon className="w-4 h-4" aria-hidden="true" />
                </button>
              </div>
            </div>
            {userTab === "edit" ? (
              <Textarea
                id={userPromptInputId}
                placeholder={t("prompt.userPromptPlaceholder")}
                value={userPrompt}
                onChange={(e) => setUserPrompt(e.target.value)}
                className="min-h-[200px]"
              />
            ) : (
              <div className="p-4 rounded-xl app-wallpaper-panel border border-border text-sm break-words min-h-[200px] whitespace-pre-wrap">
                {userPrompt || (
                  <span className="text-muted-foreground italic">
                    {t("prompt.noContent")}
                  </span>
                )}
              </div>
            )}
            {showEnglishVersion && (
              <div className="mt-2 pl-4 border-l-2 border-primary/20 space-y-2">
                <div className="flex items-center gap-2">
                  <label
                    htmlFor={userPromptEnInputId}
                    className="text-xs font-medium text-muted-foreground flex items-center gap-1.5"
                  >
                    <span className="bg-primary/10 text-primary px-1 rounded text-[10px]">
                      EN
                    </span>
                    {t("prompt.userPromptEn")}
                  </label>
                  <button
                    type="button"
                    aria-label={t("prompt.fullscreen")}
                    onClick={() => enterNativeFullscreen("userEn")}
                    className="p-1 rounded hover:bg-muted text-muted-foreground hover:text-foreground transition-colors"
                    title={t("prompt.fullscreen")}
                  >
                    <Maximize2Icon className="w-3 h-3" aria-hidden="true" />
                  </button>
                </div>
                <Textarea
                  id={userPromptEnInputId}
                  placeholder={t("prompt.enterEnglishUserPrompt")}
                  value={userPromptEn}
                  onChange={(e) => setUserPromptEn(e.target.value)}
                  className="min-h-[120px]"
                />
              </div>
            )}
          </div>

        </div>
      </Modal>
      <UnsavedChangesDialog
        isOpen={showUnsavedDialog}
        onClose={() => setShowUnsavedDialog(false)}
        onSave={() => {
          setShowUnsavedDialog(false);
          handleSubmit();
        }}
        onDiscard={() => {
          handleDiscardChanges();
        }}
      />
    </>
  );
}
