import { memo, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { Prompt, PromptSummary } from "@prompthub/shared/types";
import {
  BracesIcon,
  CheckIcon,
  CopyIcon,
  EditIcon,
  FolderIcon,
  MaximizeIcon,
  MinimizeIcon,
  PinIcon,
  PlayIcon,
  SparklesIcon,
  StarIcon,
  XIcon,
} from "lucide-react";
import { usePromptDetail } from "../../hooks/usePromptDetail";
import { usePromptStore } from "../../stores/prompt.store";
import { useSettingsStore } from "../../stores/settings.store";
import { renderHighlightedText } from "../layout/prompt-list-highlight";
import { Checkbox } from "../ui/Checkbox";
import { useOptionalToast } from "../ui/Toast";
import {
  copyTextToClipboard,
  resolvePromptContentByLanguage,
} from "./prompt-copy-utils";
import { parsePromptVariables } from "./prompt-modal-utils";

interface KanbanCardProps {
  highlightTerms: string[];
  prompt: PromptSummary;
  isPinned: boolean;
  isExpanded: boolean;
  onPin: () => void;
  onUnpin: () => void;
  onExpand: () => void;
  onCollapse: () => void;
  onCopy: () => void;
  onEdit: () => void;
  onAiTest: () => void;
  onToggleFavorite: () => void;
  onViewDetail: () => void;
  folderName: string;
  dateField?: "createdAt" | "updatedAt";
}

function CardPinActions(props: KanbanCardProps) {
  const { t } = useTranslation();
  const expandLabel = t(props.isExpanded ? "common.collapse" : "common.expand");
  const pinLabel = t(props.isPinned ? "prompt.unpin" : "prompt.pin");
  return (
    <div className="flex shrink-0 items-center gap-1">
      {props.isPinned && (
        <button
          type="button"
          onClick={props.isExpanded ? props.onCollapse : props.onExpand}
          className="rounded-md p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          title={expandLabel}
          aria-label={expandLabel}
          aria-expanded={props.isExpanded}
        >
          {props.isExpanded ? (
            <MinimizeIcon aria-hidden="true" className="h-3.5 w-3.5" />
          ) : (
            <MaximizeIcon aria-hidden="true" className="h-3.5 w-3.5" />
          )}
        </button>
      )}
      <button
        type="button"
        onClick={props.isPinned ? props.onUnpin : props.onPin}
        className="rounded-md p-1 text-muted-foreground transition-colors hover:bg-primary/10 hover:text-primary focus-visible:ring-2 focus-visible:ring-primary/40"
        title={pinLabel}
        aria-label={pinLabel}
      >
        {props.isPinned ? (
          <XIcon aria-hidden="true" className="h-3.5 w-3.5" />
        ) : (
          <PinIcon aria-hidden="true" className="h-3.5 w-3.5" />
        )}
      </button>
    </div>
  );
}

function CardHeader(props: KanbanCardProps) {
  const { t } = useTranslation();
  const active = usePromptStore((state) => state.isBatchSelectionActive);
  const selected = usePromptStore((state) =>
    state.selectedIds.includes(props.prompt.id),
  );
  const toggle = usePromptStore((state) => state.toggleBatchSelection);
  return (
    <div className="app-wallpaper-surface flex shrink-0 items-center justify-between gap-2 border-b border-border/50 px-3 py-2">
      {active && (
        <Checkbox
          className="shrink-0"
          checked={selected}
          onChange={() => toggle(props.prompt.id)}
          ariaLabel={t("prompt.selectPromptRow", {
            title: props.prompt.title,
          })}
        />
      )}
      <h3 className="min-w-0 flex-1 text-sm font-semibold">
        <button
          type="button"
          className="block w-full truncate text-left transition-colors hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
          onClick={active ? () => toggle(props.prompt.id) : props.onViewDetail}
          title={props.prompt.title}
          aria-label={`${t("prompt.viewDetail")}: ${props.prompt.title}`}
        >
          {renderHighlightedText(props.prompt.title, props.highlightTerms)}
        </button>
      </h3>
      {props.prompt.isFavorite && (
        <StarIcon
          aria-hidden="true"
          className="h-3.5 w-3.5 shrink-0 fill-yellow-400 text-yellow-400"
        />
      )}
      <CardPinActions {...props} />
    </div>
  );
}

function CardVariables({
  detail,
  isPinned,
}: {
  detail: Prompt | null;
  isPinned: boolean;
}) {
  const variables = useMemo(
    () => [
      ...new Set(
        [
          ...parsePromptVariables(detail?.systemPrompt ?? ""),
          ...parsePromptVariables(detail?.userPrompt ?? ""),
        ].map((variable) => variable.name),
      ),
    ],
    [detail],
  );
  const visibleVariables = variables.slice(0, isPinned ? 10 : 5);
  if (!variables.length) return null;
  return (
    <div className="flex shrink-0 flex-wrap items-center gap-1">
      <BracesIcon
        aria-hidden="true"
        className="h-3 w-3 text-muted-foreground"
      />
      {visibleVariables.map((variable) => (
        <span
          key={variable}
          className="rounded bg-accent px-1.5 py-0.5 font-mono text-[10px] text-accent-foreground"
        >{`{{${variable}}}`}</span>
      ))}
      {variables.length > visibleVariables.length && (
        <span className="text-[10px] text-muted-foreground">
          +{variables.length - visibleVariables.length}
        </span>
      )}
    </div>
  );
}

function PreviewField({
  label,
  body,
  isSystem,
  isExpanded,
  action,
}: {
  label: string;
  body: string;
  isSystem?: boolean;
  isExpanded: boolean;
  action?: ReactNode;
}) {
  return (
    <div
      className={`flex flex-col gap-1 ${isExpanded ? "shrink-0" : "min-h-0 flex-1"}`}
    >
      <div className="flex shrink-0 items-center justify-between gap-1 text-[10px] font-medium text-muted-foreground">
        <div className="flex min-w-0 items-center gap-1">
          {isSystem && (
            <SparklesIcon aria-hidden="true" className="h-3 w-3 shrink-0" />
          )}
          <span className="truncate">{label}</span>
        </div>
        {action}
      </div>
      <div
        className={`app-wallpaper-surface rounded-lg border border-border/70 p-2 text-xs leading-relaxed text-foreground/80 ${isExpanded ? "" : "min-h-0 overflow-hidden"}`}
      >
        <p
          className={`break-words whitespace-pre-wrap ${isExpanded ? "" : "line-clamp-3"}`}
        >
          {body}
        </p>
      </div>
    </div>
  );
}

function CardLoadState({
  isLoading,
  hasError,
  reload,
}: {
  isLoading: boolean;
  hasError: boolean;
  reload: () => Promise<void>;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex min-h-0 flex-1 items-center gap-2 text-xs text-muted-foreground">
      {hasError ? (
        <>
          <span role="alert">{t("prompt.detailLoadFailed")}</span>
          <button
            type="button"
            onClick={() => void reload()}
            className="rounded px-2 py-1 text-primary hover:bg-primary/10"
          >
            {t("common.retry")}
          </button>
        </>
      ) : (
        <span role="status">
          {isLoading ? t("common.loading") : t("prompt.noContent")}
        </span>
      )}
    </div>
  );
}

function CardPreview({
  detail,
  isExpanded,
  isLoading,
  hasError,
  reload,
}: {
  detail: Prompt | null;
  isExpanded: boolean;
  isLoading: boolean;
  hasError: boolean;
  reload: () => Promise<void>;
}) {
  const { t, i18n } = useTranslation();
  const { showToast } = useOptionalToast();
  const [copiedSystem, setCopiedSystem] = useState(false);
  const copyResetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isMountedRef = useRef(true);

  const preferEnglish = useMemo(() => {
    const lang = (i18n.language || "").toLowerCase();
    return !lang.startsWith("zh");
  }, [i18n.language]);

  const resolvedContent = useMemo(() => {
    if (!detail) {
      return null;
    }
    return resolvePromptContentByLanguage(detail, preferEnglish);
  }, [detail, preferEnglish]);

  const systemPromptText = resolvedContent?.systemPrompt ?? "";
  const userPromptText = resolvedContent?.userPrompt ?? "";
  const hasSystemPrompt = systemPromptText.trim().length > 0;

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      if (copyResetTimerRef.current) {
        clearTimeout(copyResetTimerRef.current);
        copyResetTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    setCopiedSystem(false);
    if (copyResetTimerRef.current) {
      clearTimeout(copyResetTimerRef.current);
      copyResetTimerRef.current = null;
    }
  }, [detail?.id, systemPromptText]);

  if (!detail)
    return (
      <CardLoadState
        isLoading={isLoading}
        hasError={hasError}
        reload={reload}
      />
    );

  const handleCopySystemPrompt = async () => {
    if (!hasSystemPrompt) {
      return;
    }
    try {
      await copyTextToClipboard(systemPromptText);
      if (!isMountedRef.current) {
        return;
      }
      setCopiedSystem(true);
      if (copyResetTimerRef.current) {
        clearTimeout(copyResetTimerRef.current);
      }
      copyResetTimerRef.current = setTimeout(() => {
        if (isMountedRef.current) {
          setCopiedSystem(false);
        }
        copyResetTimerRef.current = null;
      }, 2000);
      const showCopyNotification =
        useSettingsStore.getState().showCopyNotification !== false;
      showToast(t("toast.copied"), "success", showCopyNotification);
    } catch (error) {
      console.error("Failed to copy system prompt:", error);
      if (isMountedRef.current) {
        showToast(t("prompt.copyFailed"), "error");
      }
    }
  };

  let systemCopyIcon = <CopyIcon aria-hidden="true" className="h-3 w-3" />;
  let systemCopyLabel = t("prompt.copySystemPrompt", "Copy System Prompt");
  let systemCopyToneClass = "text-muted-foreground";
  if (copiedSystem) {
    systemCopyIcon = <CheckIcon aria-hidden="true" className="h-3 w-3" />;
    systemCopyLabel = t("prompt.copied", "Copied");
    systemCopyToneClass = "text-primary";
  }

  return (
    <div
      className={`flex flex-col gap-2 ${isExpanded ? "shrink-0" : "min-h-0 flex-1 overflow-hidden"}`}
    >
      {hasSystemPrompt && (
        <PreviewField
          label={t("prompt.systemPrompt")}
          body={systemPromptText}
          isSystem
          isExpanded={isExpanded}
          action={
            <button
              type="button"
              onClick={(event) => {
                event.stopPropagation();
                void handleCopySystemPrompt();
              }}
              className={`shrink-0 rounded p-0.5 transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 ${systemCopyToneClass}`}
              title={systemCopyLabel}
              aria-label={systemCopyLabel}
            >
              {systemCopyIcon}
            </button>
          }
        />
      )}
      <PreviewField
        label={t("prompt.userPrompt")}
        body={userPromptText || t("prompt.noContent")}
        isExpanded={isExpanded}
      />
    </div>
  );
}

