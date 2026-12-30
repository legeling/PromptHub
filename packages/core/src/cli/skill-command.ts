import { handleSkillExport } from "./skill-export";
import {
  handleSkillExportNpx,
  handleSkillImportNpx,
} from "./skill-npx-command";
import { SkillDB } from "../database";
import type { Skill, SkillSafetyReport } from "@prompthub/shared/types";
import {
  CliError,
  EXIT_CODES,
  type CliContext,
  type CliDatabaseHooks,
} from "./types";
import { SKILL_HELP } from "./help";
import type { CliSkillService } from "./skill";
import { normalizeSkillRepoRelativePath } from "./skill/paths";
import { emitSuccess } from "./io";
import {
  skillOutputPayload,
  summarizeSkill,
  summarizeSkillVersion,
} from "./skill-output";
import {
  ensureNoUnknownOptions,
  parseCsv,
  parsePositiveNumberOption,
  readTextOption,
  requirePositional,
  takeFlag,
  takeOption,
} from "./args";
import {
  resolveProjectInstallSkill,
  resolveSkillIdentifier,
  skillPlatformRows,
  skillTableRows,
  skillVersionTableRows,
} from "./select";

/**
 * 表格不能直接渲染对象数组，在显示时展开提示并保持 JSON 结构不变。
 * @throws {Error} 命令行输出失败时向调用方传播。
 */
function emitSafetyReport(context: CliContext, report: SkillSafetyReport): void {
  if (context.output !== "table") {
    emitSuccess(context, report);
    return;
  }

  emitSuccess(context, {
    ...report,
    findings: report.findings.map((item) =>
      [item.filePath, item.title, item.detail, item.evidence]
        .filter(Boolean)
        .join(" — "),
    ),
  });
}

export async function uninstallSkillFromPlatforms(
  skillService: CliSkillService,
  skillName: string,
) {
  const platforms = skillService.getSupportedPlatforms();
  const settled = await Promise.allSettled(
    platforms.map((platform) =>
      skillService.uninstallSkillMd(skillName, platform.id),
    ),
  );

  return settled.map((result, index) => ({
    platform: platforms[index].id,
    status: result.status,
    ...(result.status === "rejected"
      ? {
          reason:
            result.reason instanceof Error
              ? result.reason.message
              : String(result.reason),
        }
      : {}),
  }));
}

export async function handleSkillDelete(
  skillDb: SkillDB,
  skill: Skill,
  args: string[],
  context: CliContext,
): Promise<void> {
  const keepPlatformInstalls = takeFlag(args, "--keep-platform-installs");
  const purgeManagedRepo = takeFlag(args, "--purge-managed-repo");
  ensureNoUnknownOptions(args);

  const uninstallResults = keepPlatformInstalls
    ? []
    : await uninstallSkillFromPlatforms(context.skills, skill.name);

  const purgedManagedRepo = Boolean(
    purgeManagedRepo &&
    skill.local_repo_path &&
    (await context.skills.isManagedRepoPath(skill.local_repo_path)),
  );

  if (!skillDb.delete(skill.id)) {
    throw new CliError(
      "NOT_FOUND",
      `Skill 不存在: ${skill.id}`,
      EXIT_CODES.NOT_FOUND,
    );
  }

  emitSuccess(context, {
    deleted: true,
    id: skill.id,
    name: skill.name,
    platformInstallsKept: keepPlatformInstalls,
    managedRepoPurged: purgedManagedRepo,
    uninstallResults,
  });
}

