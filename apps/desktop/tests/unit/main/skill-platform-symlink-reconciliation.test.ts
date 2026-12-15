/**
 * @vitest-environment node
 */
import fs from "node:fs";
import fsPromises from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  getManagedDirectoryLinkType,
  normalizeReconciliationPath,
  reconcileManagedSkillSymlinks,
  resolveManagedSymlinkReplaceStrategy,
  resolveStoredLinkTarget,
  stripWindowsExtendedPrefix,
} from "../../../src/main/services/skill-platform-symlink-reconciliation";
import { reconcileManagedSkillSymlinksOnStartup } from "../../../src/main/services/skill-platform-symlink-startup";

const roots: string[] = [];
const skill = {
  id: "skill-1",
  name: "design-system",
};
const DIRECTORY_LINK_TYPE = getManagedDirectoryLinkType();
const REBIND_ARTIFACT_MARKER = "prompthub-rebind";
const REBIND_STAGE_MARKER = ".stage";
const REBIND_BACKUP_MARKER = ".backup";
const ERROR_CODE_ENOENT = "ENOENT";
const ERROR_CODE_EPERM = "EPERM";

function readNormalizedLinkTarget(linkPath: string): string {
  return normalizeReconciliationPath(
    resolveStoredLinkTarget(linkPath, fs.readlinkSync(linkPath)),
  );
}

/**
 * 通过 `lstat` 判断链接路径本身是否仍存在，避免 `existsSync`/`stat` 跟随悬空符号链接而误判为不存在。
 *
 * @param targetPath - 待检测的链接路径
 * @returns 路径条目存在时返回 `true`，`ENOENT` 时返回 `false`
 * @throws {Error} 除 `ENOENT` 外的底层文件系统错误向上抛出
 */
async function hasLinkEntry(targetPath: string): Promise<boolean> {
  try {
    await fsPromises.lstat(targetPath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === ERROR_CODE_ENOENT) {
      return false;
    }
    throw error;
  }
}

/**
 * 列出平台 Skills 目录中残留的软链重绑暂存或备份条目。
 *
 * @param platformSkillsDir - 平台 Skills 根目录
 * @returns 残留条目文件名数组
 * @throws {Error} 目录读取失败时抛出底层文件系统错误
 */
function listRebindArtifacts(platformSkillsDir: string): string[] {
  return fs
    .readdirSync(platformSkillsDir)
    .filter((entry) => entry.includes(REBIND_ARTIFACT_MARKER));
}

function createFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "skill-link-reconcile-"));
  roots.push(root);
  const managedSkillsRoot = path.join(root, "data", "skills");
  const canonicalWorkspaceRoot = path.join(root, "cache", "skill-workspaces");
  const platformSkillsDir = path.join(root, "agent", "skills");
  const workspace = path.join(canonicalWorkspaceRoot, skill.id);
  fs.mkdirSync(workspace, { recursive: true });
  fs.writeFileSync(path.join(workspace, "SKILL.md"), "# Design system\n");
  fs.mkdirSync(platformSkillsDir, { recursive: true });
  return {
    root,
    managedSkillsRoot,
    canonicalWorkspaceRoot,
    platformSkillsDir,
    workspace,
  };
}

function writeActivations(
  platformSkillsDir: string,
  value: unknown = {
    [skill.name]: { skillId: skill.id, skillName: skill.name },
  },
): void {
  fs.writeFileSync(
    path.join(platformSkillsDir, ".prompthub-platform-activations.json"),
    `${JSON.stringify(value)}\n`,
  );
}

function createLegacyLink(
  platformSkillsDir: string,
  managedSkillsRoot: string,
): { linkPath: string; legacyTarget: string } {
  const linkPath = path.join(platformSkillsDir, skill.name);
  const legacyTarget = path.join(
    managedSkillsRoot,
    "design-system--12345678",
    "repo",
  );
  fs.symlinkSync(legacyTarget, linkPath, DIRECTORY_LINK_TYPE);
  return { linkPath, legacyTarget };
}

