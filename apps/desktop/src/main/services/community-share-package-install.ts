import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  CorePluginLibraryService,
  parseGitHubRepoForShare,
  type CommunityShareClient,
  type CommunityShareLocalStore,
} from "@prompthub/core";
import {
  COMMUNITY_SHARE_LIMITS,
  type CommunityPackageShareKind,
  type CommunitySharePackageRemoteDetail,
  type InstallCommunityPackageRequest,
  type InstallCommunityPackageResult,
  type Skill,
  type SkillSafetyReport,
} from "@prompthub/shared/types";
import { computeSkillPackageFingerprintV1Sync } from "@prompthub/shared/utils/skill-source-update";
import type { SkillDB } from "../database/skill";
import { extractSkillZipArchive } from "./skill-archive-extractor";
import { isPathWithin } from "./skill-installer-internal";
import { materializeRemoteGitSkillPackage } from "./skill-installer-remote-package";
import { readLocalRepoFileBuffersByPath } from "./skill-installer-repo";
import { saveToLocalRepoBySkillId } from "./skill-installer-replacement";
import { validateMaterializedSkillPackage } from "./skill-package-validation";
import { scanSkillSafetyPreflight } from "./skill-safety-scan";

const PLUGIN_MANIFEST_CANDIDATES = [
  ".claude-plugin/plugin.json",
  ".codex-plugin/plugin.json",
  "plugin.json",
  "manifest.json",
] as const;

/** 社区 Skill / Plugin 安装执行依赖注入集合。 */
export interface CommunitySharePackageInstallDeps {
  client: CommunityShareClient;
  localStore: CommunityShareLocalStore;
  skillDB: SkillDB;
  pluginService: CorePluginLibraryService;
  resolveEdgeBaseUrl: () => string;
  fetchFn: typeof fetch;
  runSafetyScan?: (
    packageDir: string,
    content?: string,
  ) => Promise<SkillSafetyReport>;
  materializeGitSkill?: (input: {
    repoUrl: string;
    branch?: string;
    directory?: string;
    skillName?: string;
    stagingRoot: string;
  }) => Promise<{ repoPath: string; resolvedDirectory: string }>;
  saveSkillPackageFiles?: (skill: Skill, sourceDir: string) => Promise<string>;
}

/**
 * 构造社区商店包来源的唯一绑定标识。
 *
 * @param kind - `skill` 或 `plugin`
 * @param shareId - 12 位社区分享短 ID
 * @returns 形如 `community-share:skill:<shareId>` 的稳定来源 ID
 * @throws {Error} 本函数不主动抛出异常
 */
export function buildCommunityPackageSourceId(
  kind: CommunityPackageShareKind,
  shareId: string,
): string {
  return `community-share:${kind}:${shareId}`;
}

/**
 * 校验并核对包级详情的既有导入绑定，仅接受与当前 `shareId` 严格同源且仍存在于本地库的资产。
 *
 * @param detail - 远端社区包详情
 * @param deps - 本地 Skill / Plugin 存储
 * @returns 修正后的详情对象（不再指向已删除或手动同名资产）
 * @throws {Error} 本函数不主动抛出异常
 */
export function reconcilePackageDetailExistingImport(
  detail: CommunitySharePackageRemoteDetail,
  deps: Pick<CommunitySharePackageInstallDeps, "skillDB" | "pluginService">,
): CommunitySharePackageRemoteDetail {
  const expectedSourceId = buildCommunityPackageSourceId(
    detail.kind,
    detail.shareId,
  );

  if (detail.kind === "skill") {
    const existingBySource = deps.skillDB.getBySourceId(expectedSourceId);
    if (existingBySource === null) {
      return { ...detail, existingImport: undefined };
    }
    const importedVersion = detail.existingImport?.importedVersion ?? 1;
    return {
      ...detail,
      existingImport: {
        assetId: existingBySource.id,
        importedVersion,
        hasUpdate: detail.version > importedVersion,
      },
    };
  }

  const library = deps.pluginService.read();
  const existingPlugin = library.plugins.find(
    (entry) =>
      entry.source.kind === "market" &&
      entry.source.sourceId === expectedSourceId,
  );
  if (existingPlugin === undefined) {
    return { ...detail, existingImport: undefined };
  }
  const importedVersion = detail.existingImport?.importedVersion ?? 1;
  return {
    ...detail,
    existingImport: {
      assetId: existingPlugin.id,
      importedVersion,
      hasUpdate: detail.version > importedVersion,
    },
  };
}

