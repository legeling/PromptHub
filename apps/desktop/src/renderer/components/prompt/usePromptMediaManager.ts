import { useCallback, useEffect, useRef, useState } from "react";
import type { DragEvent as ReactDragEvent } from "react";

const IMAGE_EXTENSIONS = new Set([".jpg", ".jpeg", ".png", ".gif", ".webp"]);
const VIDEO_EXTENSIONS = new Set([".mp4", ".webm", ".mov", ".avi", ".mkv"]);

function getFileExtension(file: File): string {
  const dotIndex = file.name.lastIndexOf(".");
  if (dotIndex !== -1) {
    return file.name.slice(dotIndex).toLowerCase();
  }

  switch (file.type) {
    case "image/jpeg":
      return ".jpg";
    case "image/png":
      return ".png";
    case "image/gif":
      return ".gif";
    case "image/webp":
      return ".webp";
    case "video/mp4":
      return ".mp4";
    case "video/webm":
      return ".webm";
    case "video/quicktime":
      return ".mov";
    default:
      return "";
  }
}

function isImageFile(file: File): boolean {
  const extension = getFileExtension(file);
  return file.type.startsWith("image/") && IMAGE_EXTENSIONS.has(extension);
}

function isVideoFile(file: File): boolean {
  const extension = getFileExtension(file);
  return file.type.startsWith("video/") && VIDEO_EXTENSIONS.has(extension);
}

function buildDroppedMediaFileName(file: File, extension: string): string {
  const stem = file.name
    .replace(/\.[^.]*$/, "")
    .replace(/[^a-zA-Z0-9_-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 48);
  const safeStem = stem || "media";
  const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  return `${safeStem}-${suffix}${extension}`;
}

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result !== "string") {
        reject(new Error("Failed to read dropped file"));
        return;
      }

      const commaIndex = reader.result.indexOf(",");
      if (commaIndex === -1) {
        reject(new Error("Failed to parse dropped file"));
        return;
      }

      resolve(reader.result.slice(commaIndex + 1));
    };
    reader.onerror = () => reject(new Error("Failed to read dropped file"));
    reader.readAsDataURL(file);
  });
}

const BASE64_DATA_URL_MARKER = ",";

/** 新增图片时向调用方透传的原始字节与会话序号载体（用于离线元数据探测防竞态）。 */
export interface AddedPromptImagePayload {
  fileName: string;
  bytes: Uint8Array;
  sessionId: number;
  probeSeq: number;
}

/**
 * 安全将 Base64 或 Data URL 文本解码为 `Uint8Array`，非法输入返回 `null`。
 *
 * @param rawBase64 - Base64 字符串或 Data URL
 * @returns 解码后的字节视图或 `null`
 * @throws {never} 本函数捕获异常并返回 `null`
 */
function decodeBase64Bytes(rawBase64: string): Uint8Array | null {
  const trimmed = rawBase64.trim();
  if (trimmed.length === 0) {
    return null;
  }

  const markerIndex = trimmed.indexOf(BASE64_DATA_URL_MARKER);
  let payload = trimmed;
  if (markerIndex !== -1) {
    payload = trimmed.slice(markerIndex + 1);
  }

  try {
    const binary = globalThis.atob(payload);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
    return bytes;
  } catch {
    return null;
  }
}

interface PromptMediaManagerOptions {
  isOpen: boolean;
  initialImages?: string[];
  initialVideos?: string[];
  translate: (key: string, fallback?: string) => string;
  showToast: (message: string, type?: "info" | "success" | "error") => void;
  onImagesAdded?: (items: AddedPromptImagePayload[]) => void;
}

/**
 * Shallow-compare two string arrays by value (not reference)
 * 浅比较两个字符串数组的值（非引用）
 */
