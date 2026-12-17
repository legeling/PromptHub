import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { zipSync } from "fflate";

import {
  COMMUNITY_MARKET_REPOSITORY,
  COMMUNITY_SHARE_GITHUB_TOPICS,
  COMMUNITY_SHARE_LIMITS,
  type CommunityPackageShareKind,
  type ExportSubmissionBundleResult,
  type PackageShareCheckItem,
  type PackageShareGitHubInfo,
  type PackageShareInspectionResult,
} from "@prompthub/shared/types";
import {
  containsLocalAbsolutePath,
  scanTextForShareSecurityIssues,
} from "@prompthub/shared/utils/community-share-sanitizer";
import {
  checkPackageManifest,
  isTextBufferForSecurityScan,
  parseGitHubRepoForShare,
  scanPackageDirectoryFiles,
  type CollectedPackageFile,
} from "./package-share-scanner";

export { parseGitHubRepoForShare };

const MAX_PACKAGE_WARN_BYTES = 10 * 1024 * 1024;
const MAX_PACKAGE_ERROR_BYTES = 50 * 1024 * 1024;

/** 轨道 A 包级预检输入参数。 */
export interface InspectPackageForShareInput {
  kind: CommunityPackageShareKind;
  assetId: string;
  name: string;
  description?: string;
  packageDir: string;
  sourceUrl?: string;
  branch?: string;
  subpath?: string;
}

/** 轨道 A 标准投稿包导出输入参数。 */
export interface ExportSubmissionBundleInput extends InspectPackageForShareInput {
  outputPath: string;
}

/** 轨道 A 直传社区商店 ZIP 打包结果。 */
export interface BuiltVerifiedPackageZipResult {
  inspection: PackageShareInspectionResult;
  zipBytes: Uint8Array;
  zipSha256: string;
  contentDigest: string;
  readmeExcerpt?: string;
}

/**
 * 构造社区精选投稿条目 JSON 与预填 Issue URL。
 *
 * @param input - 预检输入
 * @param sha256 - 规范化文件清单整体 SHA-256
 * @param fileCount - 文件数
 * @param github - 可选 GitHub 仓库信息
 * @returns JSON 预览、预填投稿链接与投稿指南链接
 * @throws {Error} 本函数不主动抛出异常
 */
function buildSubmissionTemplates(
  input: InspectPackageForShareInput,
  sha256: string,
  fileCount: number,
  github: PackageShareGitHubInfo | undefined,
): {
  submissionJsonPreview: string;
  prefilledSubmissionUrl: string;
  submissionGuideUrl: string;
} {
  const entry: Record<string, unknown> = {
    schemaVersion: 1,
    kind: input.kind,
    name: input.name,
    description: input.description ?? "",
    fileCount,
    packageSha256: sha256,
  };
  if (github !== undefined) {
    entry.repository = github.repoUrl;
    if (github.branch !== undefined) {
      entry.branch = github.branch;
    }
    if (github.subpath !== undefined) {
      entry.subpath = github.subpath;
    }
  }
  const submissionJsonPreview = JSON.stringify(entry, null, 2);

  const issueTitle = `[Community ${input.kind.toUpperCase()}] ${input.name}`;
  const issueBody = [
    `### Package Type: ${input.kind}`,
    `### Name: ${input.name}`,
    "### Submission Entry JSON",
    "```json",
    submissionJsonPreview,
    "```",
  ].join("\n\n");
  const params = new URLSearchParams({
    title: issueTitle,
    body: issueBody,
  });

  return {
    submissionJsonPreview,
    prefilledSubmissionUrl: `https://github.com/${COMMUNITY_MARKET_REPOSITORY}/issues/new?${params.toString()}`,
    submissionGuideUrl: `https://github.com/${COMMUNITY_MARKET_REPOSITORY}#contributing`,
  };
}

/**
 * 内部单次读取核验函数：返回预检结果与已核验的内存文件字节集，供导出流程直接打包杜绝 TOCTOU。
 *
 * @param input - 本地 Skill 或 Plugin 目录及来源元信息
 * @returns 预检结果与同批内存文件字节集
 * @throws {Error} 当包目录不存在或为非法符号链接时抛出异常
 */