/**
 * 受控有界下载社区 R2 托管 ZIP 并强制校验同源与 SHA-256 完整性。
 *
 * @param downloadUrl - 远端下载链接
 * @param expectedSha256 - 期望的 64 位小写十六进制 SHA-256
 * @param edgeBaseUrl - 当前配置的社区边缘服务根地址
 * @param fetchFn - 网络请求实现
 * @returns 校验通过的 ZIP 原始字节
 * @throws {Error} 当链接跨源、超体积或 SHA-256 校验失败时抛出异常
 */
async function downloadVerifiedCommunityZip(
  downloadUrl: string,
  expectedSha256: string,
  edgeBaseUrl: string,
  fetchFn: typeof fetch,
): Promise<Uint8Array> {
  let targetUrl: URL;
  let edgeUrl: URL;
  try {
    targetUrl = new URL(downloadUrl);
    edgeUrl = new URL(edgeBaseUrl);
  } catch {
    throw new Error("Invalid community package download URL");
  }
  if (targetUrl.origin !== edgeUrl.origin) {
    throw new Error(
      `Refusing to download community package from untrusted origin: ${targetUrl.origin}`,
    );
  }
  if (
    !/^[a-f0-9]{64}$/i.test(expectedSha256)
  ) {
    throw new Error("Community package metadata is missing a valid SHA-256 digest");
  }

  const response = await fetchFn(targetUrl.toString(), {
    method: "GET",
    redirect: "error",
  });
  if (!response.ok) {
    throw new Error(
      `Failed to download community package archive (HTTP ${response.status})`,
    );
  }

  const declaredLength = Number.parseInt(
    response.headers.get("content-length") ?? "",
    10,
  );
  if (
    Number.isFinite(declaredLength) &&
    declaredLength > COMMUNITY_SHARE_LIMITS.MAX_PACKAGE_ZIP_BYTES
  ) {
    throw new Error(
      `Community package archive exceeds ${COMMUNITY_SHARE_LIMITS.MAX_PACKAGE_ZIP_BYTES} bytes limit`,
    );
  }

  let bytes: Uint8Array;
  if (response.body !== null) {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (value) {
        total += value.byteLength;
        if (total > COMMUNITY_SHARE_LIMITS.MAX_PACKAGE_ZIP_BYTES) {
          await reader.cancel().catch(() => {});
          throw new Error(
            `Community package archive exceeds ${COMMUNITY_SHARE_LIMITS.MAX_PACKAGE_ZIP_BYTES} bytes limit`,
          );
        }
        chunks.push(value);
      }
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    bytes = merged;
  } else {
    const buffer = new Uint8Array(await response.arrayBuffer());
    if (buffer.byteLength > COMMUNITY_SHARE_LIMITS.MAX_PACKAGE_ZIP_BYTES) {
      throw new Error(
        `Community package archive exceeds ${COMMUNITY_SHARE_LIMITS.MAX_PACKAGE_ZIP_BYTES} bytes limit`,
      );
    }
    bytes = buffer;
  }

  const actualSha256 = crypto.createHash("sha256").update(bytes).digest("hex");
  if (actualSha256.toLowerCase() !== expectedSha256.toLowerCase()) {
    throw new Error(
      `Community package integrity check failed (expected SHA-256 ${expectedSha256.slice(0, 12)}..., got ${actualSha256.slice(0, 12)}...)`,
    );
  }
  return bytes;
}