function CardTags({ tags }: { tags: string[] }) {
  if (!tags.length) return null;
  return (
    <div className="flex shrink-0 flex-wrap gap-1">
      {tags.slice(0, 5).map((tag) => (
        <span
          key={tag}
          className="rounded-full bg-primary/10 px-1.5 py-0.5 text-[10px] text-primary"
        >
          #{tag}
        </span>
      ))}
      {tags.length > 5 && (
        <span className="text-[10px] text-muted-foreground">
          +{tags.length - 5}
        </span>
      )}
    </div>
  );
}

function CardLocation({
  prompt,
  folderName,
  dateField = "updatedAt",
}: KanbanCardProps) {
  let displayTimestamp = prompt.updatedAt;
  if (dateField === "createdAt") {
    displayTimestamp = prompt.createdAt;
  }

  return (
    <div className="flex min-w-0 items-center gap-2 text-[10px] text-muted-foreground">
      <FolderIcon aria-hidden="true" className="h-3 w-3 shrink-0" />
      <span className="max-w-[80px] truncate">{folderName}</span>
      <span>·</span>
      <span
        data-testid="kanban-card-date"
        data-date-field={dateField}
        title={new Date(displayTimestamp).toLocaleString()}
        className="whitespace-nowrap"
      >
        {new Date(displayTimestamp).toLocaleDateString()}
      </span>
    </div>
  );
}

