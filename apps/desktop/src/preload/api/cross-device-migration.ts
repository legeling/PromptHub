import { IPC_CHANNELS } from "@prompthub/shared/constants/ipc-channels";
import type { CrossDeviceMigrationApi } from "@prompthub/shared/types/cross-device-migration";
import { ipcRenderer } from "electron";

/**
 * 跨机目录直搬只读诊断、受控自愈与重启 Preload API。
 */
export const crossDeviceMigrationApi: CrossDeviceMigrationApi = {
  diagnose: () =>
    ipcRenderer.invoke(IPC_CHANNELS.CROSS_DEVICE_MIGRATION_DIAGNOSE),
  repair: () =>
    ipcRenderer.invoke(IPC_CHANNELS.CROSS_DEVICE_MIGRATION_REPAIR),
  restart: () =>
    ipcRenderer.invoke(IPC_CHANNELS.CROSS_DEVICE_MIGRATION_RESTART),
};
