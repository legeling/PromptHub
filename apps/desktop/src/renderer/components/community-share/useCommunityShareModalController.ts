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
  getShareErrorMessage,
  parseShareTagsInput,
} from "./community-share-utils";
import { useCommunityShareStore } from "./useCommunityShareState";

interface UseCommunityShareModalControllerOptions {
  isOpen: boolean;
  kind: CommunityShareKind;
  assetId: string | null;
  onClose: () => void;
}

/**
 * 轨道 B 分享弹窗控制器：管理预检扫描竞态、表单状态、发布、版本更新与下架流程。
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

  const [preview, setPreview] = useState<PreparedCommunitySharePreview | null>(
    null,
  );
  const [managedRecord, setManagedRecord] =
    useState<CommunityShareLocalRecord | null>(null);
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [tagsText, setTagsText] = useState("");
  const [author, setAuthor] = useState("");
  const [license, setLicense] = useState<CommunityShareLicense>("MIT");
  const [visibility, setVisibility] =
    useState<CommunityShareVisibility>("public");
  const [isScanning, setIsScanning] = useState(false);
  const [isPublishing, setIsPublishing] = useState(false);
  const [isUpdating, setIsUpdating] = useState(false);
  const [isUnpublishing, setIsUnpublishing] = useState(false);
  const [scanError, setScanError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const prepareSeqRef = useRef(0);

  const runPrepare = useCallback(async () => {
    if (
      !assetId ||
      typeof window.api?.communityShare?.prepareShare !== "function"
    ) {
      return;
    }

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
      if (prepareSeqRef.current !== requestSeq) {
        return;
      }
      setPreview(result);
      setTitle(result.title);
      setDescription(result.description);
      setAuthor(result.author);
      setLicense(result.license);
      setVisibility(result.visibility);
      setTagsText(result.payload.tags.join(", "));
      if (result.existingShare) {
        setManagedRecord(result.existingShare);
        upsertRecord(result.existingShare);
      } else {
        setManagedRecord(null);
      }
    } catch (error) {
      if (prepareSeqRef.current !== requestSeq) {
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
      if (prepareSeqRef.current === requestSeq) {
        setIsScanning(false);
      }
    }
  }, [assetId, kind, t, upsertRecord]);

  useEffect(() => {
    if (!isOpen || !assetId) {
      prepareSeqRef.current += 1;
      setPreview(null);
      setManagedRecord(null);
      setScanError(null);
      setActionError(null);
      return;
    }
    void runPrepare();
  }, [assetId, isOpen, runPrepare]);

  const handlePublish = async () => {
    if (!assetId || isPublishing || !preview || preview.blocked) {
      return;
    }
    const trimmedTitle = title.trim();
    if (trimmedTitle.length === 0) {
      setActionError(
        t("communityShare.form.titleRequired", {
          defaultValue: "Please enter a title before sharing.",
        }),
      );
      return;
    }

    setIsPublishing(true);
    setActionError(null);
    try {
      const result = await window.api.communityShare.publishShare({
        kind,
        assetId,
        title: trimmedTitle,
        description: description.trim(),
        author: author.trim(),
        license,
        visibility,
        tags: parseShareTagsInput(tagsText),
        includeMedia: kind === "prompt",
      });
      setManagedRecord(result.record);
      upsertRecord(result.record);
      showToast(
        t("communityShare.publishSuccess", {
          defaultValue: "Shared to the community store.",
        }),
        "success",
      );
    } catch (error) {
      setActionError(
        getShareErrorMessage(
          error,
          t("communityShare.publishFailed", {
            defaultValue: "Failed to publish share. Please try again.",
          }),
        ),
      );
    } finally {
      setIsPublishing(false);
    }
  };

  const handleUpdate = async () => {
    if (!managedRecord || isUpdating || preview?.blocked) {
      return;
    }

    setIsUpdating(true);
    setActionError(null);
    try {
      const result = await window.api.communityShare.updateShare({
        shareId: managedRecord.shareId,
        title: title.trim() || managedRecord.title,
        description: description.trim(),
        author: author.trim(),
        license,
        visibility,
        tags: parseShareTagsInput(tagsText),
        includeMedia: kind === "prompt",
      });
      setManagedRecord(result.record);
      upsertRecord(result.record);
      showToast(
        t("communityShare.managed.updateSuccess", {
          version: result.version,
          defaultValue: "Updated shared version to v{{version}}.",
        }),
        "success",
      );
    } catch (error) {
      setActionError(
        getShareErrorMessage(
          error,
          t("communityShare.managed.updateFailed", {
            defaultValue: "Could not update shared version.",
          }),
        ),
      );
    } finally {
      setIsUpdating(false);
    }
  };

  const handleUnpublish = async () => {
    if (!managedRecord || isUnpublishing) {
      return;
    }

    setIsUnpublishing(true);
    setActionError(null);
    try {
      await window.api.communityShare.unpublishShare(managedRecord.shareId);
      removeRecordByShareId(managedRecord.shareId);
      setManagedRecord(null);
      showToast(
        t("communityShare.managed.unpublishSuccess", {
          defaultValue: "Stopped sharing and removed the listing.",
        }),
        "success",
      );
      onClose();
    } catch (error) {
      setActionError(
        getShareErrorMessage(
          error,
          t("communityShare.managed.unpublishFailed", {
            defaultValue: "Could not stop sharing. Please try again.",
          }),
        ),
      );
    } finally {
      setIsUnpublishing(false);
    }
  };

  const hasLocalChanges = Boolean(
    managedRecord &&
      preview &&
      preview.contentDigest.length > 0 &&
      managedRecord.contentDigest !== preview.contentDigest,
  );

  return {
    preview,
    managedRecord,
    title,
    description,
    tagsText,
    author,
    license,
    visibility,
    isScanning,
    isPublishing,
    isUpdating,
    isUnpublishing,
    scanError,
    actionError,
    hasLocalChanges,
    setTitle,
    setDescription,
    setTagsText,
    setAuthor,
    setLicense,
    setVisibility,
    runPrepare,
    handlePublish,
    handleUpdate,
    handleUnpublish,
  };
}
