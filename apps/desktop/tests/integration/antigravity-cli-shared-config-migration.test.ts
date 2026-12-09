/** @vitest-environment node */
import {
  createSkillTestRuntime,
  fileInventory,
  skillApi,
  type SkillTestRuntime,
} from "./helpers/skill-runtime";
import fs from "node:fs";
import path from "node:path";

import { SKILL_PLATFORMS } from "@prompthub/shared/constants/platforms";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { getDatabase } from "../../src/main/database";
import {
  ANTIGRAVITY_CLI_SKILLS_MIGRATION,
  computeSkillDirectoryFingerprint,
} from "../../src/main/services/migrations/antigravity-cli-skills-v1";
import { scanAgentPlatformSkills } from "../../src/main/services/skill-installer-agent-discovery";
import {
  detectInstalledPlatformStates,
  PLATFORM_ACTIVATION_STATE_FILE,
} from "../../src/main/services/skill-installer-platform";
import { invalidateCustomPathsCache } from "../../src/main/services/skill-installer-utils";
import { upgradeSkillPlatformDataOnStartup } from "../../src/main/services/skill-platform-data-upgrade";
import { reconcileManagedSkillSymlinks } from "../../src/main/services/skill-platform-symlink-reconciliation";

describe("Antigravity CLI shared ~/.gemini/config/skills migration & compatibility (BACKLOG-14 Wave 3A-2)", () => {
  let runtime: SkillTestRuntime;
  let oldCliSkillsRoot: string;
  let sharedSkillsRoot: string;

  beforeEach(async () => {
    runtime = await createSkillTestRuntime();
    oldCliSkillsRoot = path.join(
      runtime.root,
      "home/.gemini/antigravity-cli/skills",
    );
    sharedSkillsRoot = path.join(runtime.root, "home/.gemini/config/skills");
    useDefaultAntigravityPaths();
  });

  afterEach(() => runtime?.dispose());

  function useDefaultAntigravityPaths(): void {
    getDatabase()
      .prepare("UPDATE settings SET value = ? WHERE key = ?")
      .run(
        JSON.stringify(
          Object.fromEntries(
            SKILL_PLATFORMS.filter(
              (platform) =>
                platform.id !== "antigravity" &&
                platform.id !== "antigravity-cli",
            ).map((platform) => [
              platform.id,
              { rootPath: runtime.platformRoot(platform.id) },
            ]),
          ),
        ),
        "builtinAgentOverrides",
      );
    invalidateCustomPathsCache();
  }

  async function seedLegacyCliSkill(
    name: string,
    mode: "symlink" | "copy",
  ): Promise<{
    skill: Awaited<ReturnType<typeof skillApi.create>>;
    source: string;
    target: string;
  }> {
    const skill = await skillApi.create({
      name,
      instructions: `# ${name}\n`,
      protocol_type: "skill",
      is_favorite: false,
    });
    await skillApi.writeLocalFile(
      skill.id,
      "docs/note.txt",
      `Note for ${name}\n`,
    );

    fs.mkdirSync(oldCliSkillsRoot, { recursive: true });
    const source = path.join(oldCliSkillsRoot, name);
    if (mode === "symlink") {
      fs.symlinkSync(skill.local_repo_path!, source, "dir");
    } else {
      fs.cpSync(skill.local_repo_path!, source, { recursive: true });
    }

    const statePath = path.join(
      oldCliSkillsRoot,
      PLATFORM_ACTIVATION_STATE_FILE,
    );
    let state: Record<string, unknown> = {};
    if (fs.existsSync(statePath)) {
      state = JSON.parse(fs.readFileSync(statePath, "utf8")) as Record<
        string,
        unknown
      >;
    }
    state[name] = { skillId: skill.id, skillName: name };
    fs.writeFileSync(statePath, JSON.stringify(state, null, 2));

    return {
      skill,
      source,
      target: path.join(sharedSkillsRoot, name),
    };
  }

  it("migrates managed symlink and copy skills from ~/.gemini/antigravity-cli/skills to ~/.gemini/config/skills and preserves CLI settings", async () => {
    const cliSettingsPath = path.join(
      runtime.root,
      "home/.gemini/antigravity-cli/settings.json",
    );
    fs.mkdirSync(path.dirname(cliSettingsPath), { recursive: true });
    fs.writeFileSync(
      cliSettingsPath,
      JSON.stringify({ modelProvider: "gemini" }),
      "utf8",
    );

    const linked = await seedLegacyCliSkill("cli-link-skill", "symlink");
    const copied = await seedLegacyCliSkill("cli-copy-skill", "copy");
    const linkedInventory = fileInventory(linked.skill.local_repo_path!);
    const copiedInventory = fileInventory(copied.skill.local_repo_path!);

    const migratedCount = upgradeSkillPlatformDataOnStartup(getDatabase());
    expect(migratedCount).toBe(2);

    // 迁移后两个 Skill 均在共享 ~/.gemini/config/skills 可用，且旧目录条目已清理
    expect(fs.lstatSync(linked.target).isSymbolicLink()).toBe(true);
    expect(fileInventory(linked.target)).toEqual(linkedInventory);
    expect(() => fs.lstatSync(linked.source)).toThrow();

    expect(fs.lstatSync(copied.target).isDirectory()).toBe(true);
    expect(fileInventory(copied.target)).toEqual(copiedInventory);
    expect(() => fs.lstatSync(copied.source)).toThrow();

    // CLI 专属 settings.json 完整保留
    expect(JSON.parse(fs.readFileSync(cliSettingsPath, "utf8"))).toEqual({
      modelProvider: "gemini",
    });

    // antigravity 与 antigravity-cli 状态同步可见
    const linkedStatus = await skillApi.getMdInstallStatusDetails(
      linked.skill.id,
    );
    expect(linkedStatus.antigravity).toMatchObject({
      installed: true,
      mode: "symlink",
    });
    expect(linkedStatus["antigravity-cli"]).toMatchObject({
      installed: true,
      mode: "symlink",
    });

    // 重开幂等，不再重复迁移
    await runtime.reopen();
    useDefaultAntigravityPaths();
    expect(
      getDatabase()
        .prepare("SELECT 1 FROM schema_migrations WHERE name = ?")
        .get(ANTIGRAVITY_CLI_SKILLS_MIGRATION),
    ).toBeDefined();
    expect(upgradeSkillPlatformDataOnStartup(getDatabase())).toBe(0);

    // 共享目录软链巡检去重：不会把同一共享目录双计
    const recon = await reconcileManagedSkillSymlinks({
      managedSkillsRoot: path.join(runtime.profile, "data", "skills"),
      canonicalWorkspaceRoot: path.join(
        runtime.profile,
        "cache",
        "skill-workspaces",
      ),
      skills: [linked.skill, copied.skill],
      platforms: [
        { id: "antigravity", skillsDir: sharedSkillsRoot },
        { id: "antigravity-cli", skillsDir: sharedSkillsRoot },
      ],
    });
    expect(recon.inspected).toBe(2);
  });

  it("deduplicates same-skillId target without overwriting and fails closed on conflicting user targets", async () => {
    const shared = await seedLegacyCliSkill("already-shared", "copy");
    await skillApi.installMd(
      shared.skill.id,
      "# already-shared\n",
      "antigravity",
    );
    expect(fs.existsSync(shared.target)).toBe(true);

    const conflicting = await seedLegacyCliSkill("user-owned-conflict", "copy");
    fs.mkdirSync(conflicting.target, { recursive: true });
    fs.writeFileSync(
      path.join(conflicting.target, "SKILL.md"),
      "User manual content",
      "utf8",
    );

    expect(() => upgradeSkillPlatformDataOnStartup(getDatabase())).toThrow(
      /conflict/i,
    );
    expect(
      fs.readFileSync(path.join(conflicting.target, "SKILL.md"), "utf8"),
    ).toBe("User manual content");
    expect(fs.existsSync(conflicting.source)).toBe(true);

    // 移除冲突后再次启动迁移，完成收敛并幂等保留已有桌面安装
    fs.rmSync(conflicting.target, { recursive: true, force: true });
    expect(upgradeSkillPlatformDataOnStartup(getDatabase())).toBe(2);
    expect(fs.existsSync(shared.target)).toBe(true);
    expect(fs.existsSync(shared.source)).toBe(false);
    expect(fs.existsSync(conflicting.target)).toBe(true);
    expect(fs.existsSync(conflicting.source)).toBe(false);
  });

  it("preserves unmanaged legacy CLI skills as read-only discovery, fails closed on symlinked legacy dir, and never misdetects empty roots", async () => {
    // 1. 空目录绝不误报已安装
    const emptyCliRoot = path.join(runtime.root, "home/.gemini/antigravity-cli");
    const emptySharedRoot = path.join(runtime.root, "home/.gemini/config");
    fs.mkdirSync(emptyCliRoot, { recursive: true });
    fs.mkdirSync(emptySharedRoot, { recursive: true });

    const states = await detectInstalledPlatformStates({
      resolveExecutable: async () => null,
    });
    expect(states.antigravity.installState).toBe("not-installed");
    expect(states["antigravity-cli"].installState).toBe("not-installed");

    // 2. 非托管用户 Skill 留在旧目录时，迁移原样保留且 Agent 扫描以只读兼容方式发现
    const manualLegacyDir = path.join(oldCliSkillsRoot, "manual-user-skill");
    fs.mkdirSync(manualLegacyDir, { recursive: true });
    fs.writeFileSync(
      path.join(manualLegacyDir, "SKILL.md"),
      "---\nname: manual-user-skill\ndescription: User manual legacy skill\n---\nKeep me.\n",
      "utf8",
    );

    expect(upgradeSkillPlatformDataOnStartup(getDatabase())).toBe(0);
    expect(fs.existsSync(path.join(manualLegacyDir, "SKILL.md"))).toBe(true);

    const scanResult = await scanAgentPlatformSkills(
      "antigravity-cli",
      async (scanRoots) => {
        const discovered = [];
        for (const root of scanRoots) {
          const candidate = path.join(root, "manual-user-skill");
          const entry = path.join(candidate, "SKILL.md");
          if (fs.existsSync(entry)) {
            discovered.push({
              name: "manual-user-skill",
              description: "User manual legacy skill",
              instructions: "Keep me.",
              tags: [],
              localPath: candidate,
              filePath: entry,
              source: "local" as const,
            });
          }
        }
        return discovered;
      },
      { homeDir: path.join(runtime.root, "home") },
    );
    expect(scanResult.skillsDir).toBe(sharedSkillsRoot);
    expect(scanResult.scannedSkills).toHaveLength(1);
    expect(scanResult.scannedSkills[0]).toMatchObject({
      name: "manual-user-skill",
      platformSkillPath: manualLegacyDir,
      isReadOnlyDiscovery: true,
    });

    // 3. 旧目录本身是外部软链时 fail-closed 拒绝迁移且不纳入扫描
    const outsideDir = path.join(runtime.root, "outside-legacy-skills");
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.rmSync(oldCliSkillsRoot, { recursive: true, force: true });
    fs.symlinkSync(outsideDir, oldCliSkillsRoot, "dir");

    // 清除迁移回执以重新测试软链拦截
    getDatabase()
      .prepare("DELETE FROM schema_migrations WHERE name = ?")
      .run(ANTIGRAVITY_CLI_SKILLS_MIGRATION);
    expect(() => upgradeSkillPlatformDataOnStartup(getDatabase())).toThrow(
      /symbolic link/i,
    );

    const symlinkScanRoots: string[] = [];
    await scanAgentPlatformSkills(
      "antigravity-cli",
      async (scanRoots) => {
        symlinkScanRoots.push(...scanRoots);
        return [];
      },
      { homeDir: path.join(runtime.root, "home") },
    );
    expect(symlinkScanRoots).toEqual([path.resolve(sharedSkillsRoot)]);
  });

  it("preserves legacy copies when users added extra files or replaced them with manual skills (fingerprint fail-closed)", async () => {
    // 1. 已登记受管指纹 + 目标已由同 skillId 占用，但用户在旧副本手加了额外文件：必须跳过保留，绝不删丢
    const withExtraFile = await seedLegacyCliSkill(
      "copy-with-user-extra",
      "copy",
    );
    const managedFingerprint = computeSkillDirectoryFingerprint(
      withExtraFile.skill.local_repo_path!,
    );
    expect(managedFingerprint).toBeTruthy();

    const oldStatePath = path.join(
      oldCliSkillsRoot,
      PLATFORM_ACTIVATION_STATE_FILE,
    );
    const stateAfterSeed = JSON.parse(
      fs.readFileSync(oldStatePath, "utf8"),
    ) as Record<string, Record<string, unknown>>;
    stateAfterSeed["copy-with-user-extra"] = {
      skillId: withExtraFile.skill.id,
      skillName: "copy-with-user-extra",
      installedFingerprint: managedFingerprint,
    };
    fs.writeFileSync(oldStatePath, JSON.stringify(stateAfterSeed, null, 2));

    await skillApi.installMd(
      withExtraFile.skill.id,
      "# copy-with-user-extra\n",
      "antigravity",
    );
    const userExtraFilePath = path.join(withExtraFile.source, "user-notes.md");
    fs.writeFileSync(userExtraFilePath, "Important personal notes\n", "utf8");

    // 2. 旧副本被替换为同名手工 Skill（无指纹记录且内容与受管仓库不一致）：必须跳过保留，不搬走不删除
    const replacedManual = await seedLegacyCliSkill(
      "replaced-manual-skill",
      "copy",
    );
    fs.writeFileSync(
      path.join(replacedManual.source, "SKILL.md"),
      "# Hand-crafted manual override\n",
      "utf8",
    );

    // 3. 干净受管副本（带正确指纹）：仍可正常迁移并在共享目标保留指纹
    const cleanManaged = await seedLegacyCliSkill("clean-managed-copy", "copy");
    const cleanFingerprint = computeSkillDirectoryFingerprint(
      cleanManaged.skill.local_repo_path!,
    );
    const updatedState = JSON.parse(
      fs.readFileSync(oldStatePath, "utf8"),
    ) as Record<string, Record<string, unknown>>;
    updatedState["clean-managed-copy"] = {
      skillId: cleanManaged.skill.id,
      skillName: "clean-managed-copy",
      installedFingerprint: cleanFingerprint,
    };
    fs.writeFileSync(oldStatePath, JSON.stringify(updatedState, null, 2));

    const migratedCount = upgradeSkillPlatformDataOnStartup(getDatabase());
    expect(migratedCount).toBe(1);

    // 含用户额外文件的旧目录与手加文件完整保留
    expect(fs.existsSync(userExtraFilePath)).toBe(true);
    expect(fs.readFileSync(userExtraFilePath, "utf8")).toBe(
      "Important personal notes\n",
    );

    // 被替换为手工 Skill 的旧目录原样保留，未搬入共享目录
    expect(fs.existsSync(replacedManual.source)).toBe(true);
    expect(
      fs.readFileSync(path.join(replacedManual.source, "SKILL.md"), "utf8"),
    ).toBe("# Hand-crafted manual override\n");
    expect(fs.existsSync(replacedManual.target)).toBe(false);

    // 干净受管副本成功迁移且保留指纹
    expect(fs.existsSync(cleanManaged.target)).toBe(true);
    expect(fs.existsSync(cleanManaged.source)).toBe(false);
    const sharedState = JSON.parse(
      fs.readFileSync(
        path.join(sharedSkillsRoot, PLATFORM_ACTIVATION_STATE_FILE),
        "utf8",
      ),
    ) as Record<string, { installedFingerprint?: string }>;
    expect(sharedState["clean-managed-copy"]?.installedFingerprint).toBe(
      cleanFingerprint,
    );
  });

  it("never marks migration complete when activation writes fail and self-heals idempotently on retry", async () => {
    const copySkill = await seedLegacyCliSkill("resilient-copy-skill", "copy");
    const linkSkill = await seedLegacyCliSkill(
      "resilient-link-skill",
      "symlink",
    );

    // 故障 1：文件已复制到共享目标后、目标激活映射写入前失败 -> 绝不写完成标记
    expect(() =>
      upgradeSkillPlatformDataOnStartup(getDatabase(), undefined, (phase) => {
        if (phase === "items-published") {
          throw new Error("Simulated target activation write failure");
        }
      }),
    ).toThrow(/Simulated target activation write failure/);

    expect(
      getDatabase()
        .prepare("SELECT 1 FROM schema_migrations WHERE name = ?")
        .get(ANTIGRAVITY_CLI_SKILLS_MIGRATION),
    ).toBeNull();
    expect(fs.existsSync(copySkill.target)).toBe(true);
    expect(fs.existsSync(linkSkill.target)).toBe(true);
    expect(fs.existsSync(copySkill.source)).toBe(true);
    expect(fs.existsSync(linkSkill.source)).toBe(true);

    // 故障 2：重试续跑时，不再误报 destination conflict，但在清理旧激活映射前失败 -> 仍绝不写完成标记
    expect(() =>
      upgradeSkillPlatformDataOnStartup(getDatabase(), undefined, (phase) => {
        if (phase === "sources-retired") {
          throw new Error("Simulated source activation cleanup failure");
        }
      }),
    ).toThrow(/Simulated source activation cleanup failure/);

    expect(
      getDatabase()
        .prepare("SELECT 1 FROM schema_migrations WHERE name = ?")
        .get(ANTIGRAVITY_CLI_SKILLS_MIGRATION),
    ).toBeNull();
    expect(fs.existsSync(copySkill.source)).toBe(false);
    expect(fs.existsSync(linkSkill.source)).toBe(false);
    const staleOldState = JSON.parse(
      fs.readFileSync(
        path.join(oldCliSkillsRoot, PLATFORM_ACTIVATION_STATE_FILE),
        "utf8",
      ),
    ) as Record<string, unknown>;
    expect(Object.keys(staleOldState)).toContain("resilient-copy-skill");

    // 第 3 次启动重试：自动清理旧目录残留激活记录并写入迁移完成标记
    const recoveredCount = upgradeSkillPlatformDataOnStartup(getDatabase());
    expect(recoveredCount).toBe(2);
    expect(
      getDatabase()
        .prepare("SELECT 1 FROM schema_migrations WHERE name = ?")
        .get(ANTIGRAVITY_CLI_SKILLS_MIGRATION),
    ).toBeDefined();

    const finalOldState = JSON.parse(
      fs.readFileSync(
        path.join(oldCliSkillsRoot, PLATFORM_ACTIVATION_STATE_FILE),
        "utf8",
      ),
    ) as Record<string, unknown>;
    expect(finalOldState).toEqual({});

    const finalTargetState = JSON.parse(
      fs.readFileSync(
        path.join(sharedSkillsRoot, PLATFORM_ACTIVATION_STATE_FILE),
        "utf8",
      ),
    ) as Record<string, { skillId: string }>;
    expect(finalTargetState["resilient-copy-skill"]?.skillId).toBe(
      copySkill.skill.id,
    );
    expect(finalTargetState["resilient-link-skill"]?.skillId).toBe(
      linkSkill.skill.id,
    );

    // 迁移成功后恢复记录已自动清理，不残留陈旧凭证
    const copyRecoveryPath = path.join(
      runtime.profile,
      "recovery",
      ANTIGRAVITY_CLI_SKILLS_MIGRATION,
      `${copySkill.skill.id}.json`,
    );
    const linkRecoveryPath = path.join(
      runtime.profile,
      "recovery",
      ANTIGRAVITY_CLI_SKILLS_MIGRATION,
      `${linkSkill.skill.id}.json`,
    );
    expect(fs.existsSync(copyRecoveryPath)).toBe(false);
    expect(fs.existsSync(linkRecoveryPath)).toBe(false);
  });

  it("preserves legacy copy containing ignored editor backup files like personal-notes.md~ even when newer managed package exists in shared dir", async () => {
    const legacyCopy = await seedLegacyCliSkill(
      "updated-with-tilde-backup",
      "copy",
    );
    const v1Fingerprint = computeSkillDirectoryFingerprint(
      legacyCopy.skill.local_repo_path!,
    );
    expect(v1Fingerprint).toBeTruthy();

    // 在旧激活映射登记 v1 受管指纹
    const oldStatePath = path.join(
      oldCliSkillsRoot,
      PLATFORM_ACTIVATION_STATE_FILE,
    );
    const oldState = JSON.parse(
      fs.readFileSync(oldStatePath, "utf8"),
    ) as Record<string, Record<string, unknown>>;
    oldState["updated-with-tilde-backup"] = {
      skillId: legacyCopy.skill.id,
      skillName: "updated-with-tilde-backup",
      installedFingerprint: v1Fingerprint,
    };
    fs.writeFileSync(oldStatePath, JSON.stringify(oldState, null, 2));

    // 用户在旧副本目录中手加了编辑器备份文件 personal-notes.md~（会被包指纹 ignore 规则排除）
    const backupNotePath = path.join(legacyCopy.source, "personal-notes.md~");
    fs.writeFileSync(backupNotePath, "Do not lose my editor backup!\n", "utf8");

    // 托管包升级到 v2 并安装到共享目录 ~/.gemini/config/skills
    await skillApi.writeLocalFile(
      legacyCopy.skill.id,
      "docs/note.txt",
      "Updated v2 content\n",
    );
    await skillApi.installMd(
      legacyCopy.skill.id,
      "# updated-with-tilde-backup v2\n",
      "antigravity",
    );

    const migratedCount = upgradeSkillPlatformDataOnStartup(getDatabase());
    expect(migratedCount).toBe(0);

    // 旧目录与 personal-notes.md~ 必须完整保留，零丢失
    expect(fs.existsSync(legacyCopy.source)).toBe(true);
    expect(fs.existsSync(backupNotePath)).toBe(true);
    expect(fs.readFileSync(backupNotePath, "utf8")).toBe(
      "Do not lose my editor backup!\n",
    );
  });

  it("refuses to adopt a pre-existing manual same-name same-content directory in shared target when no recovery record exists", async () => {
    const legacyCopy = await seedLegacyCliSkill(
      "manual-same-content-target",
      "copy",
    );

    // 首次启动前用户手工在共享目录放置了同名且逐字节同内容的目录（无激活记录、无迁移恢复记录）
    fs.mkdirSync(sharedSkillsRoot, { recursive: true });
    fs.cpSync(legacyCopy.source, legacyCopy.target, { recursive: true });

    expect(() => upgradeSkillPlatformDataOnStartup(getDatabase())).toThrow(
      /conflict/i,
    );

    // 用户手工目录未被接管登记为受管项，旧目录保留，且不写迁移完成标记
    const sharedStatePath = path.join(
      sharedSkillsRoot,
      PLATFORM_ACTIVATION_STATE_FILE,
    );
    expect(fs.existsSync(sharedStatePath)).toBe(false);
    expect(fs.existsSync(legacyCopy.target)).toBe(true);
    expect(fs.existsSync(legacyCopy.source)).toBe(true);
    expect(
      getDatabase()
        .prepare("SELECT 1 FROM schema_migrations WHERE name = ?")
        .get(ANTIGRAVITY_CLI_SKILLS_MIGRATION),
    ).toBeNull();
  });
});
