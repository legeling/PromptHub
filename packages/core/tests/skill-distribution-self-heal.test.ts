import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  SKILL_PLATFORMS,
  type SkillPlatform,
} from "@prompthub/shared/constants/platforms";
import {
  cleanupSkillDangling,
  configureRuntimePaths,
  ensureProjectGitExclude,
  inspectSkillDanglingStatus,
  removeProjectGitExclude,
  resetRuntimePaths,
  resolveGitInfoExcludePath,
  resolveSkillSameNameConflict,
} from "../src";
import { createSkillPlatformService } from "../src/skills/platform-service";
import { SkillPlatformError } from "../src/skills/platform-error";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function runGit(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function getTestPlatform(id: string): SkillPlatform {
  const found = SKILL_PLATFORMS.find((item) => item.id === id);
  if (found === undefined) {
    throw new Error(`Missing test platform: ${id}`);
  }
  return found;
}

afterEach(() => {
  resetRuntimePaths();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Skill 项目级 .git/info/exclude 零 Git 污染", () => {
  it("写入与清理受管排除块时保持 git status 洁净且保留用户手工条目", async () => {
    const repoDir = createTempDir("prompthub-git-exclude-");
    runGit(repoDir, ["init"]);
    const excludePath = path.join(repoDir, ".git", "info", "exclude");
    fs.mkdirSync(path.dirname(excludePath), { recursive: true });
    fs.writeFileSync(excludePath, "# custom user ignore\n*.local-notes\n", "utf8");

    const skillDir = path.join(repoDir, ".agents", "skills", "code-reviewer");
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(path.join(skillDir, "SKILL.md"), "# Code Reviewer\n", "utf8");

    const firstResult = await ensureProjectGitExclude(repoDir, skillDir);
    expect(firstResult.updated).toBe(true);
    expect(firstResult.pattern).toBe("/.agents/skills/code-reviewer");

    // 幂等重复写入不产生重复条目
    const secondResult = await ensureProjectGitExclude(repoDir, skillDir);
    expect(secondResult.updated).toBe(false);

    // 验证 git status 零污染且不触碰 .gitignore
    expect(fs.existsSync(path.join(repoDir, ".gitignore"))).toBe(false);
    expect(runGit(repoDir, ["status", "--porcelain"])).toBe("");

    const contentAfterAdd = fs.readFileSync(excludePath, "utf8");
    expect(contentAfterAdd).toContain("*.local-notes");
    expect(contentAfterAdd).toContain("# >>> PromptHub managed skills");
    expect(contentAfterAdd).toContain("/.agents/skills/code-reviewer");

    // 卸载时干净移除受管区块并完整保留用户条目
    const removeResult = await removeProjectGitExclude(repoDir, skillDir);
    expect(removeResult.updated).toBe(true);
    const contentAfterRemove = fs.readFileSync(excludePath, "utf8");
    expect(contentAfterRemove).toContain("*.local-notes");
    expect(contentAfterRemove).not.toContain("# >>> PromptHub managed skills");
    expect(contentAfterRemove).not.toContain("/.agents/skills/code-reviewer");
  });

  it("支持 Git worktree (.git 文件指针 + commondir) 解析共享 info/exclude", async () => {
    const baseDir = createTempDir("prompthub-git-worktree-");
    const mainRepo = path.join(baseDir, "main");
    const worktreeRepo = path.join(baseDir, "wt");
    fs.mkdirSync(mainRepo, { recursive: true });
    runGit(mainRepo, ["init"]);
    runGit(mainRepo, ["config", "user.email", "test@example.com"]);
    runGit(mainRepo, ["config", "user.name", "Test User"]);
    fs.writeFileSync(path.join(mainRepo, "README.md"), "# Main\n", "utf8");
    runGit(mainRepo, ["add", "README.md"]);
    runGit(mainRepo, ["commit", "-m", "init"]);
    runGit(mainRepo, ["worktree", "add", worktreeRepo, "-b", "wt-branch"]);

    const resolvedExclude = await resolveGitInfoExcludePath(worktreeRepo);
    expect(resolvedExclude).not.toBeNull();
    expect(fs.realpathSync(path.dirname(resolvedExclude as string))).toBe(
      fs.realpathSync(path.join(mainRepo, ".git", "info")),
    );

    const skillDir = path.join(worktreeRepo, ".agents", "skills", "wt-skill");
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(path.join(skillDir, "SKILL.md"), "# Worktree Skill\n", "utf8");

    await ensureProjectGitExclude(worktreeRepo, skillDir);
    expect(runGit(worktreeRepo, ["status", "--porcelain"])).toBe("");
  });
});

describe("Skill 外部同名冲突双向裁决与外部删源断链自愈", () => {
  it("识别外部非托管同名 Skill 对比摘要，并支持保留原件或先备份再替换为库版", async () => {
    const rootDir = createTempDir("prompthub-skill-conflict-");
    configureRuntimePaths({ userDataPath: path.join(rootDir, "user-data") });
    const skillsRepoDir = path.join(rootDir, "managed-skills");
    const platformRootDir = path.join(rootDir, "agent-claude");
    const platformSkillsDir = path.join(platformRootDir, "skills");
    const backupsDir = path.join(rootDir, "backups");
    const platform = getTestPlatform("claude");

    const librarySkillDir = path.join(skillsRepoDir, "writer-pro");
    fs.mkdirSync(librarySkillDir, { recursive: true });
    fs.writeFileSync(
      path.join(librarySkillDir, "SKILL.md"),
      "# Writer Pro (Library Edition)\nManaged by PromptHub.\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(librarySkillDir, "guide.md"),
      "Extra reference\n",
      "utf8",
    );

    const externalAgentSkillDir = path.join(platformSkillsDir, "writer-pro");
    fs.mkdirSync(externalAgentSkillDir, { recursive: true });
    fs.writeFileSync(
      path.join(externalAgentSkillDir, "SKILL.md"),
      "# Writer Pro (Agent Original)\nUser hand-crafted instructions.\n",
      "utf8",
    );

    const platformService = createSkillPlatformService({
      getSupportedPlatforms: () => [platform],
      getPlatformSkillsDir: () => platformSkillsDir,
      getPlatformRootDir: () => platformRootDir,
      saveContentToLocalRepo: async () => librarySkillDir,
      getSkillsDirAccessor: () => skillsRepoDir,
      initSkillsDir: async () => {
        fs.mkdirSync(skillsRepoDir, { recursive: true });
      },
    });

    const skillIdentity = {
      id: "skill-writer-1",
      name: "writer-pro",
      local_repo_path: librarySkillDir,
    };

    const details =
      await platformService.getSkillMdInstallStatusDetailsForSkill(
        skillIdentity,
      );
    expect(details.claude.installed).toBe(false);
    expect(details.claude.contentState).toBe("conflict");
    expect(details.claude.sameNameConflict).toBeDefined();
    expect(details.claude.sameNameConflict?.agentVariant.fileCount).toBe(1);
    expect(details.claude.sameNameConflict?.agentVariant.excerpt).toContain(
      "Agent Original",
    );
    expect(details.claude.sameNameConflict?.libraryVariant.fileCount).toBe(2);
    expect(details.claude.sameNameConflict?.libraryVariant.excerpt).toContain(
      "Library Edition",
    );

    // 裁决 1: keep_agent 必须原封不动保留 Agent 原件
    const keepResult = await resolveSkillSameNameConflict({
      skill: skillIdentity,
      platform,
      platformSkillsDir,
      backupsDir,
      decision: "keep_agent",
      installLibrarySkill: async () => {
        await platformService.installSkillMdForSkill(
          skillIdentity,
          "# Writer Pro (Library Edition)\n",
          platform.id,
          librarySkillDir,
        );
      },
    });
    expect(keepResult.decision).toBe("keep_agent");
    expect(
      fs.readFileSync(path.join(externalAgentSkillDir, "SKILL.md"), "utf8"),
    ).toContain("Agent Original");

    // 裁决 2: use_library 必须先完整备份原件再替换为库版
    const useLibraryResult = await resolveSkillSameNameConflict({
      skill: skillIdentity,
      platform,
      platformSkillsDir,
      backupsDir,
      decision: "use_library",
      installLibrarySkill: async () => {
        await platformService.installSkillMdForSkill(
          skillIdentity,
          "# Writer Pro (Library Edition)\n",
          platform.id,
          librarySkillDir,
        );
      },
    });
    expect(useLibraryResult.decision).toBe("use_library");
    expect(useLibraryResult.backupPath).toBeDefined();
    expect(
      fs.readFileSync(
        path.join(useLibraryResult.backupPath as string, "SKILL.md"),
        "utf8",
      ),
    ).toContain("Agent Original");
    expect(
      fs.readFileSync(path.join(externalAgentSkillDir, "SKILL.md"), "utf8"),
    ).toContain("Library Edition");

    const afterDetails =
      await platformService.getSkillMdInstallStatusDetailsForSkill(
        skillIdentity,
      );
    expect(afterDetails.claude.installed).toBe(true);
    expect(afterDetails.claude.sameNameConflict).toBeUndefined();
  });

  it("外部删除源目录后识别 Dangling 断链、阻断继续分发并支持一键清理断链", async () => {
    const rootDir = createTempDir("prompthub-skill-dangling-");
    configureRuntimePaths({ userDataPath: path.join(rootDir, "user-data") });
    const skillsRepoDir = path.join(rootDir, "managed-skills");
    const platformRootDir = path.join(rootDir, "agent-codex");
    const platformSkillsDir = path.join(platformRootDir, "skills");
    const platform = getTestPlatform("codex");

    const sourceDir = path.join(skillsRepoDir, "dangling-demo");
    fs.mkdirSync(sourceDir, { recursive: true });
    fs.writeFileSync(path.join(sourceDir, "SKILL.md"), "# Dangling Demo\n", "utf8");

    const platformService = createSkillPlatformService({
      getSupportedPlatforms: () => [platform],
      getPlatformSkillsDir: () => platformSkillsDir,
      getPlatformRootDir: () => platformRootDir,
      saveContentToLocalRepo: async () => sourceDir,
      getSkillsDirAccessor: () => skillsRepoDir,
      initSkillsDir: async () => {
        fs.mkdirSync(skillsRepoDir, { recursive: true });
      },
    });

    const skillIdentity = {
      id: "skill-dangling-1",
      name: "dangling-demo",
      local_repo_path: sourceDir,
    };

    await platformService.installSkillMdSymlinkForSkill(
      skillIdentity,
      "# Dangling Demo\n",
      platform.id,
      sourceDir,
    );

    // 模拟外部删源
    fs.rmSync(sourceDir, { recursive: true, force: true });

    const details =
      await platformService.getSkillMdInstallStatusDetailsForSkill(
        skillIdentity,
      );
    expect(details.codex.installed).toBe(false);
    expect(details.codex.dangling).toBe(true);
    expect(details.codex.danglingReason).toBe("broken-symlink");

    // 断链态下阻断继续分发
    let blockedError: unknown = null;
    try {
      await platformService.installSkillMdForSkill(
        skillIdentity,
        "# Dangling Demo\n",
        platform.id,
        sourceDir,
      );
    } catch (error: unknown) {
      blockedError = error;
    }
    expect(blockedError).toBeInstanceOf(SkillPlatformError);
    expect((blockedError as SkillPlatformError).code).toBe("source-dangling");

    const danglingStatus = await inspectSkillDanglingStatus({
      skill: skillIdentity,
      platforms: [platform],
      getPlatformSkillsDir: () => platformSkillsDir,
    });
    expect(danglingStatus.isDangling).toBe(true);
    expect(danglingStatus.sourceMissing).toBe(true);
    expect(danglingStatus.danglingTargets).toHaveLength(1);

    let clearedFlag = false;
    const cleanupResult = await cleanupSkillDangling({
      skill: skillIdentity,
      platforms: [platform],
      getPlatformSkillsDir: () => platformSkillsDir,
      clearOrphanedSourcePath: () => {
        clearedFlag = true;
      },
    });
    expect(cleanupResult.cleanedPlatformIds).toEqual(["codex"]);
    expect(cleanupResult.removedPaths).toEqual([
      path.join(platformSkillsDir, "dangling-demo"),
    ]);
    expect(cleanupResult.clearedOrphanedSource).toBe(true);
    expect(clearedFlag).toBe(true);
    expect(cleanupResult.remainingDanglingTargets).toEqual([]);
    expect(
      fs.existsSync(path.join(platformSkillsDir, "dangling-demo")),
    ).toBe(false);
  });
});
