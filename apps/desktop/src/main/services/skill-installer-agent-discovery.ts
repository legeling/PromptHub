import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";
import type {
  AgentScannedSkill,
  ScannedSkill,
  SkillPlatformScanResult,
} from "@prompthub/shared/types";
import {
  getCherryStudioPlatformSkillMetadata,
  isCherryStudioPlatform,
  uninstallCherryStudioPlatformSkill,
} from "./cherry-studio-skill-platform";
import {
  discoverClaudeDesktopSkillScanRoots,
  isClaudeDesktopPlatform,
  uninstallClaudeDesktopPlatformSkill,
} from "./claude-desktop-skill-platform";
import { fileExists, isPathWithin } from "./skill-installer-internal";
import { getSupportedPlatforms } from "./skill-installer-platform";
import {
  getPlatformRootDir,
  getPlatformSkillsDir,
} from "./skill-installer-utils";
import {
  getQwenSkillScanRoots,
  isReadOnlyQwenSkill,
  type QwenSkillScanRoot,
} from "./qwen-code-assets";

const ANTIGRAVITY_CLI_PLATFORM_ID = "antigravity-cli";
const KIMI_PLATFORM_ID = "kimi";
const LEGACY_KIMI_ROOT_DIR_NAME = ".kimi";
const LEGACY_CLI_SKILLS_SUBDIR = "skills";

/**
 * 安全核验指定路径是否为真实存在的非符号链接目录（fail-closed）。
 *
 * @param dirPath - 待校验目录绝对路径
 * @returns 路径真实存在、为常规目录且非符号链接时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
async function isSafeRegularDirectory(dirPath: string): Promise<boolean> {
  try {
    const stat = await fs.lstat(dirPath);
    return !stat.isSymbolicLink() && stat.isDirectory();
  } catch {
    return false;
  }
}

/**
 * 为存在历史目录迁移的平台补充只读兼容 Skills 发现根目录：
 * - `antigravity-cli`：历史 `~/.gemini/antigravity-cli/skills`；
 * - `kimi`：Kimi CLI 1.x 历史 `~/.kimi/skills`（与新版 Kimi Code 2.x `$KIMI_CODE_HOME/skills` / `~/.kimi-code/skills` 并行只读发现，绝不静默丢弃或修改旧目录）。
 * 所有历史目录及其归属父目录均通过 `lstat` 拒绝符号链接（fail-closed）。
 *
 * @param platformId - 平台 ID
 * @param platformRootDir - 平台当前根目录
 * @param baseRoots - 基础扫描根目录列表
 * @param homeDir - 用户主目录（默认 `os.homedir()`）
 * @returns 合并只读兼容目录后的扫描根目录列表
 * @throws {never} 本函数不主动抛出异常
 */
async function appendLegacyCompatibilityScanRoots(
  platformId: string,
  platformRootDir: string,
  baseRoots: QwenSkillScanRoot[],
  homeDir = os.homedir(),
): Promise<QwenSkillScanRoot[]> {
  let legacyParentDir: string | null = null;
  let legacySkillsDir: string | null = null;
  if (platformId === ANTIGRAVITY_CLI_PLATFORM_ID) {
    legacySkillsDir = path.resolve(platformRootDir, LEGACY_CLI_SKILLS_SUBDIR);
  } else if (platformId === KIMI_PLATFORM_ID) {
    legacyParentDir = path.resolve(homeDir, LEGACY_KIMI_ROOT_DIR_NAME);
    legacySkillsDir = path.resolve(legacyParentDir, LEGACY_CLI_SKILLS_SUBDIR);
  }
  if (!legacySkillsDir) {
    return baseRoots;
  }
  if (baseRoots.some((root) => path.resolve(root.path) === legacySkillsDir)) {
    return baseRoots;
  }
  if (legacyParentDir && !(await isSafeRegularDirectory(legacyParentDir))) {
    return baseRoots;
  }
  if (!(await isSafeRegularDirectory(legacySkillsDir))) {
    return baseRoots;
  }

  return [
    ...baseRoots,
    { path: legacySkillsDir, readOnlyDiscovery: true },
  ];
}

export interface ScanLocalPreviewOptions {
  strictNoSymlinksPaths?: ReadonlySet<string>;
}

type ScanLocalPreview = (
  paths: string[],
  options?: ScanLocalPreviewOptions,
) => Promise<ScannedSkill[]>;