/**
 * 检查解压后的目录树是否包含任何符号链接。
 *
 * @param rootDir - 目录根路径
 * @throws {Error} 发现符号链接时立即抛错
 */
function assertNoSymlinksInDirectory(rootDir: string): void {
  const walk = (dir: string): void => {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      const stat = fs.lstatSync(fullPath);
      if (stat.isSymbolicLink()) {
        throw new Error(`Unsafe symlink detected in extracted package: ${entry.name}`);
      }
      if (stat.isDirectory()) {
        walk(fullPath);
      }
    }
  };
  walk(rootDir);
}

/**
 * 定位安全解压后的 Skill 或 Plugin 实际包根目录（支持顶层直放或单层包裹目录）。
 *
 * @param kind - `skill` 或 `plugin`
 * @param extractDir - 解压目标目录
 * @returns 包根目录绝对路径
 * @throws {Error} 当未找到合法清单文件时抛出异常
 */
function resolveExtractedPackageRoot(
  kind: CommunityPackageShareKind,
  extractDir: string,
): string {
  const hasMarker = (dir: string): boolean => {
    if (kind === "skill") {
      return fs.existsSync(path.join(dir, "SKILL.md"));
    }
    return PLUGIN_MANIFEST_CANDIDATES.some((rel) =>
      fs.existsSync(path.join(dir, rel)),
    );
  };

  if (hasMarker(extractDir)) {
    return extractDir;
  }
  const topEntries = fs
    .readdirSync(extractDir, { withFileTypes: true })
    .filter((entry) => entry.name !== "__MACOSX" && !entry.name.startsWith("."));
  if (topEntries.length === 1 && topEntries[0].isDirectory()) {
    const nested = path.join(extractDir, topEntries[0].name);
    if (isPathWithin(extractDir, nested) && hasMarker(nested)) {
      return nested;
    }
  }
  throw new Error(
    kind === "skill"
      ? "Extracted community skill archive is missing SKILL.md"
      : "Extracted community plugin archive is missing a valid plugin manifest",
  );
}

/**
 * 为新安装的社区 Skill 分配不与现有手动 Skill 冲突的本地名称。
 *
 * @param skillDB - Skill 数据库
 * @param baseName - 期望名称
 * @returns 未被占用的 Skill 名称
 * @throws {Error} 本函数不主动抛出异常
 */
function allocateDistinctSkillName(skillDB: SkillDB, baseName: string): string {
  const normalized = baseName.trim() || "community-skill";
  if (skillDB.getByName(normalized) === null) {
    return normalized;
  }
  const firstCandidate = `${normalized}-community`;
  if (skillDB.getByName(firstCandidate) === null) {
    return firstCandidate;
  }
  let suffix = 2;
  while (skillDB.getByName(`${firstCandidate}-${suffix}`) !== null) {
    suffix += 1;
  }
  return `${firstCandidate}-${suffix}`;
}

/**
 * 为新建或另存的社区 Skill 分配唯一 `source_id`。
 *
 * @param skillDB - Skill 数据库
 * @param baseSourceId - 基础社区来源 ID
 * @param mode - 安装模式
 * @returns 唯一 `source_id`
 * @throws {Error} 本函数不主动抛出异常
 */
function allocateCommunitySkillSourceId(
  skillDB: SkillDB,
  baseSourceId: string,
  mode: "create" | "save-as-new",
): string {
  if (mode === "create" && skillDB.getBySourceId(baseSourceId) === null) {
    return baseSourceId;
  }
  let suffix = 2;
  while (skillDB.getBySourceId(`${baseSourceId}-${suffix}`) !== null) {
    suffix += 1;
  }
  return `${baseSourceId}-${suffix}`;
}

