import { ipcRenderer } from "electron";
import { IPC_CHANNELS } from "@prompthub/shared/constants/ipc-channels";
import type { ExportImageResult } from "@prompthub/shared/types/image-export";

/**
 * 预加载层图片导出 API，通过受控 IPC 将单张原图另存到本地磁盘。
 */
export const imageApi = {
  export: (
    source: string,
    suggestedName?: string,
  ): Promise<ExportImageResult> =>
    ipcRenderer.invoke(
      IPC_CHANNELS.IMAGE_EXPORT,
      source,
      suggestedName,
    ) as Promise<ExportImageResult>,
};
