import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type {
  CommunityShareKind,
  CommunityShareLicense,
  CommunityShareLocalRecord,
  CommunityShareVisibility,
  PrepareCommunityShareRequest,
  PreparedCommunitySharePreview,
} from "@prompthub/shared/types";

import { copyTextToClipboard } from "../../utils/clipboard";
import { useToast } from "../ui/Toast";
import {
  buildShareFormFieldsFromPreview,
  downloadSanitizedShareFile,
  evaluateCommunitySharePreviewWithForm,
  formatSanitizedShareMarkdown,
  getShareErrorMessage,
  INITIAL_SHARE_FORM_FIELDS,
  isShareServiceUnavailableError,
  parseShareTagsInput,
  saveRememberedShareAuthor,
  type ShareFormFields,
} from "./community-share-utils";
import {
  notifyCommunityCatalogChanged,
  useCommunityShareStore,
} from "./useCommunityShareState";

interface RunPrepareOptions {
  explicitSession?: number;
  preserveForm?: boolean;
}

interface UseCommunityShareModalControllerOptions {
  isOpen: boolean;
  kind: CommunityShareKind;
  assetId: string | null;
  onClose: () => void;
}

/**
 * 轨道 B 分享弹窗控制器：管理会话代次隔离、预检扫描竞态、极简表单、自动复制短链与离线兜底导出。
 *
 * @param {UseCommunityShareModalControllerOptions} options 控制器入参
 * @returns 弹窗状态与事件处理器集合
 * @throws {never} 所有异常均转为内联错误或 Toast
 */
