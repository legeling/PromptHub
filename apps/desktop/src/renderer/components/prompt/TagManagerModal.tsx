import { requestConfirmation } from "../ui/confirmation";
import { useState, useEffect, useMemo, useCallback, useRef } from "react";
import { useTranslation } from "react-i18next";
import {
  EditIcon,
  Trash2Icon,
  SearchIcon,
  CheckIcon,
  XIcon,
  Loader2Icon,
  EyeIcon,
  GripVerticalIcon,
} from "lucide-react";
import { Modal } from "../ui/Modal";
import { Button } from "../ui/Button";
import { Input } from "../ui/Input";
import { Select } from "../ui/Select";
import {
  collectLockedPrivateFolderIds,
  filterUnlockedPrompts,
} from "@prompthub/shared/utils/folder-visibility";
import { useFolderStore } from "../../stores/folder.store";
import { usePromptStore } from "../../stores/prompt.store";
import { useSkillStore } from "../../stores/skill.store";
import { useSettingsStore } from "../../stores/settings.store";
import { useToast } from "../ui/Toast";
import { scheduleAllSaveSync } from "../../services/webdav-save-sync";
import {
  getExistingSkillTags,
  getUserSkillTags,
} from "../skill/skill-modal-utils";
import { mergePromptTagCatalog } from "./prompt-modal-utils";

interface TagManagerModalProps {
  isOpen: boolean;
  onClose: () => void;
  resourceType?: "prompt" | "skill";
}

