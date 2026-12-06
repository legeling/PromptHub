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

  it("拒绝非法 .git 指针、错误 worktree 反向指针及符号链接形式的 info/exclude", async () => {
    const baseDir = createTempDir("prompthub-git-invalid-");

    // 1. .git 文件指向无关的非 Git 目录
    const fakeProject = path.join(baseDir, "fake-project");
    const unrelatedDir = path.join(baseDir, "unrelated");
    fs.mkdirSync(fakeProject, { recursive: true });
    fs.mkdirSync(unrelatedDir, { recursive: true });
    fs.writeFileSync(
      path.join(fakeProject, ".git"),
      `gitdir: ${unrelatedDir}\n`,
      "utf8",
    );
    expect(await resolveGitInfoExcludePath(fakeProject)).toBeNull();
    const fakeResult = await ensureProjectGitExclude(
      fakeProject,
      path.join(fakeProject, ".agents", "skills", "demo"),
    );
    expect(fakeResult.updated).toBe(false);
    expect(fs.existsSync(path.join(unrelatedDir, "info", "exclude"))).toBe(
      false,
    );

    // 2. worktree gitdir 反向指针指向另一个项目，必须拒绝
    const spoofProject = path.join(baseDir, "spoof-project");
    const otherProject = path.join(baseDir, "other-project");
    const realGitCommon = path.join(baseDir, "real-common");
    const realWorktreeGitDir = path.join(realGitCommon, "worktrees", "other");
    fs.mkdirSync(spoofProject, { recursive: true });
    fs.mkdirSync(otherProject, { recursive: true });
    fs.mkdirSync(path.join(realGitCommon, "objects"), { recursive: true });
    fs.mkdirSync(realWorktreeGitDir, { recursive: true });
    fs.writeFileSync(path.join(realGitCommon, "HEAD"), "ref: refs/heads/main\n", "utf8");
    fs.writeFileSync(path.join(realWorktreeGitDir, "HEAD"), "ref: refs/heads/wt\n", "utf8");
    fs.writeFileSync(path.join(realWorktreeGitDir, "commondir"), "../..\n", "utf8");
    fs.writeFileSync(
      path.join(realWorktreeGitDir, "gitdir"),
      `${path.join(otherProject, ".git")}\n`,
      "utf8",
    );
    fs.writeFileSync(
      path.join(spoofProject, ".git"),
      `gitdir: ${realWorktreeGitDir}\n`,
      "utf8",
    );
    expect(await resolveGitInfoExcludePath(spoofProject)).toBeNull();

    // 3. 真实仓库但 info/exclude 被替换为符号链接，写入必须拒绝
    const symlinkRepo = path.join(baseDir, "symlink-repo");
    fs.mkdirSync(symlinkRepo, { recursive: true });
    runGit(symlinkRepo, ["init"]);
    const sensitiveTarget = path.join(baseDir, "outside-file.txt");
    fs.writeFileSync(sensitiveTarget, "original-content\n", "utf8");
    const symlinkExclude = path.join(symlinkRepo, ".git", "info", "exclude");
    fs.rmSync(symlinkExclude, { force: true });
    fs.symlinkSync(sensitiveTarget, symlinkExclude);
    await expect(
      ensureProjectGitExclude(
        symlinkRepo,
        path.join(symlinkRepo, ".agents", "skills", "demo"),
      ),
    ).rejects.toThrow(/符号链接/u);
    expect(fs.readFileSync(sensitiveTarget, "utf8")).toBe("original-content\n");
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

  it("cleanupDangling 拒绝删除非本 Skill 悬空软链与普通文件", async () => {
    const rootDir = createTempDir("prompthub-skill-dangling-guard-");
    configureRuntimePaths({ userDataPath: path.join(rootDir, "user-data") });
    const platformSkillsDir = path.join(rootDir, "agent-claude", "skills");
    fs.mkdirSync(platformSkillsDir, { recursive: true });
    const platform = getTestPlatform("claude");

    // 场景 A: 外部同名悬空软链指向他人路径（无本 Skill 激活记录，也不指向本 Skill 源路径）
    const foreignBrokenLink = path.join(platformSkillsDir, "shared-name");
    fs.symlinkSync(
      path.join(rootDir, "someone-else-deleted-dir"),
      foreignBrokenLink,
    );

    const skillA = {
      id: "skill-a",
      name: "shared-name",
      local_repo_path: path.join(rootDir, "missing-skill-a-source"),
    };
    const cleanupA = await cleanupSkillDangling({
      skill: skillA,
      platforms: [platform],
      getPlatformSkillsDir: () => platformSkillsDir,
    });
    expect(cleanupA.removedPaths).toEqual([]);
    expect(fs.lstatSync(foreignBrokenLink).isSymbolicLink()).toBe(true);

    // 场景 B: 平台同名位置被替换为普通文件/目录时绝不误删
    fs.unlinkSync(foreignBrokenLink);
    fs.writeFileSync(foreignBrokenLink, "user-regular-file\n", "utf8");
    const cleanupB = await cleanupSkillDangling({
      skill: skillA,
      platforms: [platform],
      getPlatformSkillsDir: () => platformSkillsDir,
    });
    expect(cleanupB.removedPaths).toEqual([]);
    expect(fs.readFileSync(foreignBrokenLink, "utf8")).toBe(
      "user-regular-file\n",
    );
  });

  it("use_library 拒绝同路径自删，且在安装回调抛错时自动将备份原件恢复回原位", async () => {
    const rootDir = createTempDir("prompthub-skill-rollback-");
    configureRuntimePaths({ userDataPath: path.join(rootDir, "user-data") });
    const platformSkillsDir = path.join(rootDir, "agent-claude", "skills");
    const backupsDir = path.join(rootDir, "backups");
    const platform = getTestPlatform("claude");

    const agentSkillDir = path.join(platformSkillsDir, "rollback-demo");
    fs.mkdirSync(agentSkillDir, { recursive: true });
    fs.writeFileSync(
      path.join(agentSkillDir, "SKILL.md"),
      "# Agent Original Safe Content\n",
      "utf8",
    );

    // 场景 A: local_repo_path 与 targetDir 为同一路径时直接拒绝，原件不被删除
    await expect(
      resolveSkillSameNameConflict({
        skill: {
          id: "skill-same-path",
          name: "rollback-demo",
          local_repo_path: agentSkillDir,
        },
        platform,
        platformSkillsDir,
        backupsDir,
        decision: "use_library",
        installLibrarySkill: async () => undefined,
      }),
    ).rejects.toThrow(/同一位置/u);
    expect(
      fs.readFileSync(path.join(agentSkillDir, "SKILL.md"), "utf8"),
    ).toContain("Agent Original Safe Content");

    // 场景 B: 安装回调失败时自动从备份恢复原件回原位
    const separateLibraryDir = path.join(rootDir, "library-skills", "rollback-demo");
    fs.mkdirSync(separateLibraryDir, { recursive: true });
    fs.writeFileSync(
      path.join(separateLibraryDir, "SKILL.md"),
      "# Library Version\n",
      "utf8",
    );

    await expect(
      resolveSkillSameNameConflict({
        skill: {
          id: "skill-rollback",
          name: "rollback-demo",
          local_repo_path: separateLibraryDir,
        },
        platform,
        platformSkillsDir,
        backupsDir,
        decision: "use_library",
        installLibrarySkill: async () => {
          throw new Error("simulated install failure");
        },
      }),
    ).rejects.toThrow("simulated install failure");

    expect(
      fs.readFileSync(path.join(agentSkillDir, "SKILL.md"), "utf8"),
    ).toContain("Agent Original Safe Content");
  });
});