function reconcileOptions(fixture: ReturnType<typeof createFixture>) {
  return {
    managedSkillsRoot: fixture.managedSkillsRoot,
    canonicalWorkspaceRoot: fixture.canonicalWorkspaceRoot,
    skills: [skill],
    platforms: [{ id: "codex", skillsDir: fixture.platformSkillsDir }] as const,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe("managed Skill symlink reconciliation", () => {
  it("rebinds an activated legacy managed link and is idempotent", async () => {
    const fixture = createFixture();
    writeActivations(fixture.platformSkillsDir);
    const { linkPath, legacyTarget } = createLegacyLink(
      fixture.platformSkillsDir,
      fixture.managedSkillsRoot,
    );
    fs.mkdirSync(legacyTarget, { recursive: true });
    fs.writeFileSync(path.join(legacyTarget, "SKILL.md"), "# Stale copy\n");
    fs.rmSync(linkPath);
    let legacyLinkSource = legacyTarget;
    if (process.platform !== "win32") {
      legacyLinkSource = path.relative(path.dirname(linkPath), legacyTarget);
    }
    fs.symlinkSync(legacyLinkSource, linkPath, DIRECTORY_LINK_TYPE);

    await expect(
      reconcileManagedSkillSymlinks(reconcileOptions(fixture)),
    ).resolves.toMatchObject({ inspected: 1, rebound: 1, failed: 0 });
    expect(readNormalizedLinkTarget(linkPath)).toBe(
      normalizeReconciliationPath(fixture.workspace),
    );
    expect(fs.readFileSync(path.join(linkPath, "SKILL.md"), "utf8")).toBe(
      "# Design system\n",
    );

    await expect(
      reconcileManagedSkillSymlinks(reconcileOptions(fixture)),
    ).resolves.toMatchObject({ inspected: 1, rebound: 0, healthy: 1 });
  });

  it("does not adopt an external dangling link or overwrite non-link content", async () => {
    const fixture = createFixture();
    writeActivations(fixture.platformSkillsDir);
    const linkPath = path.join(fixture.platformSkillsDir, skill.name);
    const externalTarget = path.join(fixture.root, "external", "missing");
    fs.symlinkSync(externalTarget, linkPath, DIRECTORY_LINK_TYPE);

    await expect(
      reconcileManagedSkillSymlinks(reconcileOptions(fixture)),
    ).resolves.toMatchObject({ rebound: 0, skipped: 1, failed: 0 });
    expect(readNormalizedLinkTarget(linkPath)).toBe(
      normalizeReconciliationPath(externalTarget),
    );

    fs.rmSync(linkPath);
    fs.mkdirSync(linkPath);
    await expect(
      reconcileManagedSkillSymlinks(reconcileOptions(fixture)),
    ).resolves.toMatchObject({ rebound: 0, skipped: 1, failed: 0 });
    expect(fs.lstatSync(linkPath).isDirectory()).toBe(true);

    fs.rmSync(linkPath, { recursive: true });
    fs.symlinkSync(linkPath, linkPath, DIRECTORY_LINK_TYPE);
    await expect(
      reconcileManagedSkillSymlinks(reconcileOptions(fixture)),
    ).resolves.toMatchObject({ rebound: 0, failed: 1 });
  });

  it("requires exact activation identity and a safe canonical workspace", async () => {
    const fixture = createFixture();
    const { linkPath, legacyTarget } = createLegacyLink(
      fixture.platformSkillsDir,
      fixture.managedSkillsRoot,
    );
    writeActivations(fixture.platformSkillsDir, {
      [skill.name]: { skillId: "other-id", skillName: skill.name },
    });

    await expect(
      reconcileManagedSkillSymlinks(reconcileOptions(fixture)),
    ).resolves.toMatchObject({ rebound: 0, skipped: 1 });
    expect(readNormalizedLinkTarget(linkPath)).toBe(
      normalizeReconciliationPath(legacyTarget),
    );

    writeActivations(fixture.platformSkillsDir);
    fs.rmSync(fixture.workspace, { recursive: true, force: true });
    const externalWorkspace = path.join(fixture.root, "external-workspace");
    fs.mkdirSync(externalWorkspace);
    fs.writeFileSync(path.join(externalWorkspace, "SKILL.md"), "# External\n");
    fs.symlinkSync(externalWorkspace, fixture.workspace, DIRECTORY_LINK_TYPE);

    await expect(
      reconcileManagedSkillSymlinks(reconcileOptions(fixture)),
    ).resolves.toMatchObject({ rebound: 0, skipped: 1 });
    expect(readNormalizedLinkTarget(linkPath)).toBe(
      normalizeReconciliationPath(legacyTarget),
    );

    const escapedSkill = { id: "../escaped", name: skill.name };
    const escapedWorkspace = path.join(
      fixture.canonicalWorkspaceRoot,
      escapedSkill.id,
    );
    fs.mkdirSync(escapedWorkspace, { recursive: true });
    fs.writeFileSync(path.join(escapedWorkspace, "SKILL.md"), "# Escaped\n");
    writeActivations(fixture.platformSkillsDir, {
      [skill.name]: {
        skillId: escapedSkill.id,
        skillName: escapedSkill.name,
      },
    });
    await expect(
      reconcileManagedSkillSymlinks({
        ...reconcileOptions(fixture),
        skills: [escapedSkill],
      }),
    ).resolves.toMatchObject({ rebound: 0, skipped: 1 });
  });

  it("rejects unsafe, malformed, oversized, and unbounded activation state", async () => {
    const fixtures = Array.from({ length: 5 }, () => createFixture());
    for (const fixture of fixtures) {
      createLegacyLink(fixture.platformSkillsDir, fixture.managedSkillsRoot);
    }
    const [symlinked, malformed, oversized, unbounded, stateDirectory] =
      fixtures;
    const externalState = path.join(symlinked.root, "external-state.json");
    const symlinkedStatePath = path.join(
      symlinked.platformSkillsDir,
      ".prompthub-platform-activations.json",
    );
    fs.writeFileSync(externalState, JSON.stringify({}));
    let fileSymlinkCreated = false;
    try {
      fs.symlinkSync(externalState, symlinkedStatePath);
      fileSymlinkCreated = true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (process.platform !== "win32" || code !== "EPERM") {
        throw error;
      }
    }
    if (!fileSymlinkCreated) {
      writeActivations(symlinked.platformSkillsDir);
      const actualLstat = fsPromises.lstat.bind(fsPromises);
      vi.spyOn(fsPromises, "lstat").mockImplementation(async (...args) => {
        if (
          normalizeReconciliationPath(String(args[0])) ===
          normalizeReconciliationPath(symlinkedStatePath)
        ) {
          return {
            isSymbolicLink: () => true,
            isFile: () => false,
            isDirectory: () => false,
          } as unknown as fs.Stats;
        }
        return actualLstat(...args);
      });
    }
    fs.writeFileSync(
      path.join(
        malformed.platformSkillsDir,
        ".prompthub-platform-activations.json",
      ),
      "{invalid",
    );
    fs.writeFileSync(
      path.join(
        oversized.platformSkillsDir,
        ".prompthub-platform-activations.json",
      ),
      "x".repeat(1024 * 1024 + 1),
    );
    writeActivations(
      unbounded.platformSkillsDir,
      Object.fromEntries(
        Array.from({ length: 513 }, (_, index) => [
          `skill-${index}`,
          { skillId: `id-${index}`, skillName: `skill-${index}` },
        ]),
      ),
    );
    fs.mkdirSync(
      path.join(
        stateDirectory.platformSkillsDir,
        ".prompthub-platform-activations.json",
      ),
    );

    for (const fixture of fixtures) {
      await expect(
        reconcileManagedSkillSymlinks(reconcileOptions(fixture)),
      ).resolves.toMatchObject({ inspected: 0, rebound: 0 });
    }

    const missingRoot = createFixture();
    fs.rmSync(missingRoot.platformSkillsDir, { recursive: true, force: true });
    await expect(
      reconcileManagedSkillSymlinks(reconcileOptions(missingRoot)),
    ).resolves.toMatchObject({ inspected: 0, rebound: 0 });

    const openFailure = createFixture();
    createLegacyLink(
      openFailure.platformSkillsDir,
      openFailure.managedSkillsRoot,
    );
    writeActivations(openFailure.platformSkillsDir);
    await expect(
      reconcileManagedSkillSymlinks({
        ...reconcileOptions(openFailure),
        openActivationFile: async () => {
          throw new Error("open failed");
        },
      }),
    ).resolves.toMatchObject({ inspected: 0, rebound: 0 });
  });

  it("restores the original dangling link when staged replacement fails", async () => {
    const fixture = createFixture();
    writeActivations(fixture.platformSkillsDir);
    const { linkPath, legacyTarget } = createLegacyLink(
      fixture.platformSkillsDir,
      fixture.managedSkillsRoot,
    );

    await expect(
      reconcileManagedSkillSymlinks({
        ...reconcileOptions(fixture),
        injectBeforePublish: () => {
          throw new Error("injected publication failure");
        },
      }),
    ).resolves.toMatchObject({ rebound: 0, failed: 1 });
    expect(readNormalizedLinkTarget(linkPath)).toBe(
      normalizeReconciliationPath(legacyTarget),
    );
    expect(
      fs
        .readdirSync(fixture.platformSkillsDir)
        .filter((entry) => entry.includes("prompthub-rebind")),
    ).toEqual([]);
  });

  it("does not overwrite a link changed concurrently before publication", async () => {
    const fixture = createFixture();
    writeActivations(fixture.platformSkillsDir);
    const { linkPath } = createLegacyLink(
      fixture.platformSkillsDir,
      fixture.managedSkillsRoot,
    );
    const replacementTarget = path.join(fixture.root, "replacement-target");
    fs.mkdirSync(replacementTarget);

    await expect(
      reconcileManagedSkillSymlinks({
        ...reconcileOptions(fixture),
        injectBeforePublish: (candidate) => {
          fs.rmSync(candidate);
          fs.symlinkSync(replacementTarget, candidate, DIRECTORY_LINK_TYPE);
        },
      }),
    ).resolves.toMatchObject({ rebound: 0, failed: 1 });
    expect(readNormalizedLinkTarget(linkPath)).toBe(
      normalizeReconciliationPath(replacementTarget),
    );
    expect(
      fs
        .readdirSync(fixture.platformSkillsDir)
        .filter((entry) => entry.includes("prompthub-rebind")),
    ).toEqual([]);
  });

  it("converts legacy and canonical managed symlinks into real directory copies for copy-only platforms", async () => {
    const legacyFixture = createFixture();
    writeActivations(legacyFixture.platformSkillsDir);
    const { linkPath: legacyLink } = createLegacyLink(
      legacyFixture.platformSkillsDir,
      legacyFixture.managedSkillsRoot,
    );

    await expect(
      reconcileManagedSkillSymlinks({
        managedSkillsRoot: legacyFixture.managedSkillsRoot,
        canonicalWorkspaceRoot: legacyFixture.canonicalWorkspaceRoot,
        skills: [skill],
        platforms: [
          {
            id: "trae-cn",
            skillsDir: legacyFixture.platformSkillsDir,
            skillDistributionMode: "copy-only",
          },
        ],
      }),
    ).resolves.toMatchObject({ inspected: 1, rebound: 1, healthy: 0, failed: 0 });
    expect(fs.lstatSync(legacyLink).isSymbolicLink()).toBe(false);
    expect(fs.lstatSync(legacyLink).isDirectory()).toBe(true);
    expect(fs.readFileSync(path.join(legacyLink, "SKILL.md"), "utf8")).toBe(
      "# Design system\n",
    );

    // Subsequent run is idempotent and never reports a symlink as healthy.
    await expect(
      reconcileManagedSkillSymlinks({
        managedSkillsRoot: legacyFixture.managedSkillsRoot,
        canonicalWorkspaceRoot: legacyFixture.canonicalWorkspaceRoot,
        skills: [skill],
        platforms: [
          {
            id: "trae-cn",
            skillsDir: legacyFixture.platformSkillsDir,
            skillDistributionMode: "copy-only",
          },
        ],
      }),
    ).resolves.toMatchObject({ inspected: 1, rebound: 0, healthy: 0, skipped: 1, failed: 0 });

    // Even a healthy canonical symlink on a copy-only platform is converted to a real copy.
    const canonicalFixture = createFixture();
    writeActivations(canonicalFixture.platformSkillsDir);
    const canonicalLink = path.join(canonicalFixture.platformSkillsDir, skill.name);
    fs.symlinkSync(canonicalFixture.workspace, canonicalLink, DIRECTORY_LINK_TYPE);

    await expect(
      reconcileManagedSkillSymlinks({
        managedSkillsRoot: canonicalFixture.managedSkillsRoot,
        canonicalWorkspaceRoot: canonicalFixture.canonicalWorkspaceRoot,
        skills: [skill],
        platforms: [
          {
            id: "trae",
            skillsDir: canonicalFixture.platformSkillsDir,
          },
        ],
      }),
    ).resolves.toMatchObject({ inspected: 1, rebound: 1, healthy: 0, failed: 0 });
    expect(fs.lstatSync(canonicalLink).isSymbolicLink()).toBe(false);
    expect(fs.lstatSync(canonicalLink).isDirectory()).toBe(true);
    expect(fs.readFileSync(path.join(canonicalLink, "SKILL.md"), "utf8")).toBe(
      "# Design system\n",
    );
  });

  it("never marks an external symlink healthy or recreates symlinks on copy-only platforms", async () => {
    const fixture = createFixture();
    writeActivations(fixture.platformSkillsDir);
    const externalDir = path.join(fixture.root, "external-dir");
    fs.mkdirSync(externalDir);
    const linkPath = path.join(fixture.platformSkillsDir, skill.name);
    fs.symlinkSync(externalDir, linkPath, DIRECTORY_LINK_TYPE);

    await expect(
      reconcileManagedSkillSymlinks({
        managedSkillsRoot: fixture.managedSkillsRoot,
        canonicalWorkspaceRoot: fixture.canonicalWorkspaceRoot,
        skills: [skill],
        platforms: [
          {
            id: "trae-cn",
            skillsDir: fixture.platformSkillsDir,
            skillDistributionMode: "copy-only",
          },
        ],
      }),
    ).resolves.toMatchObject({ inspected: 1, rebound: 0, healthy: 0, skipped: 1, failed: 0 });
    expect(readNormalizedLinkTarget(linkPath)).toBe(
      normalizeReconciliationPath(externalDir),
    );
  });

  it("falls back to backup-slot swap when direct rename over an occupied target fails with EPERM", async () => {
    const fixture = createFixture();
    writeActivations(fixture.platformSkillsDir);
    const { linkPath } = createLegacyLink(
      fixture.platformSkillsDir,
      fixture.managedSkillsRoot,
    );
    const actualRename = fsPromises.rename.bind(fsPromises);
    let directReplaceFailedOnce = false;
    vi.spyOn(fsPromises, "rename").mockImplementation(async (oldPath, newPath) => {
      const isStagePublish =
        String(oldPath).includes(REBIND_STAGE_MARKER) &&
        normalizeReconciliationPath(String(newPath)) ===
          normalizeReconciliationPath(linkPath);
      if (!directReplaceFailedOnce && isStagePublish) {
        const targetOccupied = await hasLinkEntry(linkPath);
        if (targetOccupied) {
          directReplaceFailedOnce = true;
          throw Object.assign(new Error("EPERM: cannot overwrite existing link"), {
            code: ERROR_CODE_EPERM,
          });
        }
      }
      return actualRename(oldPath, newPath);
    });

    await expect(
      reconcileManagedSkillSymlinks({
        ...reconcileOptions(fixture),
        symlinkReplaceStrategy: "direct-with-fallback",
      }),
    ).resolves.toMatchObject({
      inspected: 1,
      rebound: 1,
      healthy: 0,
      skipped: 0,
      failed: 0,
    });
    expect(directReplaceFailedOnce).toBe(true);
    expect(readNormalizedLinkTarget(linkPath)).toBe(
      normalizeReconciliationPath(fixture.workspace),
    );
    expect(listRebindArtifacts(fixture.platformSkillsDir)).toEqual([]);
  });

  it("swaps proactively via backup slot on win32 without overwriting an occupied link", async () => {
    expect(getManagedDirectoryLinkType("win32")).toBe("junction");
    expect(getManagedDirectoryLinkType("darwin")).toBe("dir");
    expect(resolveManagedSymlinkReplaceStrategy("win32")).toBe("backup-first");
    expect(resolveManagedSymlinkReplaceStrategy("darwin")).toBe(
      "direct-with-fallback",
    );
    expect(resolveManagedSymlinkReplaceStrategy("linux")).toBe(
      "direct-with-fallback",
    );
    expect(stripWindowsExtendedPrefix("\\\\?\\C:\\Users\\Dev\\workspace\\")).toBe(
      "C:\\Users\\Dev\\workspace\\",
    );
    expect(
      resolveStoredLinkTarget(
        "C:\\Users\\Dev\\.codex\\skills\\design-system",
        "\\\\?\\C:\\Users\\Dev\\cache\\skill-workspaces\\skill-1\\",
        "win32",
      ),
    ).toBe("C:\\Users\\Dev\\cache\\skill-workspaces\\skill-1");
    expect(
      normalizeReconciliationPath("C:\\Users\\Dev\\Skill\\", "win32"),
    ).toBe(normalizeReconciliationPath("\\\\?\\c:\\users\\dev\\skill", "win32"));

    const fixture = createFixture();
    writeActivations(fixture.platformSkillsDir);
    const { linkPath } = createLegacyLink(
      fixture.platformSkillsDir,
      fixture.managedSkillsRoot,
    );
    const actualRename = fsPromises.rename.bind(fsPromises);
    const renameSteps: string[] = [];
    let occupiedTargetRejected = false;
    vi.spyOn(fsPromises, "rename").mockImplementation(async (oldPath, newPath) => {
      const normalizedOld = normalizeReconciliationPath(String(oldPath));
      const normalizedNew = normalizeReconciliationPath(String(newPath));
      const normalizedLink = normalizeReconciliationPath(linkPath);

      if (
        normalizedOld === normalizedLink &&
        String(newPath).includes(REBIND_BACKUP_MARKER)
      ) {
        renameSteps.push("backup-old");
      } else if (
        String(oldPath).includes(REBIND_STAGE_MARKER) &&
        normalizedNew === normalizedLink
      ) {
        renameSteps.push("publish-stage");
        if (await hasLinkEntry(linkPath)) {
          occupiedTargetRejected = true;
          throw Object.assign(new Error("EPERM: target link is still occupied"), {
            code: ERROR_CODE_EPERM,
          });
        }
      }

      return actualRename(oldPath, newPath);
    });

    await expect(
      reconcileManagedSkillSymlinks({
        ...reconcileOptions(fixture),
        symlinkReplaceStrategy: "backup-first",
      }),
    ).resolves.toMatchObject({
      inspected: 1,
      rebound: 1,
      healthy: 0,
      skipped: 0,
      failed: 0,
    });
    expect(occupiedTargetRejected).toBe(false);
    expect(renameSteps).toEqual(["backup-old", "publish-stage"]);
    expect(readNormalizedLinkTarget(linkPath)).toBe(
      normalizeReconciliationPath(fixture.workspace),
    );
    expect(listRebindArtifacts(fixture.platformSkillsDir)).toEqual([]);
  });

  it("rolls back to the original link when publish fails after backup and succeeds on retry", async () => {
    const fixture = createFixture();
    writeActivations(fixture.platformSkillsDir);
    const { linkPath, legacyTarget } = createLegacyLink(
      fixture.platformSkillsDir,
      fixture.managedSkillsRoot,
    );
    const actualRename = fsPromises.rename.bind(fsPromises);
    let publishFailedOnce = false;
    vi.spyOn(fsPromises, "rename").mockImplementation(async (oldPath, newPath) => {
      const isStagePublish =
        String(oldPath).includes(REBIND_STAGE_MARKER) &&
        normalizeReconciliationPath(String(newPath)) ===
          normalizeReconciliationPath(linkPath);
      if (!publishFailedOnce && isStagePublish) {
        const targetStillPresent = await hasLinkEntry(linkPath);
        if (!targetStillPresent) {
          publishFailedOnce = true;
          throw Object.assign(
            new Error("EPERM: simulated publish failure after backup"),
            {
              code: ERROR_CODE_EPERM,
            },
          );
        }
      }
      return actualRename(oldPath, newPath);
    });

    await expect(
      reconcileManagedSkillSymlinks({
        ...reconcileOptions(fixture),
        symlinkReplaceStrategy: "backup-first",
      }),
    ).resolves.toMatchObject({
      inspected: 1,
      rebound: 0,
      healthy: 0,
      skipped: 0,
      failed: 1,
    });
    expect(publishFailedOnce).toBe(true);
    expect(fs.lstatSync(linkPath).isSymbolicLink()).toBe(true);
    expect(readNormalizedLinkTarget(linkPath)).toBe(
      normalizeReconciliationPath(legacyTarget),
    );
    expect(listRebindArtifacts(fixture.platformSkillsDir)).toEqual([]);

    await expect(
      reconcileManagedSkillSymlinks({
        ...reconcileOptions(fixture),
        symlinkReplaceStrategy: "backup-first",
      }),
    ).resolves.toMatchObject({
      inspected: 1,
      rebound: 1,
      healthy: 0,
      skipped: 0,
      failed: 0,
    });
    expect(readNormalizedLinkTarget(linkPath)).toBe(
      normalizeReconciliationPath(fixture.workspace),
    );
    expect(listRebindArtifacts(fixture.platformSkillsDir)).toEqual([]);
  });
});

describe("managed Skill symlink startup", () => {
  it("loads startup inputs and emits one bounded reconciliation summary", async () => {
    const fixture = createFixture();
    const result = {
      inspected: 2,
      rebound: 1,
      healthy: 0,
      skipped: 0,
      failed: 1,
    };
    const reconcile = vi.fn().mockResolvedValue(result);
    const info = vi.fn();
    const warn = vi.fn();

    await expect(
      reconcileManagedSkillSymlinksOnStartup({} as never, {
        getManagedSkillsRoot: () => fixture.managedSkillsRoot,
        getCanonicalWorkspaceRoot: () => fixture.canonicalWorkspaceRoot,
        getSkills: () => [skill],
        getPlatforms: () => [
          { id: "codex", skillsDir: fixture.platformSkillsDir },
        ],
        reconcile,
        info,
        warn,
      }),
    ).resolves.toEqual(result);
    expect(reconcile).toHaveBeenCalledWith({
      managedSkillsRoot: fixture.managedSkillsRoot,
      canonicalWorkspaceRoot: fixture.canonicalWorkspaceRoot,
      skills: [skill],
      platforms: [{ id: "codex", skillsDir: fixture.platformSkillsDir }],
    });
    expect(info).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledOnce();
  });

  it("keeps startup usable when reconciliation setup fails", async () => {
    const failure = new Error("catalog unavailable");
    const warn = vi.fn();

    await expect(
      reconcileManagedSkillSymlinksOnStartup({} as never, {
        getManagedSkillsRoot: () => "/managed",
        getCanonicalWorkspaceRoot: () => "/canonical",
        getSkills: () => {
          throw failure;
        },
        getPlatforms: () => [],
        reconcile: vi.fn(),
        info: vi.fn(),
        warn,
      }),
    ).resolves.toEqual({
      inspected: 0,
      rebound: 0,
      healthy: 0,
      skipped: 0,
      failed: 1,
    });
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("existing links were preserved"),
      failure,
    );
  });
});
