/**
 * @vitest-environment node
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  configureRuntimePaths,
  resetRuntimePaths,
} from "../../../src/main/runtime-paths";
import {
  copyRepoByPathToDirectory,
  deleteLocalRepoFileByPath,
} from "../../../src/main/services/skill-installer-repo";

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

function createSkillSourceDir(rootDir: string, name: string): string {
  const sourceDir = path.join(rootDir, "managed-skills", name);
  fs.mkdirSync(sourceDir, { recursive: true });
  fs.writeFileSync(
    path.join(sourceDir, "SKILL.md"),
    `# ${name}\nDesktop project distribution test skill.\n`,
    "utf8",
  );
  return sourceDir;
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

describe("Desktop 项目级 Skill 分发 .git/info/exclude 零 Git 污染", () => {
  it("通过 copyRepoByPathToDirectory 分发到 Git 仓库后自动写入 .git/info/exclude，卸载时干净回收并保留用户规则", async () => {
    const rootDir = createTempDir("prompthub-desktop-project-git-");
    configureRuntimePaths({ userDataPath: path.join(rootDir, "user-data") });
    const sourceDir = createSkillSourceDir(rootDir, "sandbox-skill");

    const repoDir = path.join(rootDir, "sandbox-repo");
    fs.mkdirSync(repoDir, { recursive: true });
    runGit(repoDir, ["init"]);
    const excludePath = path.join(repoDir, ".git", "info", "exclude");
    fs.mkdirSync(path.dirname(excludePath), { recursive: true });
    fs.writeFileSync(excludePath, "# existing rule\n*.user-custom\n", "utf8");

    const targetRootDir = path.join(repoDir, ".agents", "skills");
    const installedPath = await copyRepoByPathToDirectory(
      sourceDir,
      "sandbox-skill",
      targetRootDir,
      { ifExists: "overwrite", mode: "copy" },
    );

    expect(fs.existsSync(path.join(installedPath, "SKILL.md"))).toBe(true);
    expect(fs.existsSync(path.join(repoDir, ".gitignore"))).toBe(false);
    expect(runGit(repoDir, ["status", "--short"])).toBe("");

    const excludeAfterInstall = fs.readFileSync(excludePath, "utf8");
    expect(excludeAfterInstall).toContain("*.user-custom");
    expect(excludeAfterInstall).toContain("# >>> PromptHub managed skills");
    expect(excludeAfterInstall).toContain("/.agents/skills/sandbox-skill");

    await deleteLocalRepoFileByPath(installedPath, ".");

    expect(fs.existsSync(installedPath)).toBe(false);
    const excludeAfterRemove = fs.readFileSync(excludePath, "utf8");
    expect(excludeAfterRemove).toContain("*.user-custom");
    expect(excludeAfterRemove).not.toContain("# >>> PromptHub managed skills");
    expect(excludeAfterRemove).not.toContain("/.agents/skills/sandbox-skill");
  });

  it("通过 symlink 模式分发并移除时同样维护与回收 .git/info/exclude", async () => {
    const rootDir = createTempDir("prompthub-desktop-project-symlink-");
    configureRuntimePaths({ userDataPath: path.join(rootDir, "user-data") });
    const sourceDir = createSkillSourceDir(rootDir, "linked-skill");

    const repoDir = path.join(rootDir, "symlink-repo");
    fs.mkdirSync(repoDir, { recursive: true });
    runGit(repoDir, ["init"]);
    const excludePath = path.join(repoDir, ".git", "info", "exclude");

    const installedPath = await copyRepoByPathToDirectory(
      sourceDir,
      "linked-skill",
      path.join(repoDir, ".claude", "skills"),
      { ifExists: "overwrite", mode: "symlink" },
    );

    expect(fs.lstatSync(installedPath).isSymbolicLink()).toBe(true);
    expect(runGit(repoDir, ["status", "--short"])).toBe("");
    expect(fs.readFileSync(excludePath, "utf8")).toContain(
      "/.claude/skills/linked-skill",
    );

    await deleteLocalRepoFileByPath(installedPath, ".");
    expect(fs.existsSync(installedPath)).toBe(false);
    expect(fs.readFileSync(excludePath, "utf8")).not.toContain(
      "/.claude/skills/linked-skill",
    );
  });

  it("分发到非 Git 目录时静默跳过，且不会因父目录软链逃逸污染无关仓库", async () => {
    const rootDir = createTempDir("prompthub-desktop-non-git-");
    configureRuntimePaths({ userDataPath: path.join(rootDir, "user-data") });
    const sourceDir = createSkillSourceDir(rootDir, "plain-skill");

    const plainProject = path.join(rootDir, "plain-dir");
    fs.mkdirSync(plainProject, { recursive: true });
    const installedPlain = await copyRepoByPathToDirectory(
      sourceDir,
      "plain-skill",
      path.join(plainProject, ".agents", "skills"),
    );
    expect(fs.existsSync(path.join(installedPlain, "SKILL.md"))).toBe(true);
    expect(fs.existsSync(path.join(plainProject, ".git"))).toBe(false);
    await deleteLocalRepoFileByPath(installedPlain, ".");
    expect(fs.existsSync(installedPlain)).toBe(false);

    // 软链逃逸防护：repoA/.agents/skills 指向外部非 Git 目录时，不写入 repoA 的 .git/info/exclude
    const repoA = path.join(rootDir, "repo-a");
    const outsideTarget = path.join(rootDir, "outside-skills");
    fs.mkdirSync(path.join(repoA, ".agents"), { recursive: true });
    fs.mkdirSync(outsideTarget, { recursive: true });
    runGit(repoA, ["init"]);
    fs.symlinkSync(outsideTarget, path.join(repoA, ".agents", "skills"), "dir");

    await copyRepoByPathToDirectory(
      sourceDir,
      "plain-skill",
      path.join(repoA, ".agents", "skills"),
    );
    const repoAExclude = path.join(repoA, ".git", "info", "exclude");
    const repoAExcludeContent = fs.readFileSync(repoAExclude, "utf8");
    expect(repoAExcludeContent).not.toContain("# >>> PromptHub managed skills");
  });
});