export async function scanAgentPlatformSkills(
  platformId: string,
  scanLocalPreview: ScanLocalPreview,
  options: { homeDir?: string } = {},
): Promise<SkillPlatformScanResult> {
  const platform = getSupportedPlatforms().find(
    (entry) => entry.id === platformId,
  );
  if (!platform) {
    throw new Error(`Unknown platform: ${platformId}`);
  }
  if (platform.skillsSupported === false) {
    return { platform, skillsDir: "", scannedSkills: [] };
  }

  const skillsDir = getPlatformSkillsDir(platform);
  if (isClaudeDesktopPlatform(platform.id)) {
    const accountSkillRoots = await discoverClaudeDesktopSkillScanRoots(
      getPlatformRootDir(platform),
    );
    if (accountSkillRoots.length === 0) {
      return { platform, skillsDir, scannedSkills: [] };
    }
    const strictNoSymlinksPaths = new Set(
      accountSkillRoots.map((rootPath) => path.resolve(rootPath)),
    );
    const scannedSkills = await scanLocalPreview(accountSkillRoots, {
      strictNoSymlinksPaths,
    });
    const agentSkills: AgentScannedSkill[] = scannedSkills.map((skill) => ({
      ...skill,
      installMode: skill.installMode ?? "copy",
      platformSkillPath: skill.localPath,
      platforms: [platform.name],
    }));
    return { platform, skillsDir, scannedSkills: agentSkills };
  }
  const baseScanRoots = getQwenSkillScanRoots(
    platform.id,
    skillsDir,
    options.homeDir,
  );
  const scanRoots = await appendLegacyCompatibilityScanRoots(
    platform.id,
    getPlatformRootDir(platform),
    baseScanRoots,
    options.homeDir,
  );
  const strictNoSymlinksPaths = new Set(
    scanRoots
      .filter((root) => root.readOnlyDiscovery)
      .map((root) => path.resolve(root.path)),
  );
  const rootPaths = scanRoots.map((root) => root.path);
  let scannedSkills: ScannedSkill[];
  if (strictNoSymlinksPaths.size > 0) {
    scannedSkills = await scanLocalPreview(rootPaths, {
      strictNoSymlinksPaths,
    });
  } else {
    scannedSkills = await scanLocalPreview(rootPaths);
  }
  const isCherryStudio = isCherryStudioPlatform(platform.id);
  const agentSkills = await Promise.all(
    scannedSkills.map(async (skill): Promise<AgentScannedSkill> => {
      const platformMetadata = isCherryStudio
        ? await getCherryStudioPlatformSkillMetadata(
            platform,
            skill.localPath,
          ).catch(() => ({ isBuiltin: false }))
        : { isBuiltin: false };

      return {
        ...skill,
        installMode: skill.installMode ?? "copy",
        isPlatformBuiltin: platformMetadata.isBuiltin || undefined,
        isReadOnlyDiscovery:
          isReadOnlyQwenSkill(scanRoots, skill.localPath) || undefined,
        platformSkillPath: skill.localPath,
        platforms: [platform.name],
      };
    }),
  );

  return { platform, skillsDir, scannedSkills: agentSkills };
}

export async function uninstallAgentPlatformSkill(
  platformId: string,
  platformSkillPath: string,
): Promise<void> {
  const platform = getSupportedPlatforms().find(
    (entry) => entry.id === platformId,
  );
  if (!platform) {
    throw new Error(`Unknown platform: ${platformId}`);
  }
  if (platform.skillsSupported === false) {
    throw new Error(`Platform does not support local skills: ${platform.name}`);
  }
  if (
    typeof platformSkillPath !== "string" ||
    platformSkillPath.trim().length === 0
  ) {
    throw new Error("Platform skill path is required");
  }

  const skillsDir = path.resolve(getPlatformSkillsDir(platform));
  const targetPath = path.resolve(platformSkillPath);
  if (isClaudeDesktopPlatform(platform.id)) {
    await uninstallClaudeDesktopPlatformSkill(platform, targetPath);
    return;
  }
  const relativeTarget = path.relative(skillsDir, targetPath);
  if (
    !isPathWithin(skillsDir, targetPath) ||
    relativeTarget === "" ||
    relativeTarget === "."
  ) {
    throw new Error("Path traversal detected: skill path is outside platform");
  }

  if (isCherryStudioPlatform(platform.id)) {
    await uninstallCherryStudioPlatformSkill(platform, targetPath);
    return;
  }

  if (await fileExists(targetPath)) {
    await fs.rm(targetPath, { recursive: true, force: true });
  }
}