function CardFooter(props: KanbanCardProps) {
  const { t } = useTranslation();
  const actions = [
    {
      id: "favorite",
      icon: StarIcon,
      label: t(
        props.prompt.isFavorite
          ? "prompt.removeFromFavorites"
          : "prompt.addToFavorites",
      ),
      onClick: props.onToggleFavorite,
      favorite: props.prompt.isFavorite,
    },
    {
      id: "copy",
      icon: CopyIcon,
      label: t("prompt.copy"),
      onClick: props.onCopy,
    },
    {
      id: "edit",
      icon: EditIcon,
      label: t("prompt.edit"),
      onClick: props.onEdit,
    },
    {
      id: "test",
      icon: PlayIcon,
      label: t("prompt.aiTest"),
      onClick: props.onAiTest,
    },
  ];
  return (
    <div className="flex shrink-0 flex-wrap items-center justify-between gap-x-2 gap-y-1 border-t border-border/50 bg-muted/20 px-3 py-2">
      <CardLocation {...props} />
      <div className="flex shrink-0 items-center gap-1">
        {actions.map(({ id, icon: Icon, label, onClick, favorite }) => (
          <button
            key={id}
            type="button"
            onClick={(event) => {
              event.stopPropagation();
              onClick();
            }}
            className={`rounded-md p-1 transition-colors hover:bg-accent hover:text-foreground ${favorite ? "text-yellow-400" : "text-muted-foreground"}`}
            title={label}
            aria-label={label}
            aria-pressed={
              Icon === StarIcon ? props.prompt.isFavorite : undefined
            }
          >
            <Icon
              aria-hidden="true"
              className={`h-3.5 w-3.5 ${favorite ? "fill-current" : ""}`}
            />
          </button>
        ))}
      </div>
    </div>
  );
}

