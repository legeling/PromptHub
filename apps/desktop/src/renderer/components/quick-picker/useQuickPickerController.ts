import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { Folder, Prompt, PromptSummary } from "@prompthub/shared/types";
import appI18n, { changeLanguage } from "../../i18n";
import { usePromptFullTextSearchIds } from "../../hooks/usePromptFullTextSearchIds";
import {
  copyTextToClipboard,
  resolvePromptCopyText,
} from "../prompt/prompt-copy-utils";
import {
  DEFAULT_QUICK_PICKER_SHORTCUT,
  DEFAULT_QUICK_PICKER_SHORTCUT_MODE,
  computeVisibleSlotIds,
  detectIsMacPlatform,
  filterAndSortQuickPickerPrompts,
  isImeComposingEvent,
  mapDigitCodeToSlotIndex,
  matchesLocalQuickPickerShortcut,
  normalizeQuickPickerLanguage,
  resolveQuickPickerCopyPlan,
} from "./quick-picker-utils";

export type PickerViewMode = "browse" | "inline-fill";
export type QuickPickerErrorKey = "loadFailed" | "copyFailed";
type QuickPickerShortcutMode = "global" | "local";

interface QuickPickerAppearanceConfig {
  themeMode: unknown;
  themeHue: unknown;
  themeSaturation: unknown;
  language: unknown;
  shortcut: string;
  shortcutMode: QuickPickerShortcutMode;
}

const SETTINGS_STORAGE_KEY = "prompthub-settings";

/**
 * 从通用设置对象中提取 Quick Picker 快捷键与模式配置（保留空串清空语义）。
 *
 * @param record - 持久化设置或远端设置记录
 * @param target - 待就地覆写的配置对象
 * @throws {never} 本函数不抛出异常
 */
function applyShortcutConfigFromRecord(
  record: Record<string, unknown>,
  target: QuickPickerAppearanceConfig,
): void {
  const rawModes = record.shortcutModes;
  if (rawModes && typeof rawModes === "object" && !Array.isArray(rawModes)) {
    const mode = (rawModes as Record<string, unknown>).quickPicker;
    if (mode === "global" || mode === "local") {
      target.shortcutMode = mode;
    }
  }

  const rawShortcuts = record.shortcuts;
  if (
    rawShortcuts &&
    typeof rawShortcuts === "object" &&
    !Array.isArray(rawShortcuts)
  ) {
    const shortcut = (rawShortcuts as Record<string, unknown>).quickPicker;
    if (typeof shortcut === "string") {
      target.shortcut = shortcut.trim();
    }
  }
}

/**
 * 从本地 `localStorage` 同步读取 Quick Picker 外观、语言及快捷键初始配置。
 *
 * @returns 合并默认值后的本地配置快照
 * @throws {never} 解析异常时安全回退默认值
 */
function readLocalQuickPickerConfig(): QuickPickerAppearanceConfig {
  const config: QuickPickerAppearanceConfig = {
    themeMode: "system",
    themeHue: undefined,
    themeSaturation: undefined,
    language: undefined,
    shortcut: DEFAULT_QUICK_PICKER_SHORTCUT,
    shortcutMode: DEFAULT_QUICK_PICKER_SHORTCUT_MODE,
  };

  try {
    const raw = localStorage.getItem(SETTINGS_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as { state?: Record<string, unknown> };
      if (parsed.state) {
        config.themeMode = parsed.state.themeMode;
        config.themeHue = parsed.state.themeHue;
        config.themeSaturation = parsed.state.themeSaturation;
        config.language = parsed.state.language;
        applyShortcutConfigFromRecord(parsed.state, config);
      }
    }
  } catch {
    // 忽略不可解析的本地偏好缓存
  }

  return config;
}

/**
 * 将解析后的主题类与 Morandi 色相/饱和度变量写入文档根节点。
 *
 * @param config - 主题外观配置快照
 * @throws {never} 文档不可用时安全跳过
 */
