import type { ReactElement } from "react";
import { STARTUP_RECOVERY_MODE_CROSS_DEVICE } from "./cross-device-migration-model";
import { StartupErrorPage } from "./StartupErrorPage";

/**
 * 供 `main.tsx` 按需懒加载的跨机目录直搬早期启动恢复入口页面，避免将恢复界面打入主入口首屏包。
 *
 * @returns 处于跨机迁移恢复模式的启动恢复页
 * @throws {never} 本函数不主动抛出异常
 */
export default function CrossDeviceStartupRecovery(): ReactElement {
  return <StartupErrorPage recoveryMode={STARTUP_RECOVERY_MODE_CROSS_DEVICE} />;
}