export function useCommunityShareModalController({
  isOpen,
  kind,
  assetId,
  onClose,
}: UseCommunityShareModalControllerOptions) {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const upsertRecord = useCommunityShareStore((state) => state.upsertRecord);
  const removeRecordByShareId = useCommunityShareStore(
    (state) => state.removeRecordByShareId,
  );

  const [preview, setPreview] =
    useState<PreparedCommunitySharePreview | null>(null);
  const [managedRecord, setManagedRecord] =
    useState<CommunityShareLocalRecord | null>(null);
  const [form, setForm] = useState<ShareFormFields>(INITIAL_SHARE_FORM_FIELDS);
  const [isScanning, setIsScanning] = useState(false);
  const [isPublishing, setIsPublishing] = useState(false);
  const [isUpdating, setIsUpdating] = useState(false);
  const [isUnpublishing, setIsUnpublishing] = useState(false);
  const [scanError, setScanError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [isServiceUnavailable, setIsServiceUnavailable] = useState(false);
  const [autoCopiedShareId, setAutoCopiedShareId] = useState<string | null>(
    null,
  );
  const [markdownCopied, setMarkdownCopied] = useState(false);

  const sessionRef = useRef(0);
  const prepareSeqRef = useRef(0);
  const copyTimerRef = useRef<number | null>(null);
  const hasUserEditedTitleRef = useRef(false);
  const formRef = useRef<ShareFormFields>(form);
  formRef.current = form;
  const managedRecordRef = useRef<CommunityShareLocalRecord | null>(
    managedRecord,
  );
  managedRecordRef.current = managedRecord;

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const runPrepare = useCallback(
    async (options?: RunPrepareOptions) => {
      if (
        !assetId ||
        typeof window.api?.communityShare?.prepareShare !== "function"
      ) {
        return;
      }

      const currentSession = options?.explicitSession ?? sessionRef.current;
      const preserveForm = options?.preserveForm === true;
      const requestSeq = ++prepareSeqRef.current;
      setIsScanning(true);
      setScanError(null);
      setActionError(null);
      setIsServiceUnavailable(false);
      try {
        const request: PrepareCommunityShareRequest = {
          kind,
          assetId,
          includeMedia: kind === "prompt",
        };
        if (preserveForm && managedRecordRef.current === null) {
          const currentForm = formRef.current;
          request.title = currentForm.title;
          request.description = currentForm.description;
          request.author = currentForm.author;
          request.license = currentForm.license;
          request.visibility = currentForm.visibility;
          request.tags = parseShareTagsInput(currentForm.tagsText);
        }
        const result = await window.api.communityShare.prepareShare(request);
        if (
          sessionRef.current !== currentSession ||
          prepareSeqRef.current !== requestSeq
        ) {
          return;
        }
        setPreview(result);
        if (!preserveForm) {
          hasUserEditedTitleRef.current = false;
          setForm(buildShareFormFieldsFromPreview(result));
        }
        if (result.existingShare) {
          setManagedRecord(result.existingShare);
          upsertRecord(result.existingShare);
        } else {
          setManagedRecord(null);
        }
      } catch (error) {
        if (
          sessionRef.current !== currentSession ||
          prepareSeqRef.current !== requestSeq
        ) {
          return;
        }
        setScanError(
          getShareErrorMessage(
            error,
            t("communityShare.scan.failed", {
              defaultValue:
                "Could not prepare share preview. Please try again.",
            }),
          ),
        );
      } finally {
        if (
          sessionRef.current === currentSession &&
          prepareSeqRef.current === requestSeq
        ) {
          setIsScanning(false);
        }
      }
    },
    [assetId, kind, t, upsertRecord],
  );

  useEffect(() => {
    const nextSession = sessionRef.current + 1;
    sessionRef.current = nextSession;
    prepareSeqRef.current += 1;
    setPreview(null);
    setManagedRecord(null);
    hasUserEditedTitleRef.current = false;
    setForm(INITIAL_SHARE_FORM_FIELDS);
    setIsScanning(false);
    setIsPublishing(false);
    setIsUpdating(false);
    setIsUnpublishing(false);
    setScanError(null);
    setActionError(null);
    setIsServiceUnavailable(false);
    setAutoCopiedShareId(null);
    setMarkdownCopied(false);

    if (isOpen && assetId) {
      void runPrepare({ explicitSession: nextSession, preserveForm: false });
    }

    return () => {
      sessionRef.current += 1;
      prepareSeqRef.current += 1;
    };
  }, [assetId, isOpen, kind, runPrepare]);

  const effectivePreview = useMemo(
    () =>
      managedRecord
        ? preview
        : evaluateCommunitySharePreviewWithForm(preview, form),
    [form, managedRecord, preview],
  );

  const updateFormField = useCallback(
    <K extends keyof ShareFormFields>(field: K, value: ShareFormFields[K]) => {
      if (field === "title") {
        hasUserEditedTitleRef.current = true;
      }
      setForm((prev) => ({ ...prev, [field]: value }));
      setActionError(null);
    },
    [],
  );

  const handlePublish = async () => {
    if (
      !assetId ||
      isPublishing ||
      !effectivePreview ||
      effectivePreview.blocked ||
      scanError !== null ||
      effectivePreview.assetId !== assetId ||
      effectivePreview.kind !== kind
    ) {
      return;
    }
    const trimmedTitle = form.title.trim();
    if (trimmedTitle.length === 0) {
      setActionError(
        t("communityShare.form.titleRequired", {
          defaultValue: "Please enter a title before sharing.",
        }),
      );
      return;
    }

    const currentSession = sessionRef.current;
    const trimmedAuthor = form.author.trim();
    setIsPublishing(true);
    setActionError(null);
    setIsServiceUnavailable(false);
    try {
      const result = await window.api.communityShare.publishShare({
        kind,
        assetId,
        title: trimmedTitle,
        description: form.description.trim(),
        author: trimmedAuthor,
        license: form.license,
        visibility: form.visibility,
        tags: parseShareTagsInput(form.tagsText),
        includeMedia: kind === "prompt",
      });
      const syncedRecord: CommunityShareLocalRecord = {
        ...result.record,
        hasPendingChanges: false,
      };
      upsertRecord(syncedRecord);
      notifyCommunityCatalogChanged(kind);
      saveRememberedShareAuthor(trimmedAuthor);
      if (sessionRef.current !== currentSession) {
        return;
      }
      setPreview({
        ...effectivePreview,
        title: trimmedTitle,
        description: form.description.trim(),
        author: trimmedAuthor,
        license: form.license,
        visibility: form.visibility,
        contentDigest: syncedRecord.contentDigest,
        existingShare: syncedRecord,
      });
      setManagedRecord(syncedRecord);
      hasUserEditedTitleRef.current = false;

      let copied = false;
      try {
        await copyTextToClipboard(result.record.shareUrl);
        copied = true;
      } catch {
        copied = false;
      }

      if (sessionRef.current !== currentSession) {
        return;
      }
      if (copied) {
        setAutoCopiedShareId(result.record.shareId);
        showToast(
          t("communityShare.publishSuccessCopied", {
            defaultValue:
              "Published to Community Store and share link copied to clipboard.",
          }),
          "success",
        );
      } else {
        setAutoCopiedShareId(null);
        showToast(
          t("communityShare.publishSuccess", {
            defaultValue: "Published to Community Store.",
          }),
          "success",
        );
      }
    } catch (error) {
      if (sessionRef.current !== currentSession) {
        return;
      }
      if (isShareServiceUnavailableError(error)) {
        setIsServiceUnavailable(true);
        setActionError(null);
        return;
      }
      setActionError(
        getShareErrorMessage(
          error,
          t("communityShare.publishFailed", {
            defaultValue:
              "Could not publish to Community Store. Please try again.",
          }),
        ),
      );
    } finally {
      if (sessionRef.current === currentSession) {
        setIsPublishing(false);
      }
    }
  };

  const handleCopySanitizedMarkdown = async () => {
    if (!effectivePreview || effectivePreview.blocked || scanError !== null) {
      return;
    }
    try {
      const markdown = formatSanitizedShareMarkdown(effectivePreview, form);
      await copyTextToClipboard(markdown);
      setMarkdownCopied(true);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        setMarkdownCopied(false);
      }, 2000);
      showToast(
        t("communityShare.offline.copiedMarkdown", {
          defaultValue: "Sanitized Markdown copied to clipboard.",
        }),
        "success",
      );
    } catch {
      showToast(
        t("communityShare.copyFailed", {
          defaultValue: "Could not copy to clipboard.",
        }),
        "error",
      );
    }
  };

  const handleExportShareFile = () => {
    if (!effectivePreview || effectivePreview.blocked || scanError !== null) {
      return;
    }
    try {
      const fileName = downloadSanitizedShareFile(effectivePreview, form);
      showToast(
        t("communityShare.offline.exportedFile", {
          fileName,
          defaultValue: "Exported {{fileName}}.",
        }),
        "success",
      );
    } catch {
      showToast(
        t("communityShare.offline.exportFailed", {
          defaultValue: "Could not export share file.",
        }),
        "error",
      );
    }
  };

  const handleUpdate = async () => {
    if (
      !managedRecord ||
      isUpdating ||
      effectivePreview?.blocked ||
      scanError !== null ||
      managedRecord.assetId !== assetId ||
      managedRecord.kind !== kind
    ) {
      return;
    }

    const currentSession = sessionRef.current;
    const resolvedTitle = hasUserEditedTitleRef.current
      ? form.title.trim() || managedRecord.title
      : managedRecord.title.trim() || form.title.trim();
    setIsUpdating(true);
    setActionError(null);
    try {
      const result = await window.api.communityShare.updateShare({
        shareId: managedRecord.shareId,
        title: resolvedTitle,
        description: form.description.trim(),
        author: form.author.trim() || managedRecord.author,
        license: form.license,
        visibility: form.visibility,
        tags: parseShareTagsInput(form.tagsText),
        includeMedia: kind === "prompt",
      });
      const syncedRecord: CommunityShareLocalRecord = {
        ...result.record,
        hasPendingChanges: false,
      };
      upsertRecord(syncedRecord);
      notifyCommunityCatalogChanged(kind);
      if (sessionRef.current !== currentSession) {
        return;
      }
      if (effectivePreview) {
        setPreview({
          ...effectivePreview,
          title: syncedRecord.title || resolvedTitle,
          description: form.description.trim(),
          author: syncedRecord.author || form.author.trim(),
          license: form.license,
          visibility: form.visibility,
          contentDigest: syncedRecord.contentDigest,
          existingShare: syncedRecord,
        });
      }
      setManagedRecord(syncedRecord);
      hasUserEditedTitleRef.current = false;
      showToast(
        t("communityShare.managed.updateSuccess", {
          version: result.version,
          defaultValue: "Updated shared version to v{{version}}.",
        }),
        "success",
      );
    } catch (error) {
      if (sessionRef.current !== currentSession) {
        return;
      }
      setActionError(
        getShareErrorMessage(
          error,
          t("communityShare.managed.updateFailed", {
            defaultValue: "Could not update shared version.",
          }),
        ),
      );
    } finally {
      if (sessionRef.current === currentSession) {
        setIsUpdating(false);
      }
    }
  };

  const handleUnpublish = async () => {
    if (
      !managedRecord ||
      isUnpublishing ||
      managedRecord.assetId !== assetId ||
      managedRecord.kind !== kind
    ) {
      return;
    }

    const currentSession = sessionRef.current;
    const shareId = managedRecord.shareId;
    setIsUnpublishing(true);
    setActionError(null);
    try {
      await window.api.communityShare.unpublishShare(shareId);
      removeRecordByShareId(shareId);
      notifyCommunityCatalogChanged(kind);
      if (sessionRef.current !== currentSession) {
        return;
      }
      setManagedRecord(null);
      showToast(
        t("communityShare.managed.unpublishSuccess", {
          defaultValue: "Removed from Community Store and stopped sharing.",
        }),
        "success",
      );
      onClose();
    } catch (error) {
      if (sessionRef.current !== currentSession) {
        return;
      }
      setActionError(
        getShareErrorMessage(
          error,
          t("communityShare.managed.unpublishFailed", {
            defaultValue: "Could not stop sharing. Please try again.",
          }),
        ),
      );
    } finally {
      if (sessionRef.current === currentSession) {
        setIsUnpublishing(false);
      }
    }
  };

  let hasLocalChanges = false;
  if (managedRecord) {
    if (typeof managedRecord.hasPendingChanges === "boolean") {
      hasLocalChanges = managedRecord.hasPendingChanges;
    } else if (
      !managedRecord.sourceDigest &&
      preview &&
      preview.contentDigest.length > 0
    ) {
      hasLocalChanges = managedRecord.contentDigest !== preview.contentDigest;
    }
  }
  const isServiceUnconfigured = effectivePreview?.serviceConfigured === false;
  const isOfflineFallback = Boolean(
    effectivePreview &&
      !effectivePreview.blocked &&
      scanError === null &&
      (isServiceUnconfigured || isServiceUnavailable),
  );

  return {
    preview: effectivePreview,
    managedRecord,
    isScanning,
    isPublishing,
    isUpdating,
    isUnpublishing,
    scanError,
    actionError,
    hasLocalChanges,
    isServiceUnconfigured,
    isServiceUnavailable,
    isOfflineFallback,
    autoCopiedShareId,
    markdownCopied,
    ...form,
    setTitle: (title: string) => updateFormField("title", title),
    setDescription: (description: string) =>
      updateFormField("description", description),
    setTagsText: (tagsText: string) => updateFormField("tagsText", tagsText),
    setAuthor: (author: string) => updateFormField("author", author),
    setLicense: (license: CommunityShareLicense) =>
      updateFormField("license", license),
    setVisibility: (visibility: CommunityShareVisibility) =>
      updateFormField("visibility", visibility),
    runPrepare,
    handlePublish,
    handleUpdate,
    handleUnpublish,
    handleCopySanitizedMarkdown,
    handleExportShareFile,
  };
}