function applyQuickPickerThemeDom(config: QuickPickerAppearanceConfig): void {
  if (typeof document === "undefined") {
    return;
  }

  let prefersDark = false;
  if (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function"
  ) {
    const mediaQuery = window.matchMedia("(prefers-color-scheme: dark)");
    if (mediaQuery && mediaQuery.matches) {
      prefersDark = true;
    }
  }

  let isDark = prefersDark;
  if (config.themeMode === "dark") {
    isDark = true;
  } else if (config.themeMode === "light") {
    isDark = false;
  }

  const root = document.documentElement;
  root.classList.toggle("dark", isDark);
  if (
    typeof config.themeHue === "number" &&
    Number.isFinite(config.themeHue)
  ) {
    root.style.setProperty("--theme-hue", String(config.themeHue));
  }
  if (
    typeof config.themeSaturation === "number" &&
    Number.isFinite(config.themeSaturation)
  ) {
    root.style.setProperty(
      "--theme-saturation",
      `${config.themeSaturation}%`,
    );
  }
}

/**
 * 编排 Quick Picker 的数据加载、隐私/隐藏过滤、150ms 全文检索合并、按需详情拉取、
 * 视口前 10 条槽位映射、纯键盘状态机、应用内快捷键收起及复制隐身计次闭环。
 *
 * @returns Quick Picker 界面所需状态、Refs 与交互处理器
 * @throws {never} IPC 与剪贴板异常均收敛为错误提示状态
 */