function inspectPackageWithVerifiedBytes(
  input: InspectPackageForShareInput,
): {
  inspection: PackageShareInspectionResult;
  verifiedFiles: CollectedPackageFile[];
} {
  const root = path.resolve(input.packageDir);
  const {
    files,
    symlinkPaths,
    hardlinkPaths,
    forbiddenSecretFiles,
    totalBytes,
    sizeLimitExceeded,
  } = scanPackageDirectoryFiles(root, MAX_PACKAGE_ERROR_BYTES);
  const checks: PackageShareCheckItem[] = [];

  checks.push(checkPackageManifest(input.kind, root, files));

  const securityFindings: string[] = [];
  if (symlinkPaths.length > 0) {
    securityFindings.push(`检测到非法符号链接或越界路径：${symlinkPaths.join(", ")}`);
  }
  if (hardlinkPaths.length > 0) {
    securityFindings.push(
      `检测到外部硬链接文件（nlink > 1），拒绝打包：${hardlinkPaths.join(", ")}`,
    );
  }
  for (const secretFile of forbiddenSecretFiles) {
    securityFindings.push(`禁止包含疑似密钥/凭据文件：${secretFile}`);
  }

  const hash = crypto.createHash("sha256");
  for (const file of files) {
    hash.update(`${file.relativePath}\0`);
    hash.update(file.bytes);

    if (isTextBufferForSecurityScan(file.bytes)) {
      const text = Buffer.from(file.bytes).toString("utf8");
      const textIssues = scanTextForShareSecurityIssues(text, file.relativePath);
      for (const issue of textIssues) {
        securityFindings.push(`${file.relativePath}: ${issue.message}`);
      }
      if (containsLocalAbsolutePath(text)) {
        securityFindings.push(`${file.relativePath}: 检测到本机绝对路径泄露`);
      }
    }
  }

  if (securityFindings.length > 0) {
    checks.push({
      id: "security",
      title: "隐私与安全扫描",
      status: "error",
      message: securityFindings.slice(0, 5).join("；"),
      suggestion: "请移除密钥文件、硬编码凭据、本机绝对路径、硬链接与符号链接后重新检查",
    });
  } else {
    checks.push({
      id: "security",
      title: "隐私与安全扫描",
      status: "pass",
      message: "未发现明文密钥、本机路径泄露或非法链接",
    });
  }

  if (sizeLimitExceeded || totalBytes > MAX_PACKAGE_ERROR_BYTES) {
    checks.push({
      id: "size",
      title: "体积与文件清单校验",
      status: "error",
      message: `包总大小超过 50MB 上限（已累计 ${totalBytes} 字节，已提前阻断读取）`,
      suggestion: "请使用 .prompthubignore 排除大体积构建产物或媒体素材",
    });
  } else if (files.length === 0) {
    checks.push({
      id: "size",
      title: "体积与文件清单校验",
      status: "error",
      message: "包目录中未发现可打包的有效文件",
    });
  } else if (totalBytes > MAX_PACKAGE_WARN_BYTES) {
    checks.push({
      id: "size",
      title: "体积与文件清单校验",
      status: "warning",
      message: `包体积较大（共 ${files.length} 个文件，${totalBytes} 字节），建议精简后投稿`,
    });
  } else {
    checks.push({
      id: "size",
      title: "体积与文件清单校验",
      status: "pass",
      message: `共 ${files.length} 个文件，总计 ${totalBytes} 字节`,
    });
  }

  const blockingReasons = checks
    .filter((item) => item.status === "error")
    .map((item) => item.message);
  const github = parseGitHubRepoForShare(
    input.sourceUrl,
    input.branch,
    input.subpath,
  );
  const templates = buildSubmissionTemplates(
    input,
    hash.digest("hex"),
    files.length,
    github,
  );

  return {
    inspection: {
      kind: input.kind,
      assetId: input.assetId,
      name: input.name,
      description: input.description ?? "",
      fileCount: files.length,
      totalBytes,
      checks,
      blocked: blockingReasons.length > 0,
      blockingReasons,
      topicTag: COMMUNITY_SHARE_GITHUB_TOPICS[input.kind],
      github,
      submissionJsonPreview: templates.submissionJsonPreview,
      prefilledSubmissionUrl: templates.prefilledSubmissionUrl,
      submissionGuideUrl: templates.submissionGuideUrl,
    },
    verifiedFiles: files,
  };
}

/**
 * 计算本地 Skill / Plugin 目录的确定性内容 SHA-256 摘要（与 `buildVerifiedPackageZipBuffer` 逐字节同源），
 * 供桌面端与 CLI 精准检测包内容自上次发布/更新后是否发生修改漂移。
 *
 * @param packageDir - 包根目录绝对路径
 * @returns 64 位小写十六进制 SHA-256 摘要
 * @throws {Error} 当目录不存在、为符号链接、体积超限或读取失败时抛出异常
 */
export function computePackageDirectoryContentDigest(packageDir: string): string {
  const root = path.resolve(packageDir);
  const stat = fs.lstatSync(root);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`Unsafe package directory: ${packageDir}`);
  }
  const { files, sizeLimitExceeded } = scanPackageDirectoryFiles(
    root,
    MAX_PACKAGE_ERROR_BYTES,
  );
  if (sizeLimitExceeded) {
    throw new Error(`Package directory exceeds size limit: ${packageDir}`);
  }
  const contentHash = crypto.createHash("sha256");
  for (const file of files) {
    contentHash.update(`${file.relativePath}\0`);
    contentHash.update(file.bytes);
  }
  return contentHash.digest("hex");
}

/**
 * 执行轨道 A（Skill / Plugin）静态规范与安全预检，并生成 GitHub Topic/PR 投稿元数据。
 *
 * @param input - 本地 Skill 或 Plugin 目录及来源元信息
 * @returns 完整预检结果（含阻断项、文件统计、GitHub 识别结果与投稿 JSON 预览）
 * @throws {Error} 当目标包目录不存在或为非法符号链接时抛出异常
 */
