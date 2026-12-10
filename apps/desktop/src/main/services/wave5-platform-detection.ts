import * as os from "node:os";

import { getDefaultPlatformRootDir } from "@prompthub/core/platform-paths";
import type { SkillPlatform } from "@prompthub/shared/constants/platforms";
import type { AgentPlatformDetectionRecord } from "@prompthub/shared/types";

import {
  inspectAgentRootDirectory,
  type AgentDirectoryEntry,
} from "./agent-platform-detection-helpers";
import {
  ALMA_PLATFORM_ID,
  detectAlmaInstallState,
} from "./alma-platform-detection";
import {
  CRUSH_PLATFORM_ID,
  detectCrushInstallState,
} from "./crush-platform-detection";
import {
  detectMiniMaxCodeInstallState,
  MINIMAX_CODE_PLATFORM_ID,
} from "./minimax-code-platform-detection";
import {
  detectVibeInstallState,
  VIBE_PLATFORM_ID,
} from "./vibe-platform-detection";
import {
  detectDevecoInstallState,
  DEVECO_PLATFORM_ID,
} from "./deveco-platform-detection";
import {
  detectStepCodeInstallState,
  STEPCODE_PLATFORM_ID,
} from "./stepcode-platform-detection";
import {
  detectPiDesktopInstallState,
  PI_DESKTOP_PLATFORM_ID,
} from "./pi-desktop-platform-detection";

/** Wave 5 独立平台探测统一上下文。 */
export interface Wave5PlatformDetectContext {
  platform: SkillPlatform;
  rootDir: string;
  rootOverride?: string;
  activePlatform: NodeJS.Platform;
  targetPlatform?: NodeJS.Platform;
  osKey: "darwin" | "win32" | "linux";
  inspectOpts: {
    pathExists: (candidate: string) => Promise<boolean>;
    customPathExistsInjected: boolean;
    listDirectoryEntries?: (
      candidate: string,
    ) => Promise<AgentDirectoryEntry[] | null>;
  };
  readFile?: (candidate: string) => Promise<string>;
  readFileBuffer?: (candidate: string) => Promise<Buffer>;
  parseBinaryPlist: (plistPath: string) => Promise<string | null>;
  resolveExecutable: (candidate: string) => Promise<string | null>;
  customResolveExecutableInjected: boolean;
}

/**
 * 解析跨平台探测模拟时的有效根目录，保持与宿主机实测一致的用户主目录口径。
 *
 * @param context - Wave 5 探测上下文
 * @returns 生效的配置根目录路径
 * @throws {never} 本函数不主动抛出异常
 */
function resolveWave5EffectiveRootDir(
  context: Wave5PlatformDetectContext,
): string {
  if (
    context.targetPlatform &&
    context.targetPlatform !== process.platform &&
    !context.rootOverride
  ) {
    let homeDir = os.homedir();
    if (
      context.activePlatform === "win32" &&
      process.env.USERPROFILE?.trim()
    ) {
      homeDir = process.env.USERPROFILE.trim();
    }
    return getDefaultPlatformRootDir(
      context.platform,
      context.activePlatform,
      process.env,
      homeDir,
    );
  }
  return context.rootDir;
}

/**
 * 统一调度 Wave 5 内置平台（`alma`、`crush`、`minimax-code`、`vibe`、`deveco`、`stepcode`、`pi-desktop`）的防误报分层探测；
 * 非 Wave 5 平台返回 `null` 交由主探测循环按既有分支处理。
 *
 * @param context - Wave 5 探测上下文
 * @returns 命中的平台探测记录或 `null`
 * @throws {never} 本函数不主动抛出异常
 */