/**
 * 执行社区商店 Skill / Plugin 一键安装完整安全闭环：
 * 1. 要求用户显式确认风险（`confirmedRisk === true`）；
 * 2. 更新模式严格双校验目标 ID 与社区来源，严禁覆盖同名手动配置；
 * 3. GitHub 模式走受控源码物化，R2 ZIP 模式走同源有界下载 + 强制 SHA-256 + 防 Zip-Slip 安全解压；
 * 4. 强制执行本地静态安全扫描，阻断高危包；
 * 5. 落盘至托管库并登记社区导入记录。
 *
 * @param deps - 主进程存储、安全扫描与网络依赖
 * @param request - 安装请求参数
 * @returns 安装结果摘要
 * @throws {Error} 当未确认风险、来源不匹配、SHA-256 校验失败或安全扫描阻断时抛出异常
 */
export async function executeInstallCommunityPackage(
  deps: CommunitySharePackageInstallDeps,
  request: InstallCommunityPackageRequest,
): Promise<InstallCommunityPackageResult> {
  if (request.confirmedRisk !== true) {
    throw new Error(
      "Explicit risk confirmation is required before installing a community package",
    );
  }

  const mode = request.mode ?? "create";
  const expectedSourceId = buildCommunityPackageSourceId(
    request.kind,
    request.shareId,
  );
  const rawDetail = await deps.client.fetchPackageShareDetail(
    request.kind,
    request.shareId,
  );
  const detail = reconcilePackageDetailExistingImport(rawDetail, deps);

  // 安装前先执行来源与重复性护栏检查（避免无谓下载）
  let existingSkillForUpdate: Skill | null = null;
  if (mode === "update") {
    if (request.kind === "skill") {
      const targetId = request.targetAssetId ?? detail.existingImport?.assetId;
      const target = targetId
        ? deps.skillDB.getById(targetId)
        : deps.skillDB.getBySourceId(expectedSourceId);
      if (target === null || target.source_id !== expectedSourceId) {
        throw new Error(
          "Target skill is not linked to this community share; refusing to overwrite local skill",
        );
      }
      existingSkillForUpdate = target;
    } else {
      const library = deps.pluginService.read();
      const targetId = request.targetAssetId ?? detail.existingImport?.assetId;
      const target = targetId
        ? library.plugins.find((entry) => entry.id === targetId)
        : library.plugins.find(
            (entry) =>
              entry.source.kind === "market" &&
              entry.source.sourceId === expectedSourceId,
          );
      if (
        !target ||
        target.source.kind !== "market" ||
        target.source.sourceId !== expectedSourceId
      ) {
        throw new Error(
          "Target plugin is not linked to this community share; refusing to overwrite local plugin",
        );
      }
    }
  } else if (mode === "create" && detail.existingImport !== undefined) {
    throw new Error(
      `Community ${request.kind} ${request.shareId} is already installed locally; specify update or save-as-new`,
    );
  }

  const stagingRoot = await fsp.mkdtemp(
    path.join(os.tmpdir(), `prompthub-community-${request.kind}-`),
  );
  let pluginGitCleanupPath: string | undefined;

  try {
    let stagedPackageDir: string;
    let resolvedGithubRepoUrl: string | undefined;
    let resolvedGithubBranch: string | undefined;
    let resolvedGithubPath: string | undefined;

    if (detail.payload.sourceMode === "zip") {
      const downloadUrl = detail.downloadUrl;
      const expectedSha256 =
        detail.packageSha256 ?? detail.payload.packageArchive?.sha256 ?? "";
      if (!downloadUrl) {
        throw new Error("Community package is missing downloadUrl");
      }
      const zipBytes = await downloadVerifiedCommunityZip(
        downloadUrl,
        expectedSha256,
        deps.resolveEdgeBaseUrl(),
        deps.fetchFn,
      );

      const extractDir = path.join(stagingRoot, "extracted");
      await fsp.mkdir(extractDir, { recursive: true });
      await extractSkillZipArchive(zipBytes, extractDir);
      assertNoSymlinksInDirectory(extractDir);
      stagedPackageDir = resolveExtractedPackageRoot(request.kind, extractDir);
    } else {
      const repoUrl = detail.payload.github?.repoUrl ?? "";
      const parsedGitHub = parseGitHubRepoForShare(
        repoUrl,
        detail.payload.github?.ref,
        detail.payload.github?.packagePath,
      );
      if (parsedGitHub === undefined) {
        throw new Error("Community package GitHub repository URL is invalid");
      }
      resolvedGithubRepoUrl = parsedGitHub.repoUrl;
      resolvedGithubBranch = detail.payload.github?.ref ?? parsedGitHub.branch;
      resolvedGithubPath =
        detail.payload.github?.packagePath ?? parsedGitHub.subpath;

      if (request.kind === "skill") {
        const materializeSkill =
          deps.materializeGitSkill ??
          (async (input: {
            repoUrl: string;
            branch?: string;
            directory?: string;
            skillName?: string;
            stagingRoot: string;
          }) =>
            materializeRemoteGitSkillPackage(
              {
                id: `community-staging-${request.shareId}`,
                name: input.skillName ?? detail.title,
                source_id: expectedSourceId,
                source_url: input.repoUrl,
                source_directory: input.directory,
              },
              {
                repoUrl: input.repoUrl,
                branch: input.branch,
                directory: input.directory,
                skillName: input.skillName,
              },
              input.stagingRoot,
            ));

        const materialized = await materializeSkill({
          repoUrl: resolvedGithubRepoUrl,
          branch: resolvedGithubBranch,
          directory: resolvedGithubPath,
          skillName: detail.payload.name ?? detail.title,
          stagingRoot,
        });
        stagedPackageDir = materialized.repoPath;
      } else {
        const materialized =
          await deps.pluginService.materializeCommunityGitSource({
            url: resolvedGithubRepoUrl,
            branch: resolvedGithubBranch,
            packagePath: resolvedGithubPath,
          });
        pluginGitCleanupPath = materialized.cleanupPath;
        stagedPackageDir = materialized.sourcePath;
      }
    }

    let skillMdContent: string | undefined;
    if (request.kind === "skill") {
      await validateMaterializedSkillPackage(stagedPackageDir);
      skillMdContent = await fsp.readFile(
        path.join(stagedPackageDir, "SKILL.md"),
        "utf8",
      );
    }

    const runScan =
      deps.runSafetyScan ??
      ((packageDir: string, content?: string) =>
        scanSkillSafetyPreflight({
          enabled: true,
          method: "static",
          localRepoPath: packageDir,
          content,
        }));
    const safetyReport = await runScan(stagedPackageDir, skillMdContent);
    if (safetyReport.level === "blocked") {
      throw new Error(
        `Community ${request.kind} blocked by local safety scan: ${safetyReport.summary}`,
      );
    }

    const nowIso = new Date().toISOString();

    if (request.kind === "skill") {
      const files = await readLocalRepoFileBuffersByPath(stagedPackageDir);
      const fingerprint = computeSkillPackageFingerprintV1Sync(files).fingerprint;
      const saveFiles =
        deps.saveSkillPackageFiles ??
        ((skill: Skill, sourceDir: string) =>
          saveToLocalRepoBySkillId(skill, sourceDir, "copy"));
      const nowMs = Date.now();

      if (mode === "update" && existingSkillForUpdate !== null) {
        const savedRepoPath = await saveFiles(
          existingSkillForUpdate,
          stagedPackageDir,
        );
        const updated = deps.skillDB.update(existingSkillForUpdate.id, {
          description: detail.description || existingSkillForUpdate.description,
          content: skillMdContent,
          author: detail.author || existingSkillForUpdate.author,
          tags: detail.tags,
          source_url: resolvedGithubRepoUrl ?? detail.shareUrl,
          source_id: expectedSourceId,
          source_label: "PromptHub Community",
          source_branch: resolvedGithubBranch,
          source_directory: resolvedGithubPath,
          local_repo_path: savedRepoPath,
          directory_fingerprint: fingerprint,
          installed_directory_fingerprint: fingerprint,
          installed_version: `v${detail.version}`,
          updated_from_store_at: nowMs,
          safetyReport,
        });
        if (updated === null) {
          throw new Error(
            `Failed to update community skill: ${existingSkillForUpdate.id}`,
          );
        }
        deps.localStore.upsertImportedSource({
          kind: "skill",
          shareId: detail.shareId,
          assetId: updated.id,
          importedVersion: detail.version,
          importedAt: nowIso,
        });
        return {
          kind: "skill",
          shareId: detail.shareId,
          assetId: updated.id,
          name: updated.name,
          version: detail.version,
          sourceMode: detail.payload.sourceMode,
          mode: "update",
          safetyReport,
        };
      }

      const distinctName = allocateDistinctSkillName(
        deps.skillDB,
        detail.payload.name || detail.title,
      );
      const assignedSourceId = allocateCommunitySkillSourceId(
        deps.skillDB,
        expectedSourceId,
        "create",
      );
      const created = deps.skillDB.create({
        name: distinctName,
        description: detail.description,
        content: skillMdContent ?? "",
        protocol_type: "skill",
        is_favorite: false,
        author: detail.author || "Community",
        tags: detail.tags,
        source_url: resolvedGithubRepoUrl ?? detail.shareUrl,
        source_id: assignedSourceId,
        source_label: "PromptHub Community",
        source_branch: resolvedGithubBranch,
        source_directory: resolvedGithubPath,
        installed_version: `v${detail.version}`,
        installed_at: nowMs,
        safetyReport,
      });
      try {
        const savedRepoPath = await saveFiles(created, stagedPackageDir);
        deps.skillDB.update(created.id, {
          local_repo_path: savedRepoPath,
          directory_fingerprint: fingerprint,
          installed_directory_fingerprint: fingerprint,
        });
      } catch (error) {
        deps.skillDB.delete(created.id);
        throw error;
      }

      deps.localStore.upsertImportedSource({
        kind: "skill",
        shareId: detail.shareId,
        assetId: created.id,
        importedVersion: detail.version,
        importedAt: nowIso,
      });
      return {
        kind: "skill",
        shareId: detail.shareId,
        assetId: created.id,
        name: created.name,
        version: detail.version,
        sourceMode: detail.payload.sourceMode,
        mode: "create",
        safetyReport,
      };
    }

    const pluginResult = deps.pluginService.installCommunityPluginFromDirectory({
      shareId: detail.shareId,
      sourcePath: stagedPackageDir,
      mode,
      targetPluginId:
        mode === "update"
          ? (request.targetAssetId ?? detail.existingImport?.assetId)
          : undefined,
      displayName: detail.title,
      description: detail.description,
      author: detail.author,
      tags: detail.tags,
      repository: resolvedGithubRepoUrl,
      branch: resolvedGithubBranch,
      packagePath: resolvedGithubPath,
    });
    deps.localStore.upsertImportedSource({
      kind: "plugin",
      shareId: detail.shareId,
      assetId: pluginResult.plugin.id,
      importedVersion: detail.version,
      importedAt: nowIso,
    });
    return {
      kind: "plugin",
      shareId: detail.shareId,
      assetId: pluginResult.plugin.id,
      name: pluginResult.plugin.displayName || pluginResult.plugin.name,
      version: detail.version,
      sourceMode: detail.payload.sourceMode,
      mode,
      safetyReport,
    };
  } finally {
    await fsp.rm(stagingRoot, { recursive: true, force: true }).catch(() => {});
    if (pluginGitCleanupPath) {
      await fsp
        .rm(pluginGitCleanupPath, { recursive: true, force: true })
        .catch(() => {});
    }
  }
}