export function inspectPackageDirectoryForShare(
  input: InspectPackageForShareInput,
): PackageShareInspectionResult {
  return inspectPackageWithVerifiedBytes(input).inspection;
}

/**
 * 单次读取并安全校验 Skill/Plugin 包目录后，将其纯净内容打包为社区商店直传 ZIP（消除 TOCTOU）。
 *
 * @param input - 本地 Skill 或 Plugin 目录及来源元信息
 * @returns 预检结果、压缩包字节、SHA-256、内容摘要与可选 README 摘录
 * @throws {Error} 当包安全预检未通过或 ZIP 超过 10 MiB 上限时抛出异常
 */
export function buildVerifiedPackageZipBuffer(
  input: InspectPackageForShareInput,
): BuiltVerifiedPackageZipResult {
  const { inspection, verifiedFiles } = inspectPackageWithVerifiedBytes(input);
  if (inspection.blocked) {
    throw new Error(
      `Community package publish blocked: ${inspection.blockingReasons.join("; ")}`,
    );
  }

  const archiveEntries: Record<string, Uint8Array> = {};
  const contentHash = crypto.createHash("sha256");
  let readmeExcerpt: string | undefined;

  for (const file of verifiedFiles) {
    archiveEntries[file.relativePath] = file.bytes;
    contentHash.update(`${file.relativePath}\0`);
    contentHash.update(file.bytes);

    if (
      readmeExcerpt === undefined &&
      (file.relativePath === "SKILL.md" ||
        file.relativePath.toLowerCase() === "readme.md") &&
      isTextBufferForSecurityScan(file.bytes)
    ) {
      const text = Buffer.from(file.bytes).toString("utf8").trim();
      if (text.length > 0) {
        readmeExcerpt = text.slice(0, 4000);
      }
    }
  }

  const zipBytes = zipSync(archiveEntries, { level: 6 });
  if (zipBytes.byteLength > COMMUNITY_SHARE_LIMITS.MAX_PACKAGE_ZIP_BYTES) {
    throw new Error(
      `Compressed package archive exceeds ${COMMUNITY_SHARE_LIMITS.MAX_PACKAGE_ZIP_BYTES} bytes (actual: ${zipBytes.byteLength})`,
    );
  }
  const zipSha256 = crypto.createHash("sha256").update(zipBytes).digest("hex");

  return {
    inspection,
    zipBytes,
    zipSha256,
    contentDigest: contentHash.digest("hex"),
    readmeExcerpt,
  };
}

/**
 * 导出轨道 A 标准化投稿压缩包（`.zip`），预检与打包共享同一次内存读取的已核验字节集，彻底消除 TOCTOU 竞争。
 *
 * @param input - 包信息与输出 `.zip` 目标路径
 * @returns 最终压缩包绝对路径与打包文件数
 * @throws {Error} 当包安全预检未通过或写入磁盘失败时抛出异常
 */
export function exportPackageSubmissionBundle(
  input: ExportSubmissionBundleInput,
): ExportSubmissionBundleResult {
  const { inspection, verifiedFiles } = inspectPackageWithVerifiedBytes(input);
  if (inspection.blocked) {
    throw new Error(
      `Submission bundle export blocked: ${inspection.blockingReasons.join("; ")}`,
    );
  }

  const archiveEntries: Record<string, Uint8Array> = {};
  for (const file of verifiedFiles) {
    archiveEntries[file.relativePath] = file.bytes;
  }

  archiveEntries["submission-meta.json"] = new Uint8Array(
    Buffer.from(`${inspection.submissionJsonPreview}\n`, "utf8"),
  );

  const readmeLines = [
    `# PromptHub Community ${input.kind.toUpperCase()} Submission`,
    "",
    `- Name: ${input.name}`,
    `- Recommended GitHub Topic: \`${inspection.topicTag}\``,
    `- Community Registry: https://github.com/${COMMUNITY_MARKET_REPOSITORY}`,
    "",
    "## How to Submit",
    "1. Push these files to a public GitHub repository and add the Topic above for automatic community discovery; or",
    `2. Open a submission PR/Issue at ${inspection.submissionGuideUrl} with \`submission-meta.json\`.`,
    "",
  ];
  archiveEntries["SUBMISSION-README.md"] = new Uint8Array(
    Buffer.from(readmeLines.join("\n"), "utf8"),
  );

  const zipBytes = zipSync(archiveEntries, { level: 6 });
  const outputPath = path.resolve(input.outputPath);
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  const tempPath = `${outputPath}.tmp-${crypto.randomUUID()}`;
  try {
    fs.writeFileSync(tempPath, zipBytes);
    fs.renameSync(tempPath, outputPath);
  } catch (error) {
    if (fs.existsSync(tempPath)) {
      fs.rmSync(tempPath, { force: true });
    }
    throw error;
  }

  return {
    zipPath: outputPath,
    fileCount: Object.keys(archiveEntries).length,
  };
}