export const KanbanCard = memo(function KanbanCard(props: KanbanCardProps) {
  const {
    prompt: detail,
    isLoading,
    hasError,
    reload,
  } = usePromptDetail(props.prompt.id);
  const heightClass = props.isExpanded
    ? "h-[500px]"
    : props.isPinned
      ? "h-[320px]"
      : "h-[var(--prompt-kanban-card-height)]";
  return (
    <article
      aria-label={props.prompt.title}
      className={`app-wallpaper-panel relative flex flex-col overflow-hidden rounded-xl border transition-colors duration-base ${heightClass} ${props.isPinned ? "border-primary/50 shadow-lg shadow-primary/10 ring-2 ring-primary/20" : "border-border hover:border-primary/30"}`}
    >
      <CardHeader {...props} />
      <div
        className={`flex min-h-0 flex-1 flex-col gap-2 p-3 ${props.isExpanded ? "overflow-y-auto" : "overflow-hidden"}`}
      >
        {props.prompt.description && (
          <p className="shrink-0 line-clamp-2 break-words text-xs text-muted-foreground">
            {renderHighlightedText(props.prompt.description, props.highlightTerms)}
          </p>
        )}
        <CardVariables detail={detail} isPinned={props.isPinned} />
        <CardPreview
          detail={detail}
          isExpanded={props.isExpanded}
          isLoading={isLoading}
          hasError={hasError}
          reload={reload}
        />
        <CardTags tags={props.prompt.tags} />
      </div>
      <CardFooter {...props} />
    </article>
  );
});