export async function detectWave5PlatformRecord(
  context: Wave5PlatformDetectContext,
): Promise<AgentPlatformDetectionRecord | null> {
  const { platform } = context;
  if (
    platform.id !== ALMA_PLATFORM_ID &&
    platform.id !== CRUSH_PLATFORM_ID &&
    platform.id !== MINIMAX_CODE_PLATFORM_ID &&
    platform.id !== VIBE_PLATFORM_ID &&
    platform.id !== DEVECO_PLATFORM_ID &&
    platform.id !== STEPCODE_PLATFORM_ID &&
    platform.id !== PI_DESKTOP_PLATFORM_ID
  ) {
    return null;
  }

  const effectiveRootDir = resolveWave5EffectiveRootDir(context);
  const inspection = await inspectAgentRootDirectory(
    effectiveRootDir,
    context.inspectOpts,
  );

  let installState: AgentPlatformDetectionRecord["installState"] =
    "not-installed";
  if (platform.id === ALMA_PLATFORM_ID) {
    installState = await detectAlmaInstallState(
      platform,
      effectiveRootDir,
      context.activePlatform,
      context.osKey,
      context.inspectOpts,
      {
        readFile: context.readFile,
        readFileBuffer: context.readFileBuffer,
        parseBinaryPlist: context.parseBinaryPlist,
        resolveExecutable: context.resolveExecutable,
      },
    );
  } else if (platform.id === CRUSH_PLATFORM_ID) {
    installState = await detectCrushInstallState(
      platform,
      effectiveRootDir,
      context.activePlatform,
      context.inspectOpts,
      {
        resolveExecutable: context.resolveExecutable,
        customResolveExecutableInjected:
          context.customResolveExecutableInjected,
      },
      context.rootOverride,
    );
  } else if (platform.id === MINIMAX_CODE_PLATFORM_ID) {
    installState = await detectMiniMaxCodeInstallState(
      platform,
      effectiveRootDir,
      context.activePlatform,
      context.osKey,
      context.inspectOpts,
      {
        readFile: context.readFile,
        readFileBuffer: context.readFileBuffer,
        parseBinaryPlist: context.parseBinaryPlist,
        resolveExecutable: context.resolveExecutable,
        customResolveExecutableInjected:
          context.customResolveExecutableInjected,
      },
    );
  } else if (platform.id === VIBE_PLATFORM_ID) {
    installState = await detectVibeInstallState(
      platform,
      effectiveRootDir,
      context.activePlatform,
      context.osKey,
      context.inspectOpts,
      {
        readFile: context.readFile,
        readFileBuffer: context.readFileBuffer,
        parseBinaryPlist: context.parseBinaryPlist,
        resolveExecutable: context.resolveExecutable,
        customResolveExecutableInjected:
          context.customResolveExecutableInjected,
      },
    );
  } else if (platform.id === DEVECO_PLATFORM_ID) {
    installState = await detectDevecoInstallState(
      platform,
      effectiveRootDir,
      context.activePlatform,
      context.inspectOpts,
      {
        resolveExecutable: context.resolveExecutable,
        customResolveExecutableInjected:
          context.customResolveExecutableInjected,
      },
      context.rootOverride,
    );
  } else if (platform.id === STEPCODE_PLATFORM_ID) {
    installState = await detectStepCodeInstallState(
      platform,
      effectiveRootDir,
      context.activePlatform,
      context.inspectOpts,
      {
        resolveExecutable: context.resolveExecutable,
        customResolveExecutableInjected:
          context.customResolveExecutableInjected,
      },
      context.rootOverride,
    );
  } else if (platform.id === PI_DESKTOP_PLATFORM_ID) {
    installState = await detectPiDesktopInstallState(
      platform,
      effectiveRootDir,
      context.activePlatform,
      context.osKey,
      context.inspectOpts,
      {
        readFile: context.readFile,
        readFileBuffer: context.readFileBuffer,
        parseBinaryPlist: context.parseBinaryPlist,
      },
    );
  }

  return {
    platformId: platform.id,
    installState,
    rootDirExists: inspection.existsAsDirectory,
  };
}
