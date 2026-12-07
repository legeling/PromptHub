import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type {
  CommunityShareKind,
  CommunityShareLicense,
  CommunityShareLocalRecord,
  CommunityShareVisibility,
  PreparedCommunitySharePreview,
} from "@prompthub/shared/types";

import { useToast } from "../ui/Toast";
import {
  buildShareFormFieldsFromPreview,
  getShareErrorMessage,
  INITIAL_SHARE_FORM_FIELDS,
  parseShareTagsInput,
  type ShareFormFields,
} from "./community-share-utils";
import { useCommunityShareStore } from "./useCommunityShareState";

interface UseCommunityShareModalControllerOptions {
  isOpen: boolean;
  kind: CommunityShareKind;
  assetId: string | null;
  onClose: () => void;
}

/**
 * 轨道 B 分享弹窗控制器：管理会话代次隔离、预检扫描竞态、表单状态、发布、版本更新与下架流程。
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
  const removeRecordByShareId = useCommunityShareStore((state) => state.removeRecordByShareId);

  const [preview, setPreview] = useState<PreparedCommunitySharePreview | null>(null);
  const [managedRecord, setManagedRecord] = useState<CommunityShareLocalRecord | null>(null);
  const [form, setForm] = useState<ShareFormFields>(INITIAL_SHARE_FORM_FIELDS);
  const [isScanning, setIsScanning] = useState(false);
  const [isPublishing, setIsPublishing] = useState(false);
  const [isUpdating, setIsUpdating] = useState(false);
  const [isUnpublishing, setIsUnpublishing] = useState(false);
  const [scanError, setScanError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const sessionRef = useRef(0);
  const prepareSeqRef = useRef(0);

  const runPrepare = useCallback(
    async (explicitSession?: number) => {
      if (!assetId || typeof window.api?.communityShare?.prepareShare !== "function") {
        return;
      }

      const currentSession = explicitSession ?? sessionRef.current;
      const requestSeq = ++prepareSeqRef.current;
      setIsScanning(true);
      setScanError(null);
      setActionError(null);
      try {
        const result = await window.api.communityShare.prepareShare({
          kind,
          assetId,
          includeMedia: kind === "prompt",
        });
        if (sessionRef.current !== currentSession || prepareSeqRef.current !== requestSeq) {
          return;
        }
        setPreview(result);
        setForm(buildShareFormFieldsFromPreview(result));
        if (result.existingShare) {
          setManagedRecord(result.existingShare);
          upsertRecord(result.existingShare);
        } else {
          setManagedRecord(null);
        }
      } catch (error) {
        if (sessionRef.current !== currentSession || prepareSeqRef.current !== requestSeq) {
          return;
        }
        setScanError(
          getShareErrorMessage(
            error,
            t("communityShare.scan.failed", {
              defaultValue: "Could not prepare share preview. Please try again.",
            }),
          ),
        );
      } finally {
        if (sessionRef.current === currentSession && prepareSeqRef.current === requestSeq) {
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
    setForm(INITIAL_SHARE_FORM_FIELDS);
    setIsScanning(false);
    setIsPublishing(false);
    setIsUpdating(false);
    setIsUnpublishing(false);
    setScanError(null);
    setActionError(null);

    if (isOpen && assetId) {
      void runPrepare(nextSession);
    }

    return () => {
      sessionRef.current += 1;
      prepareSeqRef.current += 1;
    };
  }, [assetId, isOpen, kind, runPrepare]);

  const handlePublish = async () => {
    if (
      !assetId || isPublishing || !preview || preview.blocked ||
      scanError !== null || preview.assetId !== assetId || preview.kind !== kind
    ) {
      return;
    }
    const trimmedTitle = form.title.trim();
    if (trimmedTitle.length === 0) {
      setActionError(
        t("communityShare.form.titleRequired", { defaultValue: "Please enter a title before sharing." }),
      );
      return;
    }

    const currentSession = sessionRef.current;
    setIsPublishing(true);
    setActionError(null);
    try {
      const result = await window.api.communityShare.publishShare({
        kind,
        assetId,
        title: trimmedTitle,
        description: form.description.trim(),
        author: form.author.trim(),
        license: form.license,
        visibility: form.visibility,
        tags: parseShareTagsInput(form.tagsText),
        includeMedia: kind === "prompt",
      });
      upsertRecord(result.record);
      if (sessionRef.current !== currentSession) {
        return;
      }
      setManagedRecord(result.record);
      showToast(t("communityShare.publishSuccess", { defaultValue: "Shared to the community store." }), "success");
    } catch (error) {
      if (sessionRef.current !== currentSession) {
        return;
      }
      setActionError(
        getShareErrorMessage(
          error,
          t("communityShare.publishFailed", { defaultValue: "Failed to publish share. Please try again." }),
        ),
      );
    } finally {
      if (sessionRef.current === currentSession) {
        setIsPublishing(false);
      }
    }
  };

  const handleUpdate = async () => {
    if (
      !managedRecord || isUpdating || preview?.blocked ||
      scanError !== null || managedRecord.assetId !== assetId || managedRecord.kind !== kind
    ) {
      return;
    }

    const currentSession = sessionRef.current;
    setIsUpdating(true);
    setActionError(null);
    try {
      const result = await window.api.communityShare.updateShare({
        shareId: managedRecord.shareId,
        title: form.title.trim() || managedRecord.title,
        description: form.description.trim(),
        author: form.author.trim(),
        license: form.license,
        visibility: form.visibility,
        tags: parseShareTagsInput(form.tagsText),
        includeMedia: kind === "prompt",
      });
      upsertRecord(result.record);
      if (sessionRef.current !== currentSession) {
        return;
      }
      setManagedRecord(result.record);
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
          t("communityShare.managed.updateFailed", { defaultValue: "Could not update shared version." }),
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
      !managedRecord || isUnpublishing ||
      managedRecord.assetId !== assetId || managedRecord.kind !== kind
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
      if (sessionRef.current !== currentSession) {
        return;
      }
      setManagedRecord(null);
      showToast(
        t("communityShare.managed.unpublishSuccess", { defaultValue: "Stopped sharing and removed the listing." }),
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
          t("communityShare.managed.unpublishFailed", { defaultValue: "Could not stop sharing. Please try again." }),
        ),
      );
    } finally {
      if (sessionRef.current === currentSession) {
        setIsUnpublishing(false);
      }
    }
  };

  const hasLocalChanges = Boolean(
    managedRecord &&
      preview &&
      preview.contentDigest.length > 0 &&
      managedRecord.contentDigest !== preview.contentDigest,
  );

  return {
    preview, managedRecord, isScanning, isPublishing, isUpdating, isUnpublishing,
    scanError, actionError, hasLocalChanges, ...form,
    setTitle: (title: string) => setForm((prev) => ({ ...prev, title })),
    setDescription: (description: string) => setForm((prev) => ({ ...prev, description })),
    setTagsText: (tagsText: string) => setForm((prev) => ({ ...prev, tagsText })),
    setAuthor: (author: string) => setForm((prev) => ({ ...prev, author })),
    setLicense: (license: CommunityShareLicense) => setForm((prev) => ({ ...prev, license })),
    setVisibility: (visibility: CommunityShareVisibility) => setForm((prev) => ({ ...prev, visibility })),
    runPrepare, handlePublish, handleUpdate, handleUnpublish,
  };
}