export async function handleSkillCommand(
  args: string[],
  context: CliContext,
  databaseHooks: CliDatabaseHooks,
): Promise<number | void> {
  if (args.length === 0 || takeFlag(args, "--help") || takeFlag(args, "-h")) {
    context.io.stdout(SKILL_HELP);
    return;
  }

  const requestedAction = requirePositional(args, 0, "skill 子命令");
  const action =
    requestedAction === "import"
      ? "install"
      : requestedAction === "distribute"
        ? "install-md"
        : requestedAction === "undistribute"
          ? "uninstall-md"
          : requestedAction;
  const db = databaseHooks.initDatabase();
  const skillDb = new SkillDB(db);

  if (action === "list") {
    const skills = skillDb.getAll();
    emitSuccess(
      context,
      context.detail === "full"
        ? skills
        : skills.map((skill) => summarizeSkill(skill)),
      await skillTableRows(context.skills, skills),
    );
    return;
  }

  if (action === "get") {
    const identifier = requirePositional(args, 1, "skill id 或 name");
    const { skill } = resolveSkillIdentifier(skillDb, identifier);
    emitSuccess(context, await skillOutputPayload(context, skillDb, skill));
    return;
  }

  if (action === "install") {
    const source = requirePositional(args, 1, "skill source");
    const installArgs = args.slice(2);
    const name = takeOption(installArgs, "--name");
    const branch = takeOption(installArgs, "--branch");
    const directory = takeOption(installArgs, "--directory");
    ensureNoUnknownOptions(installArgs);
    const skillId = await context.skills.installFromSource(source, skillDb, {
      name,
      branch,
      directory,
    });
    emitSuccess(
      context,
      await skillOutputPayload(context, skillDb, skillDb.getById(skillId)),
    );
    return;
  }

  if (action === "project-install" || action === "install-project") {
    const installArgs = args.slice(1);
    const identifier =
      installArgs[0] && !installArgs[0].startsWith("-")
        ? installArgs.shift()
        : undefined;
    const projectRoot = takeOption(installArgs, "--project");
    const targetRootDir = takeOption(installArgs, "--target");
    const mode = takeOption(installArgs, "--mode") ?? "copy";
    const force = takeFlag(installArgs, "--force");
    ensureNoUnknownOptions(installArgs);

    if (mode !== "copy" && mode !== "symlink") {
      throw new CliError(
        "USAGE_ERROR",
        "skill project-install 的 --mode 必须是 copy 或 symlink",
        EXIT_CODES.USAGE,
      );
    }

    const skill = await resolveProjectInstallSkill(
      context,
      skillDb,
      identifier,
    );
    const result = await context.skills.installSkillToProject(
      skillDb,
      skill.id,
      {
        projectRoot: projectRoot?.trim() || undefined,
        targetRootDir: targetRootDir?.trim() || undefined,
        mode,
        ifExists: force ? "overwrite" : "skip",
      },
    );
    emitSuccess(context, {
      ...result,
      forced: force,
    });
    return;
  }

  if (action === "versions") {
    const identifier = requirePositional(args, 1, "skill id 或 name");
    ensureNoUnknownOptions(args.slice(2));
    const { skill } = resolveSkillIdentifier(skillDb, identifier);
    const versions = skillDb.getVersions(skill.id);
    emitSuccess(
      context,
      context.detail === "full"
        ? versions
        : versions.map((version) =>
            summarizeSkillVersion(version, skill.directory_fingerprint),
          ),
      skillVersionTableRows(versions),
    );
    return;
  }

  if (action === "create-version") {
    const identifier = requirePositional(args, 1, "skill id 或 name");
    const versionArgs = args.slice(2);
    const note = takeOption(versionArgs, "--note");
    ensureNoUnknownOptions(versionArgs);
    const { skill } = resolveSkillIdentifier(skillDb, identifier);
    const version = await context.skills.createVersion(skillDb, skill.id, note);
    emitSuccess(
      context,
      context.detail === "full"
        ? version
        : summarizeSkillVersion(version, skill.directory_fingerprint),
    );
    return;
  }

  if (action === "rollback") {
    const identifier = requirePositional(args, 1, "skill id 或 name");
    const rollbackArgs = args.slice(2);
    const version = parsePositiveNumberOption(
      takeOption(rollbackArgs, "--version"),
      "--version",
    );
    ensureNoUnknownOptions(rollbackArgs);
    if (version === undefined) {
      throw new CliError(
        "USAGE_ERROR",
        "skill rollback 需要有效的 --version",
        EXIT_CODES.USAGE,
      );
    }
    const { skill } = resolveSkillIdentifier(skillDb, identifier);
    const updated = await context.skills.rollbackVersion(
      skillDb,
      skill.id,
      version,
    );
    if (!updated) {
      throw new CliError(
        "NOT_FOUND",
        `Skill 版本不存在: ${identifier}@v${version}`,
        EXIT_CODES.NOT_FOUND,
      );
    }
    emitSuccess(context, await skillOutputPayload(context, skillDb, updated));
    return;
  }

  if (action === "delete-version") {
    const identifier = requirePositional(args, 1, "skill id 或 name");
    const versionId = requirePositional(args, 2, "version id");
    ensureNoUnknownOptions(args.slice(3));
    const { skill } = resolveSkillIdentifier(skillDb, identifier);
    const deleted = await context.skills.deleteVersion(
      skillDb,
      skill.id,
      versionId,
    );
    if (!deleted) {
      throw new CliError(
        "NOT_FOUND",
        `Skill 版本不存在: ${identifier}@${versionId}`,
        EXIT_CODES.NOT_FOUND,
      );
    }
    emitSuccess(context, { deleted: true, skillId: skill.id, versionId });
    return;
  }

  if (action === "export") {
    await handleSkillExport(args, skillDb, context);
    return;
  }

  if (action === "update-source") {
    const identifier = requirePositional(args, 1, "Skill ID or name");
    const options = args.slice(2);
    const force = takeFlag(options, "--force");
    ensureNoUnknownOptions(options);
    const { skill } = resolveSkillIdentifier(skillDb, identifier);
    const updated = await context.skills.updateFromSource(skillDb, skill.id, {
      force,
    });
    emitSuccess(context, await skillOutputPayload(context, skillDb, updated));
    return;
  }

  if (action === "platforms") {
    ensureNoUnknownOptions(args.slice(1));
    const platforms = context.skills.getSupportedPlatforms();
    const detected = await context.skills.detectInstalledPlatforms();
    emitSuccess(
      context,
      platforms.map((platform) => ({
        id: platform.id,
        name: platform.name,
        installed: detected.includes(platform.id),
      })),
      skillPlatformRows(platforms, detected),
    );
    return;
  }

  if (action === "platform-status") {
    const identifier = requirePositional(args, 1, "skill id 或 name");
    const statusArgs = args.slice(2);
    const details = takeFlag(statusArgs, "--details");
    ensureNoUnknownOptions(statusArgs);
    const { skill } = resolveSkillIdentifier(skillDb, identifier);
    emitSuccess(
      context,
      details
        ? await context.skills.getSkillMdInstallStatusDetails(
            skill.name,
            skill.id,
          )
        : await context.skills.getSkillMdInstallStatus(skill.name, skill.id),
    );
    return;
  }

  if (action === "install-md" || action === "redistribute") {
    const identifier = requirePositional(args, 1, "skill id 或 name");
    const installArgs = args.slice(2);
    const platformId = takeOption(installArgs, "--platform");
    const mode = takeOption(installArgs, "--mode") ?? "copy";
    if (mode !== "copy" && mode !== "symlink")
      throw new CliError(
        "USAGE_ERROR",
        "--mode must be copy or symlink",
        EXIT_CODES.USAGE,
      );
    ensureNoUnknownOptions(installArgs);
    if (!platformId?.trim()) {
      throw new CliError(
        "USAGE_ERROR",
        "skill install-md 需要 --platform",
        EXIT_CODES.USAGE,
      );
    }
    const { skill } = resolveSkillIdentifier(skillDb, identifier);
    if (action === "redistribute") {
      const status = await context.skills.getSkillMdInstallStatus(
        skill.name,
        skill.id,
      );
      if (!status[platformId.trim()])
        throw new CliError(
          "NOT_FOUND",
          "Redistribution requires an existing installation",
          EXIT_CODES.NOT_FOUND,
        );
    }
    const result = await context.skills.installSkillMd(
      skillDb,
      skill.name,
      skill.instructions || skill.content || "",
      platformId.trim(),
      skill.id,
      mode,
    );
    emitSuccess(context, {
      installed: true,
      skillId: skill.id,
      platformId: platformId.trim(),
      ...(result ?? {}),
    });
    return;
  }

  if (action === "uninstall-md") {
    const identifier = requirePositional(args, 1, "skill id 或 name");
    const uninstallArgs = args.slice(2);
    const platformId = takeOption(uninstallArgs, "--platform");
    ensureNoUnknownOptions(uninstallArgs);
    if (!platformId?.trim()) {
      throw new CliError(
        "USAGE_ERROR",
        "skill uninstall-md 需要 --platform",
        EXIT_CODES.USAGE,
      );
    }
    const { skill } = resolveSkillIdentifier(skillDb, identifier);
    await context.skills.uninstallSkillMd(
      skill.name,
      platformId.trim(),
      skill.id,
    );
    emitSuccess(context, {
      uninstalled: true,
      skillId: skill.id,
      platformId: platformId.trim(),
    });
    return;
  }

  if (action === "repo-files") {
    const identifier = requirePositional(args, 1, "skill id 或 name");
    ensureNoUnknownOptions(args.slice(2));
    const { skill } = resolveSkillIdentifier(skillDb, identifier);
    const files = await context.skills.listLocalFiles(skillDb, skill.id);
    emitSuccess(context, files);
    return;
  }

  if (action === "repo-read") {
    const identifier = requirePositional(args, 1, "skill id 或 name");
    const readArgs = args.slice(2);
    const relativePath = takeOption(readArgs, "--path");
    ensureNoUnknownOptions(readArgs);
    if (!relativePath?.trim()) {
      throw new CliError(
        "USAGE_ERROR",
        "skill repo-read 需要 --path",
        EXIT_CODES.USAGE,
      );
    }
    const { skill } = resolveSkillIdentifier(skillDb, identifier);
    emitSuccess(
      context,
      await context.skills.readLocalFile(
        skillDb,
        skill.id,
        relativePath.trim(),
      ),
    );
    return;
  }

  if (action === "repo-write") {
    const identifier = requirePositional(args, 1, "skill id 或 name");
    const writeArgs = args.slice(2);
    const relativePath = takeOption(writeArgs, "--path");
    const content = readTextOption(writeArgs, "--content", "--content-file");
    ensureNoUnknownOptions(writeArgs);
    if (!relativePath?.trim() || content === undefined) {
      throw new CliError(
        "USAGE_ERROR",
        "skill repo-write 需要 --path 和 --content/--content-file",
        EXIT_CODES.USAGE,
      );
    }
    const { skill } = resolveSkillIdentifier(skillDb, identifier);
    const normalizedPath = normalizeSkillRepoRelativePath(relativePath.trim());
    await context.skills.writeLocalFile(
      skillDb,
      skill.id,
      normalizedPath,
      content,
    );
    emitSuccess(context, {
      written: true,
      skillId: skill.id,
      path: normalizedPath,
    });
    return;
  }

  if (action === "repo-delete") {
    const identifier = requirePositional(args, 1, "skill id 或 name");
    const deleteArgs = args.slice(2);
    const relativePath = takeOption(deleteArgs, "--path");
    ensureNoUnknownOptions(deleteArgs);
    if (!relativePath?.trim()) {
      throw new CliError(
        "USAGE_ERROR",
        "skill repo-delete 需要 --path",
        EXIT_CODES.USAGE,
      );
    }
    const { skill } = resolveSkillIdentifier(skillDb, identifier);
    const normalizedPath = normalizeSkillRepoRelativePath(relativePath.trim());
    await context.skills.deleteLocalFile(
      skillDb,
      skill.id,
      normalizedPath,
    );
    emitSuccess(context, {
      deleted: true,
      skillId: skill.id,
      path: normalizedPath,
    });
    return;
  }

  if (action === "repo-mkdir") {
    const identifier = requirePositional(args, 1, "skill id 或 name");
    const mkdirArgs = args.slice(2);
    const relativePath = takeOption(mkdirArgs, "--path");
    ensureNoUnknownOptions(mkdirArgs);
    if (!relativePath?.trim()) {
      throw new CliError(
        "USAGE_ERROR",
        "skill repo-mkdir 需要 --path",
        EXIT_CODES.USAGE,
      );
    }
    const { skill } = resolveSkillIdentifier(skillDb, identifier);
    const normalizedPath = normalizeSkillRepoRelativePath(relativePath.trim());
    await context.skills.createLocalDir(skillDb, skill.id, normalizedPath);
    emitSuccess(context, {
      created: true,
      skillId: skill.id,
      path: normalizedPath,
    });
    return;
  }

  if (action === "repo-rename") {
    const identifier = requirePositional(args, 1, "skill id 或 name");
    const renameArgs = args.slice(2);
    const oldPath = takeOption(renameArgs, "--from");
    const newPath = takeOption(renameArgs, "--to");
    ensureNoUnknownOptions(renameArgs);
    if (!oldPath?.trim() || !newPath?.trim()) {
      throw new CliError(
        "USAGE_ERROR",
        "skill repo-rename 需要 --from 和 --to",
        EXIT_CODES.USAGE,
      );
    }
    const { skill } = resolveSkillIdentifier(skillDb, identifier);
    const normalizedFrom = normalizeSkillRepoRelativePath(oldPath.trim());
    const normalizedTo = normalizeSkillRepoRelativePath(newPath.trim());
    await context.skills.renameLocalPath(
      skillDb,
      skill.id,
      normalizedFrom,
      normalizedTo,
    );
    emitSuccess(context, {
      renamed: true,
      skillId: skill.id,
      from: normalizedFrom,
      to: normalizedTo,
    });
    return;
  }

  if (action === "sync-from-repo") {
    const identifier = requirePositional(args, 1, "skill id 或 name");
    ensureNoUnknownOptions(args.slice(2));
    const { skill } = resolveSkillIdentifier(skillDb, identifier);
    emitSuccess(
      context,
      await skillOutputPayload(
        context,
        skillDb,
        await context.skills.syncFromRepo(skillDb, skill.id),
      ),
    );
    return;
  }

  if (action === "scan-safety") {
    const identifier = requirePositional(args, 1, "skill id 或 name");
    ensureNoUnknownOptions(args.slice(2));
    const { skill } = resolveSkillIdentifier(skillDb, identifier);
    const report = await context.skills.scanSafety({
      enabled: true,
      method: "static",
      name: skill.name,
      content: skill.instructions || skill.content,
      sourceUrl: skill.source_url,
      localRepoPath: skill.local_repo_path,
    });
    emitSafetyReport(context, report);
    return;
  }

  if (action === "update") {
    const identifier = requirePositional(args, 1, "skill id 或 name");
    const updateArgs = args.slice(2);
    const description = takeOption(updateArgs, "--description");
    const version = takeOption(updateArgs, "--version");
    const author = takeOption(updateArgs, "--author");
    const tags = parseCsv(takeOption(updateArgs, "--tags"));
    const sourceLabel = takeOption(updateArgs, "--source-label");
    const favorite = takeFlag(updateArgs, "--favorite")
      ? true
      : takeFlag(updateArgs, "--unfavorite")
        ? false
        : undefined;
    ensureNoUnknownOptions(updateArgs);
    const { skill } = resolveSkillIdentifier(skillDb, identifier);
    const updated = await context.skills.updateMetadata(skillDb, skill.id, {
      ...(description !== undefined && { description }),
      ...(version !== undefined && { version }),
      ...(author !== undefined && { author }),
      ...(tags !== undefined && { tags }),
      ...(sourceLabel !== undefined && { source_label: sourceLabel }),
      ...(favorite !== undefined && { is_favorite: favorite }),
    });
    if (!updated) {
      throw new CliError(
        "NOT_FOUND",
        `Skill 不存在: ${identifier}`,
        EXIT_CODES.NOT_FOUND,
      );
    }
    emitSuccess(context, await skillOutputPayload(context, skillDb, updated));
    return;
  }

  if (action === "check-update") {
    const identifier = requirePositional(args, 1, "skill id 或 name");
    const checkArgs = args.slice(2);
    const fetchRemote = takeFlag(checkArgs, "--fetch-remote");
    ensureNoUnknownOptions(checkArgs);
    const { skill } = resolveSkillIdentifier(skillDb, identifier);
    emitSuccess(
      context,
      await context.skills.checkSourceUpdate(skillDb, skill.id, {
        fetchRemote,
      }),
    );
    return;
  }

  if (action === "delete" || action === "remove") {
    const identifier = requirePositional(args, 1, "skill id 或 name");
    const { skill } = resolveSkillIdentifier(skillDb, identifier);
    await handleSkillDelete(skillDb, skill, args.slice(2), context);
    return;
  }

  if (action === "import-npx") {
    return await handleSkillImportNpx(args.slice(1), skillDb, context);
  }

  if (action === "export-npx") {
    await handleSkillExportNpx(args.slice(1), skillDb, context);
    return;
  }

  if (action === "scan") {
    const scanned = await context.skills.scanLocalPreview(
      args.slice(1),
      skillDb,
    );
    emitSuccess(
      context,
      scanned,
      scanned.map((skill) => ({
        name: skill.name,
        safety: skill.safetyReport?.level ?? "unknown",
        findings: Array.isArray(skill.safetyReport?.findings)
          ? skill.safetyReport.findings.length
          : 0,
        author: skill.author,
        version: skill.version,
        platforms: skill.platforms,
        localPath: skill.localPath,
      })),
    );
    return;
  }

  throw new CliError(
    "USAGE_ERROR",
    `不支持的 skill 子命令: ${requestedAction}`,
    EXIT_CODES.USAGE,
  );
}