export function useQuickPickerController() {
  const { t, i18n } = useTranslation();
  const isMac = useMemo(() => detectIsMacPlatform(), []);

  const [prompts, setPrompts] = useState<PromptSummary[]>([]);
  const [folders, setFolders] = useState<Folder[]>([]);
  const [isMetadataReady, setIsMetadataReady] = useState(false);
  const [metadataVersion, setMetadataVersion] = useState(0);
  const [searchQuery, setSearchQuery] = useState("");
  const [activeId, setActiveId] = useState<string | null>(null);
  const [activeDetail, setActiveDetail] = useState<Prompt | null>(null);
  const [isDetailLoading, setIsDetailLoading] = useState(false);
  const [viewMode, setViewMode] = useState<PickerViewMode>("browse");
  const [fillPrompt, setFillPrompt] = useState<Prompt | null>(null);
  const [sessionNonce, setSessionNonce] = useState(0);
  const [isModifierHeld, setIsModifierHeld] = useState(false);
  const [visibleSlotIds, setVisibleSlotIds] = useState<string[]>([]);
  const [errorKey, setErrorKey] = useState<QuickPickerErrorKey | null>(null);

  const searchInputRef = useRef<HTMLInputElement>(null);
  const listScrollRef = useRef<HTMLDivElement>(null);
  const detailCacheRef = useRef<Map<string, Prompt>>(new Map());
  const i18nRef = useRef(i18n);
  i18nRef.current = i18n;
  const isMountedRef = useRef(true);
  const isVisibleRef = useRef(true);
  const isMetadataReadyRef = useRef(false);
  const visibleIdSetRef = useRef<ReadonlySet<string>>(new Set());
  const activeActionPromptIdRef = useRef<string | null>(null);
  const fillPromptRef = useRef<Prompt | null>(null);
  const isComposingRef = useRef(false);
  const quickPickerShortcutRef = useRef<string>(DEFAULT_QUICK_PICKER_SHORTCUT);
  const quickPickerShortcutModeRef = useRef<QuickPickerShortcutMode>(
    DEFAULT_QUICK_PICKER_SHORTCUT_MODE,
  );
  const appearanceSeqRef = useRef(0);
  const metadataSeqRef = useRef(0);
  const detailSeqRef = useRef(0);
  const actionSeqRef = useRef(0);

  const setIsComposing = useCallback((composing: boolean): void => {
    isComposingRef.current = composing;
  }, []);

  const fullTextMatchedIds = usePromptFullTextSearchIds(
    searchQuery,
    prompts,
    true,
  );

  const visibleItems = useMemo(() => {
    if (!isMetadataReady) {
      return [];
    }
    return filterAndSortQuickPickerPrompts({
      prompts,
      folders,
      searchQuery,
      fullTextMatchedIds,
    });
  }, [folders, fullTextMatchedIds, isMetadataReady, prompts, searchQuery]);

  const visibleIdSet = useMemo(() => {
    const next = new Set<string>();
    for (const item of visibleItems) {
      next.add(item.id);
    }
    return next;
  }, [visibleItems]);

  const visibleOrderedIds = useMemo(() => {
    return visibleItems.map((item) => item.id);
  }, [visibleItems]);

  let effectiveActiveId: string | null = null;
  if (activeId && visibleIdSet.has(activeId)) {
    effectiveActiveId = activeId;
  } else if (visibleItems.length > 0) {
    effectiveActiveId = visibleItems[0].id;
  }

  const recomputeVisibleSlots = useCallback(() => {
    const nextIds = computeVisibleSlotIds(
      listScrollRef.current,
      visibleOrderedIds,
    );
    setVisibleSlotIds(nextIds);
  }, [visibleOrderedIds]);

  const visibleSlotIndexMap = useMemo(() => {
    const map = new Map<string, number>();
    for (let index = 0; index < visibleSlotIds.length; index += 1) {
      map.set(visibleSlotIds[index], index);
    }
    return map;
  }, [visibleSlotIds]);

  const revokePermissionsSynchronously = useCallback((): number => {
    metadataSeqRef.current += 1;
    detailSeqRef.current += 1;
    actionSeqRef.current += 1;
    isMetadataReadyRef.current = false;
    visibleIdSetRef.current = new Set();
    activeActionPromptIdRef.current = null;
    fillPromptRef.current = null;
    detailCacheRef.current.clear();

    setIsMetadataReady(false);
    setPrompts([]);
    setFolders([]);
    setActiveId(null);
    setActiveDetail(null);
    setIsDetailLoading(false);
    setViewMode("browse");
    setFillPrompt(null);
    setErrorKey(null);
    return metadataSeqRef.current;
  }, []);

  const clearSessionState = useCallback((): void => {
    revokePermissionsSynchronously();
    isComposingRef.current = false;
    setIsModifierHeld(false);
    setSessionNonce((previous) => previous + 1);
  }, [revokePermissionsSynchronously]);

  const syncQuickPickerAppearance = useCallback(
    async (seq: number): Promise<void> => {
      if (
        !isMountedRef.current ||
        !isVisibleRef.current ||
        appearanceSeqRef.current !== seq
      ) {
        return;
      }

      const config = readLocalQuickPickerConfig();
      quickPickerShortcutRef.current = config.shortcut;
      quickPickerShortcutModeRef.current = config.shortcutMode;

      const remoteSettingsPromise = Promise.resolve()
        .then(() => window.api?.settings?.get?.())
        .catch(() => null);
      const remoteShortcutsPromise = Promise.resolve()
        .then(() => window.electron?.getShortcuts?.())
        .catch(() => null);

      const [remoteSettings, remoteShortcuts] = await Promise.all([
        remoteSettingsPromise,
        remoteShortcutsPromise,
      ]);

      if (
        !isMountedRef.current ||
        !isVisibleRef.current ||
        appearanceSeqRef.current !== seq
      ) {
        return;
      }

      if (remoteSettings && typeof remoteSettings === "object") {
        const record = remoteSettings as Record<string, unknown>;
        if (typeof record.themeMode === "string") {
          config.themeMode = record.themeMode;
        }
        if (typeof record.themeHue === "number") {
          config.themeHue = record.themeHue;
        }
        if (typeof record.themeSaturation === "number") {
          config.themeSaturation = record.themeSaturation;
        }
        if (typeof record.language === "string") {
          config.language = record.language;
        }
        applyShortcutConfigFromRecord(record, config);
      }

      if (remoteShortcuts && typeof remoteShortcuts === "object") {
        const remoteShortcut = (remoteShortcuts as Record<string, unknown>)
          .quickPicker;
        if (typeof remoteShortcut === "string") {
          config.shortcut = remoteShortcut.trim();
        }
      }

      quickPickerShortcutRef.current = config.shortcut;
      quickPickerShortcutModeRef.current = config.shortcutMode;
      applyQuickPickerThemeDom(config);

      if (typeof config.language === "string" && config.language.length > 0) {
        const targetLanguage = normalizeQuickPickerLanguage(config.language);
        const activeInstance = i18nRef.current;
        const currentRaw =
          activeInstance?.resolvedLanguage ||
          activeInstance?.language ||
          appI18n.resolvedLanguage ||
          appI18n.language ||
          "";
        const currentLanguage = normalizeQuickPickerLanguage(currentRaw);

        if (
          targetLanguage.length > 0 &&
          targetLanguage !== currentLanguage &&
          isMountedRef.current &&
          isVisibleRef.current &&
          appearanceSeqRef.current === seq
        ) {
          try {
            await changeLanguage(targetLanguage);
          } catch {
            // 忽略语种切换异常，保留当前语言
          }
        }
      }
    },
    [],
  );

  const refreshMetadata = useCallback(async () => {
    if (!isMountedRef.current || !isVisibleRef.current) {
      return;
    }

    // 单一权限不变式：任何刷新入口在等待前同步撤销旧权限、清空列表/详情并废止进行中操作
    const seq = revokePermissionsSynchronously();

    try {
      const [metaResult, folderResult] = await Promise.all([
        window.api?.prompt?.getAllMeta?.(),
        window.api?.folder?.getAll?.(),
      ]);
      if (
        !isMountedRef.current ||
        !isVisibleRef.current ||
        metadataSeqRef.current !== seq
      ) {
        return;
      }
      if (!Array.isArray(metaResult) || !Array.isArray(folderResult)) {
        throw new Error("Invalid quick picker metadata payload");
      }

      const nextPrompts = metaResult as PromptSummary[];
      const nextFolders = folderResult as Folder[];
      const nextPermissionVisibleItems = filterAndSortQuickPickerPrompts({
        prompts: nextPrompts,
        folders: nextFolders,
        searchQuery: "",
      });
      const nextVisibleIdSet = new Set<string>();
      for (const item of nextPermissionVisibleItems) {
        nextVisibleIdSet.add(item.id);
      }

      detailCacheRef.current.clear();
      visibleIdSetRef.current = nextVisibleIdSet;
      isMetadataReadyRef.current = true;
      setPrompts(nextPrompts);
      setFolders(nextFolders);
      setIsMetadataReady(true);
      setMetadataVersion((previous) => previous + 1);
      setErrorKey(null);
    } catch {
      if (
        !isMountedRef.current ||
        !isVisibleRef.current ||
        metadataSeqRef.current !== seq
      ) {
        return;
      }
      isMetadataReadyRef.current = false;
      visibleIdSetRef.current = new Set();
      activeActionPromptIdRef.current = null;
      fillPromptRef.current = null;
      actionSeqRef.current += 1;
      detailSeqRef.current += 1;
      detailCacheRef.current.clear();
      setIsMetadataReady(false);
      setPrompts([]);
      setFolders([]);
      setActiveId(null);
      setActiveDetail(null);
      setIsDetailLoading(false);
      setViewMode("browse");
      setFillPrompt(null);
      setErrorKey("loadFailed");
    }
  }, [revokePermissionsSynchronously]);

  const loadPromptDetail = useCallback(
    async (promptId: string): Promise<Prompt | null> => {
      if (
        !isMountedRef.current ||
        !isVisibleRef.current ||
        !isMetadataReadyRef.current ||
        !visibleIdSetRef.current.has(promptId)
      ) {
        return null;
      }

      const cached = detailCacheRef.current.get(promptId);
      if (cached) {
        return cached;
      }

      const metaSeqAtStart = metadataSeqRef.current;
      const fetched = (await window.api?.prompt?.get?.(promptId)) as
        | Prompt
        | null
        | undefined;
      if (
        !fetched ||
        !isMountedRef.current ||
        !isVisibleRef.current ||
        metadataSeqRef.current !== metaSeqAtStart ||
        !isMetadataReadyRef.current ||
        !visibleIdSetRef.current.has(promptId)
      ) {
        return null;
      }

      detailCacheRef.current.set(promptId, fetched);
      return fetched;
    },
    [],
  );

  const resetForReopen = useCallback(() => {
    isVisibleRef.current = true;
    appearanceSeqRef.current += 1;
    const appearanceSeq = appearanceSeqRef.current;
    clearSessionState();
    void syncQuickPickerAppearance(appearanceSeq);
    void refreshMetadata();
    requestAnimationFrame(() => {
      searchInputRef.current?.focus();
      searchInputRef.current?.select();
    });
  }, [clearSessionState, refreshMetadata, syncQuickPickerAppearance]);

  useEffect(() => {
    isMountedRef.current = true;
    isVisibleRef.current = true;
    appearanceSeqRef.current += 1;
    const initialAppearanceSeq = appearanceSeqRef.current;

    void syncQuickPickerAppearance(initialAppearanceSeq);
    void refreshMetadata();
    searchInputRef.current?.focus();

    const offShown = window.electron?.quickPicker?.onShown?.(() => {
      resetForReopen();
    });
    const offHidden = window.electron?.quickPicker?.onHidden?.(() => {
      isVisibleRef.current = false;
      appearanceSeqRef.current += 1;
      clearSessionState();
    });
    const offShortcutsUpdated = window.electron?.onShortcutsUpdated?.(
      (shortcuts) => {
        if (shortcuts && typeof shortcuts === "object") {
          const updated = (shortcuts as Record<string, unknown>).quickPicker;
          if (typeof updated === "string") {
            quickPickerShortcutRef.current = updated.trim();
          }
        }
      },
    );

    return () => {
      isMountedRef.current = false;
      isVisibleRef.current = false;
      appearanceSeqRef.current += 1;
      metadataSeqRef.current += 1;
      detailSeqRef.current += 1;
      actionSeqRef.current += 1;
      if (typeof offShown === "function") {
        offShown();
      }
      if (typeof offHidden === "function") {
        offHidden();
      }
      if (typeof offShortcutsUpdated === "function") {
        offShortcutsUpdated();
      }
    };
  }, [
    clearSessionState,
    refreshMetadata,
    resetForReopen,
    syncQuickPickerAppearance,
  ]);

  useEffect(() => {
    recomputeVisibleSlots();
  }, [recomputeVisibleSlots]);

  useEffect(() => {
    detailSeqRef.current += 1;
    const seq = detailSeqRef.current;

    if (
      !isMetadataReady ||
      !effectiveActiveId ||
      !visibleIdSet.has(effectiveActiveId)
    ) {
      setActiveDetail(null);
      setIsDetailLoading(false);
      return;
    }

    const cached = detailCacheRef.current.get(effectiveActiveId);
    if (cached) {
      setActiveDetail(cached);
      setIsDetailLoading(false);
      return;
    }

    setIsDetailLoading(true);
    void loadPromptDetail(effectiveActiveId)
      .then((detail) => {
        if (
          !isMountedRef.current ||
          !isVisibleRef.current ||
          detailSeqRef.current !== seq ||
          !isMetadataReadyRef.current ||
          !visibleIdSetRef.current.has(effectiveActiveId)
        ) {
          return;
        }
        setActiveDetail(detail);
        setIsDetailLoading(false);
      })
      .catch(() => {
        if (
          !isMountedRef.current ||
          !isVisibleRef.current ||
          detailSeqRef.current !== seq
        ) {
          return;
        }
        setActiveDetail(null);
        setIsDetailLoading(false);
      });
  }, [
    effectiveActiveId,
    isMetadataReady,
    loadPromptDetail,
    metadataVersion,
    visibleIdSet,
  ]);

  const commitCopyAndHide = useCallback(
    async (
      prompt: Prompt,
      renderedText: string,
      expectedSeq?: number,
    ): Promise<void> => {
      let seq: number;
      if (expectedSeq === undefined) {
        actionSeqRef.current += 1;
        seq = actionSeqRef.current;
      } else {
        seq = expectedSeq;
      }

      if (
        !isMountedRef.current ||
        !isVisibleRef.current ||
        !isMetadataReadyRef.current ||
        actionSeqRef.current !== seq ||
        !visibleIdSetRef.current.has(prompt.id)
      ) {
        return;
      }

      setErrorKey(null);
      try {
        await copyTextToClipboard(renderedText);
      } catch {
        if (
          isMountedRef.current &&
          isVisibleRef.current &&
          actionSeqRef.current === seq
        ) {
          setErrorKey("copyFailed");
        }
        return;
      }

      try {
        await window.api?.prompt?.incrementUsage?.(prompt.id);
      } catch {
        // 计次失败不撤销已完成复制
      }

      if (
        !isMountedRef.current ||
        !isVisibleRef.current ||
        actionSeqRef.current !== seq
      ) {
        return;
      }

      activeActionPromptIdRef.current = null;
      setPrompts((previous) =>
        previous.map((item) => {
          if (item.id !== prompt.id) {
            return item;
          }
          return {
            ...item,
            usageCount: (item.usageCount || 0) + 1,
          };
        }),
      );
      setViewMode("browse");
      fillPromptRef.current = null;
      setFillPrompt(null);
      setIsModifierHeld(false);
      setSessionNonce((previous) => previous + 1);
      await window.electron?.quickPicker?.hide?.();
    },
    [],
  );

  const triggerPromptById = useCallback(
    async (promptId: string): Promise<void> => {
      if (
        !isMountedRef.current ||
        !isVisibleRef.current ||
        !isMetadataReadyRef.current ||
        !visibleIdSet.has(promptId) ||
        !visibleIdSetRef.current.has(promptId)
      ) {
        return;
      }

      actionSeqRef.current += 1;
      const seq = actionSeqRef.current;
      activeActionPromptIdRef.current = promptId;
      setErrorKey(null);

      let detail: Prompt | null = null;
      try {
        detail = await loadPromptDetail(promptId);
      } catch {
        if (
          isMountedRef.current &&
          isVisibleRef.current &&
          actionSeqRef.current === seq
        ) {
          activeActionPromptIdRef.current = null;
          setErrorKey("loadFailed");
        }
        return;
      }

      if (
        !isMountedRef.current ||
        !isVisibleRef.current ||
        actionSeqRef.current !== seq ||
        !detail ||
        !isMetadataReadyRef.current ||
        !visibleIdSetRef.current.has(detail.id)
      ) {
        return;
      }

      const plan = resolveQuickPickerCopyPlan(detail);
      if (plan.needsInlineFill) {
        activeActionPromptIdRef.current = null;
        fillPromptRef.current = detail;
        setActiveId(detail.id);
        setActiveDetail(detail);
        setFillPrompt(detail);
        setViewMode("inline-fill");
        setIsModifierHeld(false);
        return;
      }

      const rendered = await resolvePromptCopyText({
        systemPrompt: detail.systemPrompt,
        userPrompt: detail.userPrompt,
      });
      if (
        !isMountedRef.current ||
        !isVisibleRef.current ||
        actionSeqRef.current !== seq ||
        !isMetadataReadyRef.current ||
        !visibleIdSetRef.current.has(detail.id)
      ) {
        return;
      }

      await commitCopyAndHide(detail, rendered, seq);
    },
    [commitCopyAndHide, loadPromptDetail, visibleIdSet],
  );

  const moveSelection = useCallback(
    (delta: number): void => {
      if (visibleItems.length === 0) {
        return;
      }

      let currentIndex = 0;
      for (let index = 0; index < visibleItems.length; index += 1) {
        if (visibleItems[index].id === effectiveActiveId) {
          currentIndex = index;
          break;
        }
      }

      const nextIndex =
        (currentIndex + delta + visibleItems.length) % visibleItems.length;
      const nextId = visibleItems[nextIndex].id;
      setActiveId(nextId);

      const activeElement = listScrollRef.current?.querySelector<HTMLElement>(
        `[data-quick-picker-id="${nextId}"]`,
      );
      if (activeElement && typeof activeElement.scrollIntoView === "function") {
        activeElement.scrollIntoView({ block: "nearest" });
      }
      recomputeVisibleSlots();
    },
    [effectiveActiveId, recomputeVisibleSlots, visibleItems],
  );

  const matchesLocalDismissShortcut = useCallback(
    (
      event: Pick<
        KeyboardEvent,
        "key" | "code" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey"
      >,
    ): boolean => {
      return (
        quickPickerShortcutModeRef.current === "local" &&
        matchesLocalQuickPickerShortcut(
          event,
          quickPickerShortcutRef.current,
          isMac,
        )
      );
    },
    [isMac],
  );

  const handleLocalToggleHide = useCallback((): void => {
    setIsModifierHeld(false);
    void window.electron?.quickPicker?.hide?.();
  }, []);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (isImeComposingEvent(event, isComposingRef.current)) {
        return;
      }

      if (matchesLocalDismissShortcut(event)) {
        event.preventDefault();
        event.stopPropagation();
        handleLocalToggleHide();
        return;
      }

      const isModKey =
        (isMac && event.key === "Meta") ||
        (!isMac && event.key === "Control");
      if (isModKey && viewMode === "browse") {
        setIsModifierHeld(true);
        recomputeVisibleSlots();
        return;
      }

      if (viewMode !== "browse") {
        return;
      }

      const modPressed =
        (isMac && event.metaKey) || (!isMac && event.ctrlKey);
      if (modPressed) {
        const slotIndex = mapDigitCodeToSlotIndex(event.code, event.key);
        if (slotIndex !== null) {
          if (!isMetadataReadyRef.current) {
            return;
          }
          const targetId = visibleSlotIds[slotIndex];
          if (targetId) {
            event.preventDefault();
            void triggerPromptById(targetId);
          }
          return;
        }
      }

      if (event.key === "ArrowDown") {
        event.preventDefault();
        moveSelection(1);
        return;
      }

      if (event.key === "ArrowUp") {
        event.preventDefault();
        moveSelection(-1);
        return;
      }

      if (event.key === "Enter") {
        if (isMetadataReadyRef.current && effectiveActiveId) {
          event.preventDefault();
          void triggerPromptById(effectiveActiveId);
        }
        return;
      }

      if (event.key === "Escape") {
        event.preventDefault();
        if (searchQuery.trim().length > 0) {
          setSearchQuery("");
          searchInputRef.current?.focus();
          return;
        }
        setIsModifierHeld(false);
        void window.electron?.quickPicker?.hide?.();
      }
    };

    const handleKeyUp = (event: KeyboardEvent): void => {
      const isModKey =
        (isMac && event.key === "Meta") ||
        (!isMac && event.key === "Control");
      if (isModKey) {
        setIsModifierHeld(false);
      }
    };

    const handleBlur = (): void => {
      setIsModifierHeld(false);
    };

    window.addEventListener("keydown", handleKeyDown);
    window.addEventListener("keyup", handleKeyUp);
    window.addEventListener("blur", handleBlur);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("keyup", handleKeyUp);
      window.removeEventListener("blur", handleBlur);
    };
  }, [
    effectiveActiveId,
    handleLocalToggleHide,
    isMac,
    matchesLocalDismissShortcut,
    moveSelection,
    recomputeVisibleSlots,
    searchQuery,
    triggerPromptById,
    viewMode,
    visibleSlotIds,
  ]);

  const handleSearchChange = (nextQuery: string): void => {
    setSearchQuery(nextQuery);
    if (viewMode === "inline-fill") {
      actionSeqRef.current += 1;
      activeActionPromptIdRef.current = null;
      fillPromptRef.current = null;
      setViewMode("browse");
      setFillPrompt(null);
    }
  };

  const handleClearSearch = (): void => {
    setSearchQuery("");
    searchInputRef.current?.focus();
  };

  const handleExitInlineFill = (): void => {
    actionSeqRef.current += 1;
    activeActionPromptIdRef.current = null;
    fillPromptRef.current = null;
    setViewMode("browse");
    setFillPrompt(null);
    requestAnimationFrame(() => {
      searchInputRef.current?.focus();
    });
  };

  const handleOpenInMain = (): void => {
    let targetPromptId: string | undefined;
    if (
      isMetadataReadyRef.current &&
      effectiveActiveId &&
      visibleIdSet.has(effectiveActiveId) &&
      visibleIdSetRef.current.has(effectiveActiveId)
    ) {
      targetPromptId = effectiveActiveId;
    }
    void window.electron?.quickPicker?.openInMain?.(targetPromptId);
  };

  let errorMessage: string | null = null;
  if (errorKey === "loadFailed") {
    errorMessage = t("quickPicker.loadFailed");
  } else if (errorKey === "copyFailed") {
    errorMessage = t("quickPicker.copyFailed");
  }

  return {
    isMac,
    searchQuery,
    activeId: effectiveActiveId,
    activeDetail,
    isDetailLoading,
    viewMode,
    fillPrompt,
    sessionNonce,
    isModifierHeld,
    errorMessage,
    visibleItems,
    fullTextMatchedIds,
    visibleSlotIndexMap,
    searchInputRef,
    listScrollRef,
    setActiveId,
    setIsComposing,
    matchesLocalDismissShortcut,
    handleLocalToggleHide,
    refreshMetadata,
    recomputeVisibleSlots,
    handleSearchChange,
    handleClearSearch,
    handleExitInlineFill,
    handleOpenInMain,
    triggerPromptById,
    commitCopyAndHide,
  };
}