export function TagManagerModal({
  isOpen,
  onClose,
  resourceType = "prompt",
}: TagManagerModalProps) {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const prompts = usePromptStore((state) => state.prompts);
  const fetchPrompts = usePromptStore((state) => state.fetchPrompts);
  const folders = useFolderStore((state) => state.folders);
  const unlockedFolderIds = useFolderStore((state) => state.unlockedFolderIds);
  const skills = useSkillStore((state) => state.skills);
  const updateSkill = useSkillStore((state) => state.updateSkill);
  const promptTagCatalog = useSettingsStore((state) => state.promptTagCatalog);
  const addPromptTagCatalogEntry = useSettingsStore(
    (state) => state.addPromptTagCatalogEntry,
  );
  const renamePromptTagCatalogEntry = useSettingsStore(
    (state) => state.renamePromptTagCatalogEntry,
  );
  const deletePromptTagCatalogEntry = useSettingsStore(
    (state) => state.deletePromptTagCatalogEntry,
  );
  const reorderPromptTagCatalog = useSettingsStore(
    (state) => state.reorderPromptTagCatalog,
  );
  const tagFilterMode = useSettingsStore((state) => state.tagFilterMode);
  const setTagFilterMode = useSettingsStore((state) => state.setTagFilterMode);

  const [promptTags, setPromptTags] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  const [search, setSearch] = useState("");
  const [newTagValue, setNewTagValue] = useState("");
  const [sortMode, setSortMode] = useState<
    "manual" | "usage-desc" | "usage-asc" | "name"
  >(resourceType === "skill" ? "usage-desc" : "manual");
  const [draggedTag, setDraggedTag] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const filterTags = usePromptStore((state) => state.filterTags);
  const setFilterTags = usePromptStore((state) => state.setFilterTags);

  const [editingTag, setEditingTag] = useState<string | null>(null);
  const [editValue, setEditValue] = useState("");
  const [processingTag, setProcessingTag] = useState<string | null>(null);
  // 与 mutatingRef 同步的响应式写锁，跨关窗/重开保持真实在途状态，避免按钮可点却被静默忽略。
  const [isMutationInFlight, setIsMutationInFlight] = useState(false);

  const isSkillManager = resourceType === "skill";
  const isBusy = processingTag !== null || isMutationInFlight;
  const mountedRef = useRef(true);
  const isOpenRef = useRef(isOpen);
  const isSkillManagerRef = useRef(isSkillManager);
  // 同步互斥锁：阻止按钮或 Enter 键在写请求挂起期间并发触发整份目录覆盖。
  const mutatingRef = useRef(false);
  // 每次打开、关闭或切换 resourceType 作用域时递增会话代次，阻止过期异步回调污染当前界面状态。
  const sessionIdRef = useRef(0);

  isOpenRef.current = isOpen;
  isSkillManagerRef.current = isSkillManager;

  /**
   * 获取同步写锁并同步刷新界面禁用态。
   *
   * @throws {never} 本函数不主动抛出异常
   */
  const beginMutation = (): void => {
    mutatingRef.current = true;
    setIsMutationInFlight(true);
  };

  /**
   * 释放同步写锁并在组件仍挂载时解除界面禁用态。
   *
   * @throws {never} 本函数不主动抛出异常
   */
  const endMutation = (): void => {
    mutatingRef.current = false;
    if (mountedRef.current) {
      setIsMutationInFlight(false);
    }
  };

  /**
   * 校验指定会话代次是否仍属于当前已挂载的活动弹窗会话。
   *
   * @param sessionId - 发起异步操作时记录的会话代次
   * @returns 当前会话是否仍然有效
   * @throws {never} 本函数不主动抛出异常
   */
  const isCurrentSession = useCallback((sessionId: number): boolean => {
    return mountedRef.current && sessionIdRef.current === sessionId;
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      sessionIdRef.current += 1;
    };
  }, []);

  const unlockedPrompts = useMemo(
    () => filterUnlockedPrompts(prompts, folders, unlockedFolderIds),
    [folders, prompts, unlockedFolderIds],
  );
  // 排除仅存在于上锁私密目录 Prompt 中的专属标签，保留用户主动维护的 `promptTagCatalog` 静态标签与可见 Prompt 标签。
  const visiblePromptTags = useMemo(() => {
    const lockedFolderIds = collectLockedPrivateFolderIds(
      folders,
      unlockedFolderIds,
    );
    if (lockedFolderIds.size === 0) {
      return promptTags;
    }
    const unlockedOrCatalogTags = new Set<string>(promptTagCatalog);
    for (const prompt of unlockedPrompts) {
      for (const tag of prompt.tags || []) {
        unlockedOrCatalogTags.add(tag);
      }
    }
    const lockedOnlyTags = new Set<string>();
    for (const prompt of prompts) {
      if (!prompt.folderId || !lockedFolderIds.has(prompt.folderId)) {
        continue;
      }
      for (const tag of prompt.tags || []) {
        if (!unlockedOrCatalogTags.has(tag)) {
          lockedOnlyTags.add(tag);
        }
      }
    }
    if (lockedOnlyTags.size === 0) {
      return promptTags;
    }
    return promptTags.filter((tag) => !lockedOnlyTags.has(tag));
  }, [folders, promptTagCatalog, promptTags, prompts, unlockedFolderIds, unlockedPrompts]);
  const skillTags = useMemo(() => getExistingSkillTags(skills), [skills]);
  const tags = useMemo(
    () =>
      isSkillManager
        ? skillTags
        : mergePromptTagCatalog(unlockedPrompts, [
            ...promptTagCatalog,
            ...visiblePromptTags,
          ]),
    [isSkillManager, skillTags, unlockedPrompts, promptTagCatalog, visiblePromptTags],
  );

  /**
   * 拉取全部 Prompt 标签，并在会话失效时丢弃过期响应与错误提示。
   *
   * @param requestSessionId - 发起拉取时对应的弹窗会话代次
   * @param options - 可选静默刷新参数（用于后台写完成后同步新会话，不闪烁加载态也不弹过期报错）
   * @returns 异步加载完成 Promise
   * @throws {never} 异常已在内部记录并在当前会话有效且非静默时以提示展示
   */
  const loadPromptTags = useCallback(
    async (
      requestSessionId: number,
      options?: { silent?: boolean },
    ): Promise<void> => {
      if (!isCurrentSession(requestSessionId)) {
        return;
      }

      const isSilent = Boolean(options?.silent);

      try {
        if (!isSilent) {
          setLoading(true);
        }
        const allTags = await window.api.prompt.getAllTags();
        if (!isCurrentSession(requestSessionId)) {
          return;
        }
        setPromptTags(allTags);
      } catch (error) {
        console.error("Failed to load tags:", error);
        if (!isSilent && isCurrentSession(requestSessionId)) {
          showToast(t("common.error", "Error"), "error");
        }
      } finally {
        if (!isSilent && isCurrentSession(requestSessionId)) {
          setLoading(false);
        }
      }
    },
    [isCurrentSession, showToast, t],
  );

  /**
   * 在 Prompt 标签主进程写入完成后，按当前弹窗会话状态刷新标签列表，避免关窗再开后旧新名称并存。
   *
   * @param requestSessionId - 发起写入时记录的会话代次
   * @returns 异步刷新完成 Promise
   * @throws {never} 异常由 loadPromptTags 内部兜底处理
   */
  const syncPromptTagsAfterMutation = useCallback(
    async (requestSessionId: number): Promise<void> => {
      if (isCurrentSession(requestSessionId)) {
        await loadPromptTags(requestSessionId);
        return;
      }
      if (
        mountedRef.current &&
        isOpenRef.current &&
        !isSkillManagerRef.current
      ) {
        await loadPromptTags(sessionIdRef.current, { silent: true });
      }
    },
    [isCurrentSession, loadPromptTags],
  );

  useEffect(() => {
    sessionIdRef.current += 1;
    const activeSessionId = sessionIdRef.current;

    setLoading(false);
    setSearch("");
    setNewTagValue("");
    setEditValue("");
    setEditingTag(null);
    setProcessingTag(null);
    setDraggedTag(null);
    setDropTarget(null);

    if (isSkillManager) {
      setSortMode("usage-desc");
    } else {
      setSortMode("manual");
    }

    if (isOpen && !isSkillManager) {
      void loadPromptTags(activeSessionId);
    }
  }, [isOpen, isSkillManager, loadPromptTags]);

  /**
   * 重命名当前作用域下的标签，并校验异步回包是否仍属于同一弹窗会话。
   *
   * @param oldTag - 待重命名的原标签名
   * @returns 异步重命名完成 Promise
   * @throws {never} 异常已在内部记录并在当前会话有效时提示
   */
  const handleRename = async (oldTag: string): Promise<void> => {
    if (mutatingRef.current || isBusy) {
      return;
    }

    const newTag = editValue.trim();
    if (!newTag || newTag === oldTag) {
      setEditingTag(null);
      return;
    }

    const requestSessionId = sessionIdRef.current;
    const targetSkillScope = isSkillManager;
    beginMutation();

    try {
      setProcessingTag(oldTag);

      if (targetSkillScope) {
        const matchedSkills = skills.filter((skill) =>
          getUserSkillTags(skill).includes(oldTag),
        );

        const results = await Promise.allSettled(
          matchedSkills.map(async (skill) => {
            const existingTags = skill.tags || [];
            const mappedTags = existingTags.map((tag) => {
              if (tag === oldTag) {
                return newTag;
              }
              return tag;
            });
            const nextTags = Array.from(new Set(mappedTags));
            await updateSkill(skill.id, { tags: nextTags });
          }),
        );

        if (results.some((result) => result.status === "rejected")) {
          throw new Error(`Failed to rename skill tag: ${oldTag}`);
        }
      } else {
        await window.api.prompt.renameTag(oldTag, newTag);
        renamePromptTagCatalogEntry(oldTag, newTag);
        await fetchPrompts();
        scheduleAllSaveSync("tag renamed");
        await syncPromptTagsAfterMutation(requestSessionId);
      }

      if (isCurrentSession(requestSessionId)) {
        showToast(t("common.success", "Success"), "success");
      }
    } catch (error) {
      console.error("Failed to rename tag:", error);
      if (isCurrentSession(requestSessionId)) {
        showToast(t("common.error", "Error"), "error");
      }
    } finally {
      endMutation();
      if (isCurrentSession(requestSessionId)) {
        setProcessingTag(null);
        setEditingTag(null);
      }
    }
  };

  /**
   * 确认并删除指定标签；若确认期间或删除期间切换作用域/关闭弹窗，则不污染新会话。
   *
   * @param tag - 待删除的标签名
   * @returns 异步删除完成 Promise
   * @throws {never} 异常已在内部记录并在当前会话有效时提示
   */
  const handleDelete = async (tag: string): Promise<void> => {
    if (mutatingRef.current || isBusy) {
      return;
    }

    const requestSessionId = sessionIdRef.current;
    const targetSkillScope = isSkillManager;

    const confirmed = await requestConfirmation({
      message: t(
        "common.confirmDelete",
        "Are you sure you want to delete this?",
      ),
      variant: "destructive",
      confirmText: t("common.delete"),
    });
    if (
      !confirmed ||
      !isCurrentSession(requestSessionId) ||
      mutatingRef.current
    ) {
      return;
    }

    beginMutation();

    try {
      setProcessingTag(tag);

      if (targetSkillScope) {
        const matchedSkills = skills.filter((skill) =>
          getUserSkillTags(skill).includes(tag),
        );

        const results = await Promise.allSettled(
          matchedSkills.map(async (skill) => {
            const nextTags = (skill.tags || []).filter((item) => item !== tag);
            await updateSkill(skill.id, { tags: nextTags });
          }),
        );

        if (results.some((result) => result.status === "rejected")) {
          throw new Error(`Failed to delete skill tag: ${tag}`);
        }
      } else {
        const deleteResult = await window.api.prompt.deleteTag(tag);
        if (!deleteResult.deleted && deleteResult.referenced > 0) {
          if (isCurrentSession(requestSessionId)) {
            showToast(
              t("prompt.deleteBlockedByTagReference", {
                count: deleteResult.referenced,
                defaultValue:
                  "This tag is still used by {{count}} prompt(s) and cannot be deleted while in use.",
              }),
              "error",
            );
          }
          return;
        }
        deletePromptTagCatalogEntry(tag);
        await fetchPrompts();
        scheduleAllSaveSync("tag deleted");
        await syncPromptTagsAfterMutation(requestSessionId);
      }

      if (isCurrentSession(requestSessionId)) {
        showToast(t("common.success", "Success"), "success");
      }
    } catch (error) {
      console.error("Failed to delete tag:", error);
      if (isCurrentSession(requestSessionId)) {
        showToast(t("common.error", "Error"), "error");
      }
    } finally {
      endMutation();
      if (isCurrentSession(requestSessionId)) {
        setProcessingTag(null);
      }
    }
  };

  const usageCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const tag of tags) {
      counts.set(
        tag,
        isSkillManager
          ? skills.filter((skill) => getUserSkillTags(skill).includes(tag))
              .length
          : unlockedPrompts.filter((prompt) => prompt.tags?.includes(tag))
              .length,
      );
    }
    return counts;
  }, [tags, isSkillManager, skills, unlockedPrompts]);

  const filteredTags = useMemo(() => {
    const lowerSearch = search.trim().toLowerCase();
    const matched = lowerSearch
      ? tags.filter((tag) => tag.toLowerCase().includes(lowerSearch))
      : [...tags];
    if (sortMode === "manual") return matched;
    matched.sort((left, right) => {
      if (sortMode === "name") {
        return left.localeCompare(right);
      }
      const delta =
        (usageCounts.get(left) ?? 0) - (usageCounts.get(right) ?? 0);
      if (delta !== 0) {
        return sortMode === "usage-desc" ? -delta : delta;
      }
      return left.localeCompare(right);
    });
    return matched;
  }, [tags, search, sortMode, usageCounts]);

  const moveTag = async (source: string, target: string): Promise<void> => {
    if (
      isSkillManager ||
      sortMode !== "manual" ||
      mutatingRef.current ||
      isBusy ||
      editingTag !== null
    ) {
      return;
    }
    const from = tags.indexOf(source);
    const to = tags.indexOf(target);
    if (from < 0 || to < 0 || from === to) {
      return;
    }
    const reordered = [...tags];
    reordered.splice(from, 1);
    reordered.splice(to, 0, source);
    const requestSessionId = sessionIdRef.current;

    beginMutation();
    setProcessingTag(source);
    try {
      await reorderPromptTagCatalog(reordered);
    } catch (error) {
      console.error("Failed to save tag order:", error);
      if (isCurrentSession(requestSessionId)) {
        showToast(t("common.error"), "error");
      }
    } finally {
      endMutation();
      if (isCurrentSession(requestSessionId)) {
        setProcessingTag(null);
      }
    }
  };

  const handleCreateTag = async (): Promise<void> => {
    if (mutatingRef.current || isBusy) {
      return;
    }

    const nextTag = newTagValue.trim();
    if (!nextTag || tags.includes(nextTag)) {
      return;
    }

    const requestSessionId = sessionIdRef.current;
    beginMutation();

    try {
      setProcessingTag(nextTag);
      if (isSkillManager) {
        throw new Error("Skill tag creation is not supported here");
      }

      await addPromptTagCatalogEntry(nextTag, tags);
      if (isCurrentSession(requestSessionId)) {
        setNewTagValue("");
        showToast(t("common.success", "Success"), "success");
      }
    } catch (error) {
      console.error("Failed to create tag:", error);
      if (isCurrentSession(requestSessionId)) {
        showToast(t("common.error", "Error"), "error");
      }
    } finally {
      endMutation();
      if (isCurrentSession(requestSessionId)) {
        setProcessingTag(null);
      }
    }
  };

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title={t("nav.tags", "Tags")}
      size="lg"
    >
      <div className="flex h-[56vh] max-h-[620px] flex-col">
        <div className="relative mb-4 shrink-0 flex items-center gap-2">
          <div className="relative flex-1 min-w-0">
            <SearchIcon
              aria-hidden="true"
              className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground"
            />
            <Input
              aria-label={t("prompt.filterByTag", "Filter by tag")}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={t("common.search", "Search...")}
              className="pl-9 w-full"
            />
          </div>
          {!isSkillManager && (
            <Select
              ariaLabel={t("prompt.tagSortBy")}
              value={sortMode}
              onChange={(value) => {
                if (
                  value === "manual" ||
                  value === "usage-desc" ||
                  value === "usage-asc" ||
                  value === "name"
                )
                  setSortMode(value);
              }}
              options={[
                { value: "manual", label: t("prompt.tagSortManual") },
                { value: "usage-desc", label: t("prompt.tagSortUsageDesc") },
                { value: "usage-asc", label: t("prompt.tagSortUsageAsc") },
                { value: "name", label: t("prompt.tagSortName") },
              ]}
              className="w-40 shrink-0"
            />
          )}
        </div>

        {!isSkillManager ? (
          <div className="mb-4 shrink-0 space-y-3">
            <div className="flex items-center justify-between gap-4 rounded-xl border border-border/60 bg-muted/20 px-4 py-3">
              <div className="min-w-0">
                <div className="text-sm font-medium text-foreground">
                  {t("settings.tagFilterMode", "Tag click mode")}
                </div>
                <div className="text-xs text-muted-foreground">
                  {t(
                    "settings.tagFilterModeDesc",
                    "Choose whether clicking a tag replaces the current filter or adds to a multi-select filter",
                  )}
                </div>
              </div>
              <Select
                ariaLabel={t("settings.tagFilterMode", "Tag click mode")}
                value={tagFilterMode}
                onChange={(value) =>
                  setTagFilterMode(value as "single" | "multi")
                }
                options={[
                  {
                    value: "single",
                    label: t("settings.tagFilterModeSingle", "Single select"),
                  },
                  {
                    value: "multi",
                    label: t("settings.tagFilterModeMulti", "Multi select"),
                  },
                ]}
                className="w-36 shrink-0"
              />
            </div>

            <div className="flex items-start gap-2">
              <div className="min-w-0 flex-1">
                <Input
                  aria-label={t("prompt.enterTagHint")}
                  value={newTagValue}
                  onChange={(e) => setNewTagValue(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      if (!mutatingRef.current && !isBusy) {
                        void handleCreateTag();
                      }
                    }
                  }}
                  disabled={isBusy}
                  placeholder={t("prompt.enterTagHint")}
                  className="w-full"
                />
              </div>
              <Button
                type="button"
                onClick={() => void handleCreateTag()}
                disabled={
                  !newTagValue.trim() ||
                  tags.includes(newTagValue.trim()) ||
                  isBusy
                }
                className="shrink-0"
              >
                {t("prompt.addTag")}
              </Button>
            </div>
          </div>
        ) : null}

        <div className="flex-1 overflow-y-auto min-h-0 pr-2 space-y-1">
          {loading && tags.length === 0 ? (
            <div className="flex justify-center items-center h-full text-muted-foreground">
              <Loader2Icon className="w-6 h-6 animate-spin" />
            </div>
          ) : filteredTags.length === 0 ? (
            <div className="flex justify-center items-center h-full text-sm text-muted-foreground">
              {t("common.noData", "No data")}
            </div>
          ) : (
            filteredTags.map((tag) => (
              <div
                key={tag}
                className={`flex items-center justify-between group p-2 hover:bg-muted/50 rounded-lg transition-colors ${dropTarget === tag ? "ring-2 ring-inset ring-primary" : ""}`}
                onDragOver={(event) => {
                  if (draggedTag !== null) {
                    event.preventDefault();
                    setDropTarget(tag);
                  }
                }}
                onDrop={(event) => {
                  event.preventDefault();
                  if (draggedTag !== null) void moveTag(draggedTag, tag);
                  setDraggedTag(null);
                  setDropTarget(null);
                }}
              >
                {!isSkillManager && (
                  <Button
                    variant="ghost"
                    size="sm"
                    className="mr-1 h-9 w-9 shrink-0 cursor-grab rounded-lg px-0 text-muted-foreground active:cursor-grabbing"
                    aria-label={t("prompt.reorderTag", { tag })}
                    title={t("prompt.tagReorderHint")}
                    disabled={sortMode !== "manual" || editingTag !== null}
                    aria-disabled={isBusy}
                    draggable={
                      sortMode === "manual" &&
                      !isBusy &&
                      editingTag === null
                    }
                    onDragStart={(event) => {
                      event.dataTransfer.setData("text/plain", tag);
                      event.dataTransfer.effectAllowed = "move";
                      setDraggedTag(tag);
                    }}
                    onDragEnd={() => {
                      setDraggedTag(null);
                      setDropTarget(null);
                    }}
                    onKeyDown={(event) => {
                      if (event.key !== "ArrowUp" && event.key !== "ArrowDown")
                        return;
                      event.preventDefault();
                      const target =
                        tags[
                          tags.indexOf(tag) + (event.key === "ArrowUp" ? -1 : 1)
                        ];
                      if (target !== undefined) void moveTag(tag, target);
                    }}
                  >
                    <GripVerticalIcon className="h-4 w-4" aria-hidden="true" />
                  </Button>
                )}
                {editingTag === tag ? (
                  <div className="flex items-center gap-2 flex-1 mr-2">
                    <div className="flex-1 min-w-0">
                      <Input
                        autoFocus
                        aria-label={`${t("common.edit", "Edit")} ${tag}`}
                        value={editValue}
                        onChange={(e) => setEditValue(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            if (!mutatingRef.current && !isBusy) {
                              void handleRename(tag);
                            }
                          }
                          if (e.key === "Escape") {
                            setEditingTag(null);
                          }
                        }}
                        className="h-8"
                        disabled={isBusy}
                      />
                    </div>
                    <Button
                      variant="ghost"
                      size="sm"
                      className="h-9 w-9 shrink-0 rounded-lg px-0 text-green-600 hover:bg-green-100 hover:text-green-700 dark:hover:bg-green-900/30"
                      onClick={() => handleRename(tag)}
                      disabled={isBusy}
                      aria-label={`${t("common.save", "Save")} ${tag}`}
                    >
                      {processingTag === tag ? (
                        <Loader2Icon className="w-4 h-4 animate-spin" />
                      ) : (
                        <CheckIcon className="w-4 h-4" />
                      )}
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      className="h-9 w-9 shrink-0 rounded-lg px-0"
                      onClick={() => setEditingTag(null)}
                      disabled={processingTag === tag}
                      aria-label={`${t("common.cancel", "Cancel")} ${tag}`}
                    >
                      <XIcon className="w-4 h-4" />
                    </Button>
                  </div>
                ) : (
                  <>
                    <span
                      className="text-sm font-medium truncate flex-1"
                      title={tag}
                    >
                      {tag}
                    </span>
                    {/* usage count badge / 用量计数 */}
                    <span
                      className="text-xs text-muted-foreground tabular-nums mr-2 shrink-0"
                      title={t("prompt.tagUsedCount", {
                        count: usageCounts.get(tag) ?? 0,
                      })}
                    >
                      {usageCounts.get(tag) ?? 0}
                    </span>
                    <div className="flex items-center gap-1 opacity-70 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 shrink-0">
                      {!isSkillManager && (
                        <Button
                          variant="ghost"
                          size="sm"
                          className={`h-9 w-9 rounded-lg px-0 ${filterTags.includes(tag) ? "text-primary" : "text-muted-foreground"} hover:bg-background/80 hover:text-foreground`}
                          onClick={() => {
                            setFilterTags([tag]);
                            onClose();
                          }}
                          disabled={isBusy}
                          title={
                            filterTags.includes(tag)
                              ? t("prompt.tagFilterActive")
                              : t("prompt.tagViewPrompts")
                          }
                          aria-label={`${filterTags.includes(tag) ? t("prompt.tagFilterActive") : t("prompt.tagViewPrompts")} ${tag}`}
                        >
                          {filterTags.includes(tag) ? (
                            <CheckIcon className="h-[18px] w-[18px]" />
                          ) : (
                            <EyeIcon className="h-[18px] w-[18px]" />
                          )}
                        </Button>
                      )}
                      <Button
                        variant="ghost"
                        size="sm"
                        className="h-9 w-9 rounded-lg px-0 text-muted-foreground hover:bg-background/80 hover:text-foreground"
                        onClick={() => {
                          setEditingTag(tag);
                          setEditValue(tag);
                        }}
                        disabled={isBusy}
                        aria-label={`${t("common.edit", "Edit")} ${tag}`}
                      >
                        <EditIcon className="h-[18px] w-[18px]" />
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        className="h-9 w-9 rounded-lg px-0 text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                        onClick={() => handleDelete(tag)}
                        disabled={isBusy}
                        aria-label={`${t("common.delete", "Delete")} ${tag}`}
                      >
                        {processingTag === tag ? (
                          <Loader2Icon className="h-[18px] w-[18px] animate-spin" />
                        ) : (
                          <Trash2Icon className="h-[18px] w-[18px]" />
                        )}
                      </Button>
                    </div>
                  </>
                )}
              </div>
            ))
          )}
        </div>
      </div>
    </Modal>
  );
}
