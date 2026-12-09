import * as fs from "fs/promises";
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
const LEGACY_CLI_SKILLS_SUBDIR = "skills";

/**
 * 为 `antigravity-cli` 补充历史 `~/.gemini/antigravity-cli/skills` 的只读兼容发现根目录：
 * 当旧目录真实存在且非符号链接（fail-closed）且与当前共享主写入目录不同时纳入只读发现，
 * 避免老用户手工放在旧目录下的非托管 Skill 在对齐 `~/.gemini/config/skills` 后静默消失。
 *
 * @param platformId - 平台 ID
 * @param platformRootDir - 平台当前根目录
 * @param baseRoots - 基础扫描根目录列表
 * @returns 合并只读兼容目录后的扫描根目录列表
 * @throws {Error} 本函数不主动抛出异常
 */
async function appendLegacyCompatibilityScanRoots(
  platformId: string,
  platformRootDir: string,
  baseRoots: QwenSkillScanRoot[],
): Promise<QwenSkillScanRoot[]> {
  if (platformId !== ANTIGRAVITY_CLI_PLATFORM_ID) {
    return baseRoots;
  }

  const legacySkillsDir = path.resolve(
    platformRootDir,
    LEGACY_CLI_SKILLS_SUBDIR,
  );
  if (baseRoots.some((root) => path.resolve(root.path) === legacySkillsDir)) {
    return baseRoots;
  }

  try {
    const stat = await fs.lstat(legacySkillsDir);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      return baseRoots;
    }
  } catch {
    return baseRoots;
  }

  return [
    ...baseRoots,
    { path: legacySkillsDir, readOnlyDiscovery: true },
  ];
}

type ScanLocalPreview = (paths: string[]) => Promise<ScannedSkill[]>;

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

  const skillsDir = getPlatformSkillsDir(platform);
  const baseScanRoots = getQwenSkillScanRoots(
    platform.id,
    skillsDir,
    options.homeDir,
  );
  const scanRoots = await appendLegacyCompatibilityScanRoots(
    platform.id,
    getPlatformRootDir(platform),
    baseScanRoots,
  );
  const scannedSkills = await scanLocalPreview(
    scanRoots.map((root) => root.path),
  );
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
  if (
    typeof platformSkillPath !== "string" ||
    platformSkillPath.trim().length === 0
  ) {
    throw new Error("Platform skill path is required");
  }

  const skillsDir = path.resolve(getPlatformSkillsDir(platform));
  const targetPath = path.resolve(platformSkillPath);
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