function arraysEqual(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function usePromptMediaManager({
  isOpen,
  initialImages = [],
  initialVideos = [],
  translate,
  showToast,
  onImagesAdded,
}: PromptMediaManagerOptions) {
  const [images, setImages] = useState<string[]>(initialImages);
  const [videos, setVideos] = useState<string[]>(initialVideos);
  const [showUrlInput, setShowUrlInput] = useState(false);
  const [imageUrl, setImageUrl] = useState("");
  const [isDownloadingImage, setIsDownloadingImage] = useState(false);
  const [pendingPastes, setPendingPastes] = useState(0);
  const [isDraggingMedia, setIsDraggingMedia] = useState(false);
  const isMountedRef = useRef(true);
  const isOpenRef = useRef(isOpen);
  const modalSessionRef = useRef(0);
  const imageProbeSeqRef = useRef(0);
  const activeImagesRef = useRef<string[]>(initialImages);
  const onImagesAddedRef = useRef(onImagesAdded);
  onImagesAddedRef.current = onImagesAdded;

  useEffect(() => {
    // StrictMode replays setup after cleanup; async media results must remain
    // eligible while the component is mounted again.
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      isOpenRef.current = false;
      modalSessionRef.current += 1;
      imageProbeSeqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    isOpenRef.current = isOpen;
    // 弹窗打开或关闭均推进会话号，确保旧会话中尚未返回的异步读图/探测结果全部失效
    modalSessionRef.current += 1;
    imageProbeSeqRef.current += 1;
    if (!isOpen) {
      setIsDownloadingImage(false);
      setIsDraggingMedia(false);
    }
  }, [isOpen]);

  const canApplyAsyncResult = useCallback(
    (sessionId = modalSessionRef.current) =>
      isMountedRef.current &&
      isOpenRef.current &&
      sessionId === modalSessionRef.current,
    [],
  );

  const updateImages = useCallback(
    (next: string[] | ((prev: string[]) => string[])) => {
      let resolved: string[];
      if (typeof next === "function") {
        resolved = next(activeImagesRef.current);
      } else {
        resolved = next;
      }
      activeImagesRef.current = resolved;
      if (resolved.length === 0) {
        imageProbeSeqRef.current += 1;
      }
      setImages(resolved);
    },
    [],
  );

  const invalidateImageProbe = useCallback(() => {
    imageProbeSeqRef.current += 1;
  }, []);

  const showMediaUploadError = useCallback(() => {
    showToast(
      translate(
        "prompt.uploadFailed",
        "Could not add media. Check the link or file and try again.",
      ),
      "error",
    );
  }, [showToast, translate]);

  const showImageUrlError = useCallback(
    (message?: string) => {
      const normalized = message?.toLowerCase() ?? "";
      const isBlockedNetworkAddress =
        normalized.includes("internal network addresses") ||
        normalized.includes("local network addresses");

      if (isBlockedNetworkAddress) {
        showToast(
          translate(
            "prompt.internalImageUrlBlocked",
            "Self-hosted web does not fetch local or private-network image URLs by default. Upload the file manually or use a public URL.",
          ),
          "error",
        );
        return;
      }

      showMediaUploadError();
    },
    [showMediaUploadError, showToast, translate],
  );

  // Track previous initial values to avoid infinite re-render loops
  // caused by callers passing new array references with same content
  // 跟踪上一次的初始值，避免调用方传入相同内容但不同引用的数组导致无限重渲染
  const prevInitialImagesRef = useRef<string[]>(initialImages);
  const prevInitialVideosRef = useRef<string[]>(initialVideos);

  useEffect(() => {
    if (!isOpen) return;

    const imagesChanged = !arraysEqual(
      prevInitialImagesRef.current,
      initialImages,
    );
    const videosChanged = !arraysEqual(
      prevInitialVideosRef.current,
      initialVideos,
    );

    if (imagesChanged) {
      updateImages(initialImages);
      prevInitialImagesRef.current = initialImages;
    }
    if (videosChanged) {
      setVideos(initialVideos);
      prevInitialVideosRef.current = initialVideos;
    }
  }, [initialImages, initialVideos, isOpen, updateImages]);

  const handleSelectImage = useCallback(async () => {
    const opSession = modalSessionRef.current;
    try {
      const selectImage = window.electron?.selectImage;
      if (!selectImage) {
        throw new Error("Image picker is unavailable");
      }

      const filePaths = await selectImage();
      if (!canApplyAsyncResult(opSession)) {
        return;
      }
      if (!filePaths || filePaths.length === 0) {
        return;
      }

      // 确认选中文件后立即分配单调探测序号，后续移除/换图/关窗均可立刻作废本次读图
      imageProbeSeqRef.current += 1;
      const probeSeq = imageProbeSeqRef.current;

      const saveImage = window.electron?.saveImage;
      if (!saveImage) {
        throw new Error("Image copy bridge is unavailable");
      }

      const savedImages = await saveImage(filePaths);
      if (!canApplyAsyncResult(opSession)) {
        return;
      }
      if (savedImages.length === 0) {
        showMediaUploadError();
        return;
      }

      updateImages((prev) => [...prev, ...savedImages]);

      // 选择本地图片后按需异步读取字节供元数据探测器使用，返回前复核会话、序号与图片仍在当前列表
      const readImageBase64 = window.electron?.readImageBase64;
      if (
        onImagesAddedRef.current &&
        typeof readImageBase64 === "function"
      ) {
        void Promise.all(
          savedImages.map(async (fileName) => {
            try {
              const encoded = await readImageBase64(fileName);
              if (!encoded) {
                return null;
              }
              const bytes = decodeBase64Bytes(encoded);
              if (bytes === null) {
                return null;
              }
              return {
                fileName,
                bytes,
                sessionId: opSession,
                probeSeq,
              };
            } catch {
              return null;
            }
          }),
        ).then((resolvedItems) => {
          if (
            !canApplyAsyncResult(opSession) ||
            probeSeq !== imageProbeSeqRef.current
          ) {
            return;
          }
          const validItems: AddedPromptImagePayload[] = [];
          for (const item of resolvedItems) {
            if (
              item !== null &&
              activeImagesRef.current.includes(item.fileName)
            ) {
              validItems.push(item);
            }
          }
          if (validItems.length > 0 && onImagesAddedRef.current) {
            onImagesAddedRef.current(validItems);
          }
        });
      }
    } catch (error) {
      if (!canApplyAsyncResult(opSession)) {
        return;
      }
      console.error("Failed to select images:", error);
      showMediaUploadError();
    }
  }, [canApplyAsyncResult, showMediaUploadError, updateImages]);

  const handleRemoveImage = useCallback(
    (index: number) => {
      // 移除图片立即推进探测序号，阻断该图仍在飞行中的异步元数据读取回写
      imageProbeSeqRef.current += 1;
      updateImages((prev) =>
        prev.filter((_, itemIndex) => itemIndex !== index),
      );
    },
    [updateImages],
  );

  const handleSelectVideo = useCallback(async () => {
    try {
      const bridge = window.electron;
      if (!bridge?.selectVideo || !bridge.saveVideo) throw new Error("Video picker unavailable");
      const filePaths = await bridge.selectVideo();
      if (!canApplyAsyncResult()) {
        return;
      }
      if (filePaths && filePaths.length > 0) {
        const savedVideos = await bridge.saveVideo(filePaths);
        if (!savedVideos?.length) throw new Error("Video copy failed");
        if (savedVideos && canApplyAsyncResult()) {
          setVideos((prev) => [...prev, ...savedVideos]);
        }
      }
    } catch (error) {
      if (!canApplyAsyncResult()) {
        return;
      }
      console.error("Failed to select videos:", error);
      showMediaUploadError();
    }
  }, [canApplyAsyncResult, showMediaUploadError]);

  const handleRemoveVideo = useCallback((index: number) => {
    setVideos((prev) => prev.filter((_, itemIndex) => itemIndex !== index));
  }, []);

  const saveDroppedImage = useCallback(
    async (
      file: File,
      opSession: number,
    ): Promise<{ fileName: string; base64: string } | null> => {
      const extension = getFileExtension(file);
      const fileName = buildDroppedMediaFileName(file, extension);
      const base64 = await readFileAsBase64(file);
      if (!canApplyAsyncResult(opSession)) {
        return null;
      }
      const saved = await window.electron?.saveImageBase64?.(fileName, base64);
      if (!saved || !canApplyAsyncResult(opSession)) {
        return null;
      }
      return {
        fileName,
        base64,
      };
    },
    [canApplyAsyncResult],
  );

  const saveDroppedVideo = useCallback(
    async (file: File): Promise<string | null> => {
      const extension = getFileExtension(file);
      const fileName = buildDroppedMediaFileName(file, extension);
      const base64 = await readFileAsBase64(file);
      if (!canApplyAsyncResult()) {
        return null;
      }
      const saved = await window.electron?.saveVideoBase64?.(fileName, base64);
      return saved && canApplyAsyncResult() ? fileName : null;
    },
    [canApplyAsyncResult],
  );

  const handleMediaDragOver = useCallback(
    (event: ReactDragEvent<HTMLElement>) => {
      event.preventDefault();
      event.stopPropagation();
      event.dataTransfer.dropEffect = "copy";
      setIsDraggingMedia(true);
    },
    [],
  );

  const handleMediaDragLeave = useCallback(
    (event: ReactDragEvent<HTMLElement>) => {
      event.preventDefault();
      event.stopPropagation();
      if (event.currentTarget.contains(event.relatedTarget as Node | null)) {
        return;
      }
      setIsDraggingMedia(false);
    },
    [],
  );

  const handleMediaDrop = useCallback(
    async (event: ReactDragEvent<HTMLElement>) => {
      event.preventDefault();
      event.stopPropagation();
      setIsDraggingMedia(false);

      const files = Array.from(event.dataTransfer.files);
      if (files.length === 0) return;

      const imageFiles = files.filter(isImageFile);
      const videoFiles = files.filter(isVideoFile);

      if (imageFiles.length === 0 && videoFiles.length === 0) {
        showToast(
          translate(
            "prompt.mediaDropUnsupported",
            "Only image or video files can be dropped.",
          ),
          "error",
        );
        return;
      }

      const opSession = modalSessionRef.current;
      let probeSeq = imageProbeSeqRef.current;
      if (imageFiles.length > 0) {
        imageProbeSeqRef.current += 1;
        probeSeq = imageProbeSeqRef.current;
      }

      try {
        const savedImageRecords = (
          await Promise.all(
            imageFiles.map((file) => saveDroppedImage(file, opSession)),
          )
        ).filter(
          (entry): entry is { fileName: string; base64: string } =>
            entry !== null,
        );
        const savedImages = savedImageRecords.map((entry) => entry.fileName);
        const savedVideos = (
          await Promise.all(videoFiles.map(saveDroppedVideo))
        ).filter((fileName): fileName is string => Boolean(fileName));

        if (!canApplyAsyncResult(opSession)) {
          return;
        }

        if (savedImages.length > 0) {
          updateImages((prev) => [...prev, ...savedImages]);
          if (
            onImagesAddedRef.current &&
            probeSeq === imageProbeSeqRef.current
          ) {
            const addedPayloads: AddedPromptImagePayload[] = [];
            for (const record of savedImageRecords) {
              const bytes = decodeBase64Bytes(record.base64);
              if (
                bytes !== null &&
                activeImagesRef.current.includes(record.fileName)
              ) {
                addedPayloads.push({
                  fileName: record.fileName,
                  bytes,
                  sessionId: opSession,
                  probeSeq,
                });
              }
            }
            if (addedPayloads.length > 0) {
              onImagesAddedRef.current(addedPayloads);
            }
          }
        }
        if (savedVideos.length > 0) {
          setVideos((prev) => [...prev, ...savedVideos]);
        }

        if (savedImages.length + savedVideos.length > 0) {
          showToast(
            translate("prompt.uploadSuccess", "Media added"),
            "success",
          );
        } else {
          showToast(
            translate(
              "prompt.uploadFailed",
              "Could not add media. Check the link or file and try again.",
            ),
            "error",
          );
        }
      } catch (error) {
        if (!canApplyAsyncResult(opSession)) {
          return;
        }
        console.error("Failed to save dropped media:", error);
        showToast(
          translate(
            "prompt.uploadFailed",
            "Could not add media. Check the link or file and try again.",
          ),
          "error",
        );
      }
    },
    [
      canApplyAsyncResult,
      saveDroppedImage,
      saveDroppedVideo,
      showToast,
      translate,
      updateImages,
    ],
  );

  const handleUrlUpload = useCallback(
    async (url: string) => {
      if (!url.trim()) return;

      setIsDownloadingImage(true);
      showToast(
        translate("prompt.downloadingImage", "Downloading image..."),
        "info",
      );

      let timeoutId: number | null = null;
      try {
        const timeoutPromise = new Promise<null>((_, reject) => {
          timeoutId = window.setTimeout(() => {
            timeoutId = null;
            reject(new Error("timeout"));
          }, 30000);
        });
        const downloadPromise = window.electron?.downloadImage?.(url);
        const fileName = await Promise.race([downloadPromise, timeoutPromise]);

        if (!canApplyAsyncResult()) {
          return;
        }

        if (fileName) {
          updateImages((prev) => [...prev, fileName]);
          showToast(
            translate("prompt.uploadSuccess", "Media added"),
            "success",
          );
        } else {
          showImageUrlError();
        }
      } catch (error) {
        if (!canApplyAsyncResult()) {
          return;
        }

        console.error("Failed to upload image from URL:", error);
        if (error instanceof Error && error.message === "timeout") {
          showToast(
            translate(
              "prompt.downloadTimeout",
              "Image download timed out. Check the network or URL.",
            ),
            "error",
          );
        } else {
          showImageUrlError(
            error instanceof Error ? error.message : String(error),
          );
        }
      } finally {
        if (timeoutId !== null) {
          window.clearTimeout(timeoutId);
        }
        if (canApplyAsyncResult()) {
          setIsDownloadingImage(false);
        }
      }
    },
    [canApplyAsyncResult, showImageUrlError, showToast, translate, updateImages],
  );

  useEffect(() => {
    if (!isOpen) return;

    const handlePaste = async (event: ClipboardEvent) => {
      const items = event.clipboardData?.items;
      if (!items) return;

      for (const item of items) {
        if (item.type.indexOf("image") !== -1) {
          const blob = item.getAsFile();
          if (blob) {
            const opSession = modalSessionRef.current;
            imageProbeSeqRef.current += 1;
            const probeSeq = imageProbeSeqRef.current;
            setPendingPastes(n => n + 1);
            try {
              const buffer = await blob.arrayBuffer();
              if (!canApplyAsyncResult(opSession)) {
                return;
              }
              const fileName = await window.electron?.saveImageBuffer?.(buffer);
              if (!fileName) throw new Error("Clipboard image was not saved");
              if (canApplyAsyncResult(opSession)) {
                updateImages((prev) => [...prev, fileName]);
                if (
                  onImagesAddedRef.current &&
                  probeSeq === imageProbeSeqRef.current &&
                  activeImagesRef.current.includes(fileName)
                ) {
                  onImagesAddedRef.current([
                    {
                      fileName,
                      bytes: new Uint8Array(buffer),
                      sessionId: opSession,
                      probeSeq,
                    },
                  ]);
                }
              }
            } catch (error) {
              if (!canApplyAsyncResult(opSession)) {
                return;
              }
              console.error("Failed to save pasted image:", error);
              showMediaUploadError();
            } finally {
              if (isMountedRef.current) setPendingPastes(n => n - 1);
            }
          }
        }
      }
    };

    window.addEventListener("paste", handlePaste);
    return () => {
      window.removeEventListener("paste", handlePaste);
    };
  }, [canApplyAsyncResult, isOpen, showMediaUploadError, updateImages]);

  return {
    isPasting: pendingPastes > 0,
    imageUrl,
    images,
    isDownloadingImage,
    isDraggingMedia,
    setImageUrl,
    setImages: updateImages,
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
  };
}
