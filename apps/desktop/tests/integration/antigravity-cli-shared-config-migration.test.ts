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
import { ANTIGRAVITY_CLI_SKILLS_MIGRATION } from "../../src/main/services/migrations/antigravity-cli-skills-v1";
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
});
