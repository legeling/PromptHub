import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MAX_SKILL_PACKAGE_FILE_BYTES } from "@prompthub/shared/constants/skill-package";
import { encodeSkillFileSnapshot } from "@prompthub/shared/utils/skill-file-snapshot";

import { closeDatabase, initDatabase, SkillDB } from "../src/database";
import {
  configureRuntimePaths,
  getSkillsDir,
  resetRuntimePaths,
} from "../src/runtime-paths";
import { cloneSkillRepository } from "../src/skills/git-transport";
import { exportNpxSkillsLock } from "../src/skills/npx-skills-export";
import { computeNpxSkillPackageSha256 } from "../src/skills/npx-skills-fs";
import {
  importNpxSkills,
  NpxSkillsLockError,
  scanNpxSkills,
} from "../src/skills/npx-skills-import";
import { readSkillFileSnapshots } from "../src/skills/file-snapshot";

interface TestWorkspace {
  rootDir: string;
  userDataDir: string;
  homeDir: string;
  xdgStateDir: string;
  projectDir: string;
  externalDir: string;
  skillDb: SkillDB;
}

async function writeSkillPackageFiles(
  skillDir: string,
  name: string,
  description: string,
  extraFiles: Record<string, string> = {},
): Promise<void> {
  await fs.mkdir(skillDir, { recursive: true });
  const skillMd = [
    "---",
    `name: ${name}`,
    `description: ${description}`,
    "version: 1.0.0",
    "author: tester",
    "---",
    "",
    `# ${name}`,
    "",
    description,
  ].join("\n");
  await fs.writeFile(path.join(skillDir, "SKILL.md"), skillMd, "utf8");

  for (const [relativePath, content] of Object.entries(extraFiles)) {
    const fullPath = path.join(skillDir, ...relativePath.split("/"));
    await fs.mkdir(path.dirname(fullPath), { recursive: true });
    await fs.writeFile(fullPath, content, "utf8");
  }
}

describe("Core npx skills import and reverse export", () => {
  let workspace: TestWorkspace;

  beforeEach(async () => {
    const rawRootDir = await fs.mkdtemp(
      path.join(os.tmpdir(), "prompthub-npx-skills-"),
    );
    const rootDir = await fs.realpath(rawRootDir);
    const userDataDir = path.join(rootDir, "user-data");
    const homeDir = path.join(rootDir, "home");
    const xdgStateDir = path.join(rootDir, "xdg-state");
    const projectDir = path.join(rootDir, "project");
    const externalDir = path.join(rootDir, "external");

    await fs.mkdir(userDataDir, { recursive: true });
    await fs.mkdir(homeDir, { recursive: true });
    await fs.mkdir(xdgStateDir, { recursive: true });
    await fs.mkdir(projectDir, { recursive: true });
    await fs.mkdir(externalDir, { recursive: true });

    configureRuntimePaths({
      userDataPath: userDataDir,
      appDataPath: userDataDir,
      exePath: process.execPath,
      isPackaged: false,
      platform: process.platform,
    });

    const db = initDatabase();
    workspace = {
      rootDir,
      userDataDir,
      homeDir,
      xdgStateDir,
      projectDir,
      externalDir,
      skillDb: new SkillDB(db),
    };
  });

  afterEach(async () => {
    closeDatabase();
    resetRuntimePaths();
    await fs.rm(workspace.rootDir, {
      recursive: true,
      force: true,
    });
  });

  it("discovers global v2 and project v1 lockfiles, copies full packages into managed storage, and leaves source directories untouched", async () => {
    const globalAgentsDir = path.join(workspace.homeDir, ".agents");
    const globalSkillDir = path.join(globalAgentsDir, "skills", "global-helper");
    await writeSkillPackageFiles(
      globalSkillDir,
      "global-helper",
      "Global helper skill",
      {
        "scripts/run.sh": "#!/bin/sh\necho ok\n",
        "references/guide.md": "Guide body",
      },
    );

    await fs.writeFile(
      path.join(globalAgentsDir, ".skill-lock.json"),
      JSON.stringify({
        version: 2,
        skills: {
          "global-helper": {
            source: "vercel-labs/agent-skills",
            sourceType: "github",
            sourceUrl: "https://github.com/vercel-labs/agent-skills.git",
            skillPath: "skills/global-helper/SKILL.md",
            skillFolderHash: "1".repeat(64),
            installedAt: "2026-12-01T00:00:00.000Z",
          },
        },
      }),
      "utf8",
    );

    const projectSkillDir = path.join(
      workspace.projectDir,
      ".agents",
      "skills",
      "project-helper",
    );
    await writeSkillPackageFiles(
      projectSkillDir,
      "project-helper",
      "Project helper skill",
      {
        "templates/prompt.txt": "Hello {{name}}",
      },
    );
    await fs.writeFile(
      path.join(workspace.projectDir, "skills-lock.json"),
      JSON.stringify({
        version: 1,
        skills: {
          "project-helper": {
            source: "acme/project-skills",
            sourceType: "github",
            computedHash: "2".repeat(64),
          },
        },
      }),
      "utf8",
    );

    const originalGlobalContent = await fs.readFile(
      path.join(globalSkillDir, "SKILL.md"),
      "utf8",
    );

    const scanResult = await scanNpxSkills(
      workspace.skillDb,
      {
        projectDir: workspace.projectDir,
        includeGlobal: true,
      },
      {
        env: {
          homeDir: workspace.homeDir,
          xdgStateHome: workspace.xdgStateDir,
        },
      },
    );

    expect(scanResult.summary.total).toBe(2);
    expect(scanResult.summary.localCount).toBe(2);
    expect(scanResult.summary.newCount).toBe(2);

    const importResult = await importNpxSkills(
      workspace.skillDb,
      {
        projectDir: workspace.projectDir,
        includeGlobal: true,
      },
      {
        env: {
          homeDir: workspace.homeDir,
          xdgStateHome: workspace.xdgStateDir,
        },
      },
    );

    expect(importResult.summary.imported).toBe(2);
    expect(importResult.summary.failed).toBe(0);

    const importedGlobal = workspace.skillDb.getByName("global-helper");
    expect(importedGlobal).not.toBeNull();
    expect(importedGlobal?.source_url).toBe(
      "https://github.com/vercel-labs/agent-skills.git",
    );
    expect(importedGlobal?.source_directory).toBe("skills/global-helper");
    expect(importedGlobal?.local_repo_path).toBeDefined();
    expect(
      path.resolve(importedGlobal!.local_repo_path!).startsWith(
        path.resolve(getSkillsDir()),
      ),
    ).toBe(true);
    expect(path.resolve(importedGlobal!.local_repo_path!)).not.toBe(
      path.resolve(globalSkillDir),
    );

    const managedFiles = await readSkillFileSnapshots(
      importedGlobal!.local_repo_path!,
    );
    expect(managedFiles.map((file) => file.relativePath)).toEqual([
      "references/guide.md",
      "scripts/run.sh",
      "SKILL.md",
    ]);

    // 删除受管 Skill 绝不能破坏用户原始 ~/.agents/skills 目录
    workspace.skillDb.delete(importedGlobal!.id);
    const sourceAfterDelete = await fs.readFile(
      path.join(globalSkillDir, "SKILL.md"),
      "utf8",
    );
    expect(sourceAfterDelete).toBe(originalGlobalContent);
  });

  it("supports skip, overwrite (with version history), and rename conflict strategies plus unchanged detection", async () => {
    const lockDir = path.join(workspace.projectDir, "conflict-case");
    const skillDir = path.join(lockDir, ".agents", "skills", "code-review");
    await writeSkillPackageFiles(skillDir, "code-review", "Version one", {
      "notes.txt": "v1",
    });

    const lockPath = path.join(lockDir, "skills-lock.json");
    await fs.writeFile(
      lockPath,
      JSON.stringify({
        version: 1,
        skills: {
          "code-review": {
            source: "acme/review-skills",
            sourceType: "github",
          },
        },
      }),
      "utf8",
    );

    const firstImport = await importNpxSkills(workspace.skillDb, {
      lockPath,
      includeGlobal: false,
    });
    expect(firstImport.summary.imported).toBe(1);

    const unchangedScan = await scanNpxSkills(workspace.skillDb, {
      lockPath,
      includeGlobal: false,
    });
    expect(unchangedScan.entries[0]?.conflictStatus).toBe("unchanged");

    // 修改源目录内容以构造真实冲突
    await writeSkillPackageFiles(skillDir, "code-review", "Version two", {
      "notes.txt": "v2",
    });
    const conflictScan = await scanNpxSkills(workspace.skillDb, {
      lockPath,
      includeGlobal: false,
    });
    expect(conflictScan.entries[0]?.conflictStatus).toBe("conflict");

    // 1) skip 策略：保持原版本不变
    const skipResult = await importNpxSkills(workspace.skillDb, {
      lockPath,
      includeGlobal: false,
      strategy: "skip",
    });
    expect(skipResult.summary.skipped).toBe(1);
    expect(workspace.skillDb.getByName("code-review")?.description).toBe(
      "Version one",
    );

    // 2) rename 策略：生成不冲突新名且原 Skill 保持不变
    const renameResult = await importNpxSkills(workspace.skillDb, {
      lockPath,
      includeGlobal: false,
      strategy: "rename",
    });
    expect(renameResult.summary.renamed).toBe(1);
    expect(renameResult.items[0]?.finalName).toBe("code-review-2");
    const renamedSkill = workspace.skillDb.getByName("code-review-2");
    expect(renamedSkill).not.toBeNull();
    expect(renamedSkill?.content).toContain("name: code-review-2");

    // 3) overwrite 策略：覆盖原 Skill 并保留版本历史
    const existingBeforeOverwrite = workspace.skillDb.getByName("code-review")!;
    const versionsBefore = workspace.skillDb.getVersions(
      existingBeforeOverwrite.id,
    );
    const overwriteResult = await importNpxSkills(workspace.skillDb, {
      lockPath,
      includeGlobal: false,
      strategy: "overwrite",
    });
    expect(overwriteResult.summary.overwritten).toBe(1);
    const updatedSkill = workspace.skillDb.getByName("code-review")!;
    expect(updatedSkill.description).toBe("Version two");
    const versionsAfter = workspace.skillDb.getVersions(updatedSkill.id);
    expect(versionsAfter.length).toBe(versionsBefore.length + 1);
  });

  it("blocks path traversal, symlink escape, disallowed protocols, credential URLs, and malformed lockfiles", async () => {
    const malformedLock = path.join(workspace.projectDir, "broken-lock.json");
    await fs.writeFile(malformedLock, "{ invalid json", "utf8");
    await expect(
      scanNpxSkills(workspace.skillDb, {
        lockPath: malformedLock,
        includeGlobal: false,
      }),
    ).rejects.toBeInstanceOf(NpxSkillsLockError);

    // 软链锁文件拦截
    const realLock = path.join(workspace.externalDir, "real-lock.json");
    await fs.writeFile(
      realLock,
      JSON.stringify({ version: 1, skills: {} }),
      "utf8",
    );
    const symlinkLock = path.join(workspace.projectDir, "symlink-lock.json");
    await fs.symlink(realLock, symlinkLock);
    await expect(
      scanNpxSkills(workspace.skillDb, {
        lockPath: symlinkLock,
        includeGlobal: false,
      }),
    ).rejects.toBeInstanceOf(NpxSkillsLockError);

    // 软链技能目录逃逸 + 非法协议 + 内嵌凭据 + 路径穿越条目
    const attackDir = path.join(workspace.projectDir, "attack");
    const skillsRoot = path.join(attackDir, ".agents", "skills");
    await fs.mkdir(skillsRoot, { recursive: true });
    const outsideSkill = path.join(workspace.externalDir, "outside-secret");
    await writeSkillPackageFiles(
      outsideSkill,
      "outside-secret",
      "Secret outside dir",
    );
    await fs.symlink(outsideSkill, path.join(skillsRoot, "symlink-escape"));

    // 包内部嵌套文件软链逃逸
    const innerSymlinkSkill = path.join(skillsRoot, "inner-symlink");
    await writeSkillPackageFiles(
      innerSymlinkSkill,
      "inner-symlink",
      "Contains symlinked file",
    );
    const outsideSecretFile = path.join(workspace.externalDir, "secret.txt");
    await fs.writeFile(outsideSecretFile, "TOP_SECRET", "utf8");
    await fs.symlink(
      outsideSecretFile,
      path.join(innerSymlinkSkill, "leaked.txt"),
    );

    const attackLockPath = path.join(attackDir, "skills-lock.json");
    await fs.writeFile(
      attackLockPath,
      JSON.stringify({
        version: 2,
        skills: {
          "symlink-escape": {
            source: "local",
            sourceType: "local",
          },
          "inner-symlink": {
            source: "local",
            sourceType: "local",
          },
          "../dir-escape": {
            source: "acme/repo",
            sourceType: "github",
          },
          "js-proto": {
            sourceType: "git",
            sourceUrl: "javascript:alert(1)",
          },
          "file-proto": {
            sourceType: "git",
            sourceUrl: "file:///etc/passwd",
          },
          "cred-leak": {
            sourceType: "git",
            sourceUrl: "https://user:token123@github.com/acme/repo.git",
          },
        },
      }),
      "utf8",
    );

    const scanResult = await scanNpxSkills(workspace.skillDb, {
      lockPath: attackLockPath,
      includeGlobal: false,
    });
    expect(scanResult.summary.total).toBe(6);
    expect(scanResult.summary.invalidCount).toBe(6);
    for (const entry of scanResult.entries) {
      expect(entry.availability).toBe("invalid");
      expect(entry.error).toBeTruthy();
    }

    const importResult = await importNpxSkills(workspace.skillDb, {
      lockPath: attackLockPath,
      includeGlobal: false,
      includeRemote: true,
    });
    expect(importResult.summary.failed).toBe(6);
    expect(importResult.summary.imported).toBe(0);
    expect(workspace.skillDb.getAll().length).toBe(0);
  });

  it("skips remote-only skills by default and fetches them safely when includeRemote is enabled", async () => {
    const lockPath = path.join(workspace.projectDir, "remote-lock.json");
    await fs.writeFile(
      lockPath,
      JSON.stringify({
        version: 2,
        skills: {
          "remote-skill": {
            source: "acme/remote-skills",
            sourceType: "github",
            sourceUrl: "https://github.com/acme/remote-skills.git",
            skillPath: "skills/remote-skill/SKILL.md",
          },
        },
      }),
      "utf8",
    );

    const defaultImport = await importNpxSkills(workspace.skillDb, {
      lockPath,
      includeGlobal: false,
    });
    expect(defaultImport.summary.skipped).toBe(1);
    expect(workspace.skillDb.getAll().length).toBe(0);

    const remoteImport = await importNpxSkills(
      workspace.skillDb,
      {
        lockPath,
        includeGlobal: false,
        includeRemote: true,
      },
      {
        gitCloneImpl: async (_url, destination) => {
          const targetDir = path.join(destination, "skills", "remote-skill");
          await writeSkillPackageFiles(
            targetDir,
            "remote-skill",
            "Fetched from remote git",
            {
              "README.md": "Remote readme",
            },
          );
        },
      },
    );

    expect(remoteImport.summary.imported).toBe(1);
    const saved = workspace.skillDb.getByName("remote-skill");
    expect(saved).not.toBeNull();
    expect(saved?.source_url).toBe("https://github.com/acme/remote-skills.git");
    expect(saved?.source_directory).toBe("skills/remote-skill");
    expect(saved?.source_binding_state).toBe("bound");
  });

  it("exports skills-lock.json with deterministic SHA-256 (excluding .git/managed metadata), strips secrets/local paths, and roundtrips cleanly", async () => {
    // 1) 导入一个远端来源 Skill 与一个本地自建 Skill
    const seedDir = path.join(workspace.projectDir, "seed");
    const remoteLocalDir = path.join(seedDir, ".agents", "skills", "remote-backed");
    await writeSkillPackageFiles(
      remoteLocalDir,
      "remote-backed",
      "Remote backed skill",
      {
        "assets/data.json": '{"ok":true}\n',
      },
    );
    const localOnlyDir = path.join(seedDir, ".agents", "skills", "custom-local");
    await writeSkillPackageFiles(
      localOnlyDir,
      "custom-local",
      "Custom local skill",
      {
        "guide.md": "Local guide",
      },
    );
    const seedLock = path.join(seedDir, "skills-lock.json");
    await fs.writeFile(
      seedLock,
      JSON.stringify({
        version: 1,
        skills: {
          "remote-backed": {
            source: "acme/skills-pack",
            sourceType: "github",
            sourceUrl: "https://github.com/acme/skills-pack.git",
            skillPath: "skills/remote-backed/SKILL.md",
          },
          "custom-local": {
            source: "custom-local",
            sourceType: "local",
          },
        },
      }),
      "utf8",
    );

    const imported = await importNpxSkills(workspace.skillDb, {
      lockPath: seedLock,
      includeGlobal: false,
    });
    expect(imported.summary.imported).toBe(2);

    // 给受管包写入 .prompthub 托管元数据，验证 computedHash 排除它且保持一致
    const localSkill = workspace.skillDb.getByName("custom-local")!;
    const expectedFiles = await readSkillFileSnapshots(
      localSkill.local_repo_path!,
    );
    const expectedHash = computeNpxSkillPackageSha256(expectedFiles);
    await fs.mkdir(path.join(localSkill.local_repo_path!, ".prompthub"), {
      recursive: true,
    });
    await fs.writeFile(
      path.join(localSkill.local_repo_path!, ".prompthub", "meta.json"),
      '{"internal":true}',
      "utf8",
    );

    // 插入一个带本机绝对路径/内嵌凭据的 Skill，验证反向导出绝不泄露
    workspace.skillDb.create({
      name: "secret-guard",
      description: "Must not leak credentials",
      protocol_type: "skill",
      is_favorite: false,
      content: "---\nname: secret-guard\n---\nHello",
      instructions: "---\nname: secret-guard\n---\nHello",
      source_url: "https://user:super-secret-token@github.com/org/private.git",
    });

    const outPath = path.join(workspace.projectDir, "exported-skills-lock.json");
    const exported = await exportNpxSkillsLock(workspace.skillDb, {
      outputPath: outPath,
    });

    expect(exported.exportedCount).toBe(3);
    expect(exported.outputPath).toBe(outPath);
    expect(exported.json).not.toContain("super-secret-token");
    expect(exported.json).not.toContain(workspace.rootDir);

    expect(exported.document.skills["remote-backed"]).toMatchObject({
      source: "acme/skills-pack",
      sourceType: "github",
      sourceUrl: "https://github.com/acme/skills-pack.git",
      skillPath: "skills/remote-backed/SKILL.md",
    });
    expect(exported.document.skills["custom-local"]).toMatchObject({
      source: "custom-local",
      sourceType: "local",
      computedHash: expectedHash,
    });
    expect(exported.document.skills["custom-local"].sourceUrl).toBeUndefined();
    expect(exported.document.skills["secret-guard"].sourceType).toBe("local");
    expect(exported.document.skills["secret-guard"].sourceUrl).toBeUndefined();

    // 目标文件已存在且未传 overwrite 时默认拒绝
    await expect(
      exportNpxSkillsLock(workspace.skillDb, {
        outputPath: outPath,
      }),
    ).rejects.toBeInstanceOf(NpxSkillsLockError);

    // 导出 -> 再扫描往返校验：相同物理包应准确识别为 unchanged
    const roundtripScan = await scanNpxSkills(workspace.skillDb, {
      lockPath: outPath,
      searchDirs: [path.join(seedDir, ".agents", "skills")],
      includeGlobal: false,
    });
    const roundtripLocal = roundtripScan.entries.find(
      (entry) => entry.name === "custom-local",
    );
    const roundtripRemote = roundtripScan.entries.find(
      (entry) => entry.name === "remote-backed",
    );
    expect(roundtripLocal?.conflictStatus).toBe("unchanged");
    expect(roundtripRemote?.conflictStatus).toBe("unchanged");
  });

  it("does not cross-overwrite sibling skills from the same repo when skillPath is omitted (P1-1)", async () => {
    const repoCaseDir = path.join(workspace.projectDir, "same-repo-no-path");
    await writeSkillPackageFiles(
      path.join(repoCaseDir, ".agents", "skills", "skill-one"),
      "skill-one",
      "First skill from mono repo",
    );
    await writeSkillPackageFiles(
      path.join(repoCaseDir, ".agents", "skills", "skill-two"),
      "skill-two",
      "Second skill from mono repo",
    );

    const lockPath = path.join(repoCaseDir, "skills-lock.json");
    await fs.writeFile(
      lockPath,
      JSON.stringify({
        version: 1,
        skills: {
          "skill-one": {
            source: "acme/shared-repo",
            sourceType: "github",
          },
          "skill-two": {
            source: "acme/shared-repo",
            sourceType: "github",
          },
        },
      }),
      "utf8",
    );

    const first = await importNpxSkills(workspace.skillDb, {
      lockPath,
      includeGlobal: false,
      skillNames: ["skill-one"],
    });
    expect(first.summary.imported).toBe(1);

    const second = await importNpxSkills(workspace.skillDb, {
      lockPath,
      includeGlobal: false,
      skillNames: ["skill-two"],
      strategy: "overwrite",
    });
    expect(second.summary.imported).toBe(1);
    expect(second.summary.overwritten).toBe(0);

    expect(workspace.skillDb.getByName("skill-one")?.description).toBe(
      "First skill from mono repo",
    );
    expect(workspace.skillDb.getByName("skill-two")?.description).toBe(
      "Second skill from mono repo",
    );
  });

  it("fails closed instead of dropping old attachments when overwriting an existing skill with an oversized file (P1-2)", async () => {
    const caseDir = path.join(workspace.projectDir, "oversized-overwrite");
    const skillDir = path.join(caseDir, ".agents", "skills", "heavy-skill");
    await writeSkillPackageFiles(skillDir, "heavy-skill", "Original v1");
    const lockPath = path.join(caseDir, "skills-lock.json");
    await fs.writeFile(
      lockPath,
      JSON.stringify({
        version: 1,
        skills: {
          "heavy-skill": {
            source: "heavy-skill",
            sourceType: "local",
          },
        },
      }),
      "utf8",
    );

    const initial = await importNpxSkills(workspace.skillDb, {
      lockPath,
      includeGlobal: false,
    });
    expect(initial.summary.imported).toBe(1);

    const existing = workspace.skillDb.getByName("heavy-skill")!;
    const versionsBefore = workspace.skillDb.getVersions(existing.id);
    const oversizedAttachment = path.join(
      existing.local_repo_path!,
      "huge-attachment.bin",
    );
    const oversizedAttachmentBytes = MAX_SKILL_PACKAGE_FILE_BYTES + 1;
    await fs.writeFile(oversizedAttachment, Buffer.alloc(0));
    await fs.truncate(oversizedAttachment, oversizedAttachmentBytes);

    // 修改源目录为 v2 后尝试覆写
    await writeSkillPackageFiles(skillDir, "heavy-skill", "Updated v2");
    const overwriteResult = await importNpxSkills(workspace.skillDb, {
      lockPath,
      includeGlobal: false,
      strategy: "overwrite",
    });

    expect(overwriteResult.summary.failed).toBe(1);
    expect(overwriteResult.summary.overwritten).toBe(0);
    expect(workspace.skillDb.getByName("heavy-skill")?.description).toBe(
      "Original v1",
    );
    expect(workspace.skillDb.getVersions(existing.id).length).toBe(
      versionsBefore.length,
    );
    const attachmentStat = await fs.stat(oversizedAttachment);
    expect(attachmentStat.size).toBe(oversizedAttachmentBytes);
  });

  it("treats explicit empty filter arrays as empty selections rather than full import or export (P1-3)", async () => {
    const caseDir = path.join(workspace.projectDir, "empty-filter");
    await writeSkillPackageFiles(
      path.join(caseDir, ".agents", "skills", "sample-skill"),
      "sample-skill",
      "Sample skill",
    );
    const lockPath = path.join(caseDir, "skills-lock.json");
    await fs.writeFile(
      lockPath,
      JSON.stringify({
        version: 1,
        skills: {
          "sample-skill": {
            source: "sample-skill",
            sourceType: "local",
          },
        },
      }),
      "utf8",
    );

    const emptyImport = await importNpxSkills(workspace.skillDb, {
      lockPath,
      includeGlobal: false,
      skillNames: [],
    });
    expect(emptyImport.summary.total).toBe(0);
    expect(workspace.skillDb.getAll().length).toBe(0);

    await importNpxSkills(workspace.skillDb, {
      lockPath,
      includeGlobal: false,
    });
    expect(workspace.skillDb.getAll().length).toBe(1);

    const emptyExportByNames = await exportNpxSkillsLock(workspace.skillDb, {
      skillNames: [],
    });
    expect(emptyExportByNames.exportedCount).toBe(0);
    expect(emptyExportByNames.document.skills).toEqual({});

    const emptyExportByIds = await exportNpxSkillsLock(workspace.skillDb, {
      skillIds: [],
    });
    expect(emptyExportByIds.exportedCount).toBe(0);
    expect(emptyExportByIds.document.skills).toEqual({});
  });

  it("keeps project lockfile isolated from global dirs, passes commit SHA to remote checkout, and enforces computedHash (P1-4)", async () => {
    // 全局装有同名不同内容的包，但项目目录未装
    const globalSkillDir = path.join(
      workspace.homeDir,
      ".agents",
      "skills",
      "scoped-skill",
    );
    await writeSkillPackageFiles(
      globalSkillDir,
      "scoped-skill",
      "Global unrelated content",
    );

    const expectedSkillMd = [
      "---",
      "name: scoped-skill",
      "description: Verified remote package",
      "version: 1.0.0",
      "author: tester",
      "---",
      "",
      "# scoped-skill",
      "",
      "Verified remote package",
    ].join("\n");
    const expectedHash = computeNpxSkillPackageSha256([
      encodeSkillFileSnapshot("SKILL.md", Buffer.from(expectedSkillMd, "utf8")),
    ]);

    const projectLockPath = path.join(workspace.projectDir, "skills-lock.json");
    await fs.writeFile(
      projectLockPath,
      JSON.stringify({
        version: 2,
        skills: {
          "scoped-skill": {
            source: "acme/project-skills",
            sourceType: "github",
            sourceUrl: "https://github.com/acme/project-skills.git",
            skillPath: "skills/scoped-skill/SKILL.md",
            commit: "a1b2c3d4e5f6",
            computedHash: expectedHash,
          },
        },
      }),
      "utf8",
    );

    const scanResult = await scanNpxSkills(
      workspace.skillDb,
      {
        projectDir: workspace.projectDir,
        includeGlobal: false,
      },
      {
        env: {
          homeDir: workspace.homeDir,
          xdgStateHome: workspace.xdgStateDir,
        },
      },
    );
    expect(scanResult.entries[0]?.availability).toBe("remote-only");
    expect(scanResult.entries[0]?.localDirPath).toBeUndefined();

    // 哈希不匹配必须 fail-closed 拒绝入库
    let receivedRefMismatch: string | undefined;
    const tamperedImport = await importNpxSkills(
      workspace.skillDb,
      {
        projectDir: workspace.projectDir,
        includeGlobal: false,
        includeRemote: true,
      },
      {
        env: {
          homeDir: workspace.homeDir,
          xdgStateHome: workspace.xdgStateDir,
        },
        gitCloneImpl: async (_url, destination, branch) => {
          receivedRefMismatch = branch;
          await writeSkillPackageFiles(
            path.join(destination, "skills", "scoped-skill"),
            "scoped-skill",
            "Tampered remote payload",
          );
        },
      },
    );
    expect(receivedRefMismatch).toBe("a1b2c3d4e5f6");
    expect(tamperedImport.summary.failed).toBe(1);
    expect(tamperedImport.items[0]?.error).toBe(
      'Remote skill package hash mismatch for "scoped-skill"',
    );
    expect(tamperedImport.items[0]?.error).not.toContain(expectedHash);
    expect(workspace.skillDb.getByName("scoped-skill")).toBeNull();

    // 哈希一致且传入 commit SHA 时正常入库
    let receivedRefMatch: string | undefined;
    const validImport = await importNpxSkills(
      workspace.skillDb,
      {
        projectDir: workspace.projectDir,
        includeGlobal: false,
        includeRemote: true,
      },
      {
        env: {
          homeDir: workspace.homeDir,
          xdgStateHome: workspace.xdgStateDir,
        },
        gitCloneImpl: async (_url, destination, branch) => {
          receivedRefMatch = branch;
          await writeSkillPackageFiles(
            path.join(destination, "skills", "scoped-skill"),
            "scoped-skill",
            "Verified remote package",
          );
        },
      },
    );
    expect(receivedRefMatch).toBe("a1b2c3d4e5f6");
    expect(validImport.summary.imported).toBe(1);
    expect(workspace.skillDb.getByName("scoped-skill")?.description).toBe(
      "Verified remote package",
    );
  });

  it("computes SHA-256 matching upstream vercel-labs/skills v1 localeCompare vector without NUL separators and excludes node_modules/.git/.prompthub (P1-5 & P1-2)", () => {
    const skillMdBytes = Buffer.from("---\nname: vec\n---\nHello\n", "utf8");
    const aBytes = Buffer.from("alpha\n", "utf8");
    const betaBytes = Buffer.from("beta\n", "utf8");
    const zBytes = Buffer.from("zeta\n", "utf8");
    const snapshots = [
      encodeSkillFileSnapshot("z.txt", zBytes),
      encodeSkillFileSnapshot("SKILL.md", skillMdBytes),
      encodeSkillFileSnapshot("Beta.txt", betaBytes),
      encodeSkillFileSnapshot("a.txt", aBytes),
      encodeSkillFileSnapshot(".git/HEAD", Buffer.from("ref: refs/heads/main\n")),
      encodeSkillFileSnapshot("node_modules/pkg/index.js", Buffer.from("bad")),
      encodeSkillFileSnapshot(".prompthub/meta.json", Buffer.from("{}")),
    ];

    const entries: Array<{ path: string; bytes: Buffer }> = [
      { path: "z.txt", bytes: zBytes },
      { path: "SKILL.md", bytes: skillMdBytes },
      { path: "Beta.txt", bytes: betaBytes },
      { path: "a.txt", bytes: aBytes },
    ];
    const localeOrdered = entries
      .slice()
      .sort((left, right) => left.path.localeCompare(right.path));
    const localeHash = crypto.createHash("sha256");
    for (const item of localeOrdered) {
      localeHash.update(item.path, "utf8");
      localeHash.update(item.bytes);
    }
    const expectedUpstreamHash = localeHash.digest("hex");

    const codePointOrdered = entries.slice().sort((left, right) => {
      if (left.path < right.path) {
        return -1;
      }
      if (left.path > right.path) {
        return 1;
      }
      return 0;
    });
    const codePointHash = crypto.createHash("sha256");
    for (const item of codePointOrdered) {
      codePointHash.update(item.path, "utf8");
      codePointHash.update(item.bytes);
    }
    const asciiOrderedDigest = codePointHash.digest("hex");

    const actual = computeNpxSkillPackageSha256(snapshots);
    expect(actual).toBe(expectedUpstreamHash);
    expect(actual).not.toBe(asciiOrderedDigest);
  });

  it("prioritizes commit > ref > branch on remote checkout, maps ref to sourceBranch when branch is omitted, and rejects malformed computedHash without echo", async () => {
    const rawInvalidHash = "NOT_A_VALID_SHA256_SECRET_TOKEN";
    const lockPath = path.join(workspace.projectDir, "ref-priority-lock.json");
    await fs.writeFile(
      lockPath,
      JSON.stringify({
        version: 2,
        skills: {
          "ref-only-skill": {
            source: "acme/skills",
            sourceType: "github",
            ref: "v2.0.0",
          },
          "ref-beats-branch": {
            source: "acme/skills",
            sourceType: "github",
            branch: "main",
            ref: "release/v3",
          },
          "commit-beats-ref": {
            source: "acme/skills",
            sourceType: "github",
            branch: "main",
            ref: "release/v3",
            commit: "0123456789abcdef0123456789abcdef01234567",
          },
          "bad-hash-skill": {
            source: "acme/skills",
            sourceType: "github",
            computedHash: rawInvalidHash,
          },
        },
      }),
      "utf8",
    );

    const scanResult = await scanNpxSkills(workspace.skillDb, {
      lockPath,
      includeGlobal: false,
    });
    const byKey = new Map(scanResult.entries.map((item) => [item.key, item]));
    expect(byKey.get("ref-only-skill")?.sourceBranch).toBe("v2.0.0");
    expect(byKey.get("ref-only-skill")?.ref).toBe("v2.0.0");
    expect(byKey.get("ref-beats-branch")?.sourceBranch).toBe("release/v3");
    expect(byKey.get("ref-beats-branch")?.ref).toBe("release/v3");
    expect(byKey.get("bad-hash-skill")?.availability).toBe("invalid");
    expect(byKey.get("bad-hash-skill")?.computedHash).toBeUndefined();
    expect(
      JSON.stringify(scanResult).toLowerCase().includes(rawInvalidHash.toLowerCase()),
    ).toBe(false);

    const receivedRefs = new Map<string, string | undefined>();
    const importResult = await importNpxSkills(
      workspace.skillDb,
      {
        lockPath,
        includeGlobal: false,
        includeRemote: true,
        skillNames: ["ref-only-skill", "ref-beats-branch", "commit-beats-ref"],
      },
      {
        gitCloneImpl: async (_url, destination, branch) => {
          let targetName = "ref-only-skill";
          if (branch === "release/v3") {
            targetName = "ref-beats-branch";
          } else if (branch === "0123456789abcdef0123456789abcdef01234567") {
            targetName = "commit-beats-ref";
          }
          receivedRefs.set(targetName, branch);
          await writeSkillPackageFiles(
            destination,
            targetName,
            `Remote ${targetName}`,
          );
        },
      },
    );

    expect(importResult.summary.imported).toBe(3);
    expect(receivedRefs.get("ref-only-skill")).toBe("v2.0.0");
    expect(receivedRefs.get("ref-beats-branch")).toBe("release/v3");
    expect(receivedRefs.get("commit-beats-ref")).toBe(
      "0123456789abcdef0123456789abcdef01234567",
    );
    expect(workspace.skillDb.getByName("ref-only-skill")?.source_branch).toBe(
      "v2.0.0",
    );
    expect(workspace.skillDb.getByName("ref-beats-branch")?.source_branch).toBe(
      "release/v3",
    );
    expect(workspace.skillDb.getByName("commit-beats-ref")?.source_branch).toBe(
      "0123456789abcdef0123456789abcdef01234567",
    );
  });

  it("roundtrips commit+branch:main and ref:release-v1+branch:main through import -> export -> fresh DB re-import against a real Git repository", async () => {
    const repoDir = path.join(workspace.externalDir, "real-roundtrip-repo");
    await fs.mkdir(repoDir, { recursive: true });
    const git = (...args: string[]): string =>
      execFileSync("git", ["-C", repoDir, ...args], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      }).trim();

    git("init", "--initial-branch=main");
    git("config", "user.name", "Fixture");
    git("config", "user.email", "fixture@example.invalid");
    git("config", "core.autocrlf", "false");
    git("config", "core.hooksPath", path.join(repoDir, ".git", "empty-hooks"));
    await fs.writeFile(path.join(repoDir, ".gitattributes"), "* -text\n");

    const commitSkillDir = path.join(repoDir, "skills", "commit-pinned");
    const refSkillDir = path.join(repoDir, "skills", "ref-pinned");
    await writeSkillPackageFiles(
      commitSkillDir,
      "commit-pinned",
      "Pinned historical commit v1",
    );
    await writeSkillPackageFiles(
      refSkillDir,
      "ref-pinned",
      "Base before release-v1",
    );
    git("add", ".");
    git("-c", "commit.gpgsign=false", "commit", "-m", "v1 historical commit");
    const historicalCommitSha = git("rev-parse", "HEAD");
    const commitV1Files = await readSkillFileSnapshots(commitSkillDir);
    const commitV1Hash = computeNpxSkillPackageSha256(commitV1Files);

    git("checkout", "-b", "release-v1");
    await writeSkillPackageFiles(
      refSkillDir,
      "ref-pinned",
      "Pinned release-v1 branch payload",
    );
    git("add", ".");
    git("-c", "commit.gpgsign=false", "commit", "-m", "release-v1 branch");
    const releaseV1Files = await readSkillFileSnapshots(refSkillDir);
    const releaseV1Hash = computeNpxSkillPackageSha256(releaseV1Files);

    git("checkout", "main");
    await writeSkillPackageFiles(
      commitSkillDir,
      "commit-pinned",
      "Newer main content that must NOT be selected",
    );
    await writeSkillPackageFiles(
      refSkillDir,
      "ref-pinned",
      "Newer main content that must NOT be selected",
    );
    git("add", ".");
    git("-c", "commit.gpgsign=false", "commit", "-m", "advance main");

    const localRepoFileUrl = pathToFileURL(repoDir).href;
    const realGitCloneThroughFixture: typeof cloneSkillRepository = async (
      _repoUrl,
      destination,
      branch,
      directory,
    ) => {
      await cloneSkillRepository(
        localRepoFileUrl,
        destination,
        branch,
        directory,
        () => undefined,
      );
    };

    const initialLockPath = path.join(
      workspace.projectDir,
      "initial-roundtrip-lock.json",
    );
    await fs.writeFile(
      initialLockPath,
      JSON.stringify({
        version: 2,
        skills: {
          "commit-pinned": {
            source: "acme/roundtrip-skills",
            sourceType: "github",
            sourceUrl: "https://github.com/acme/roundtrip-skills.git",
            skillPath: "skills/commit-pinned/SKILL.md",
            branch: "main",
            commit: historicalCommitSha,
            computedHash: commitV1Hash,
          },
          "ref-pinned": {
            source: "acme/roundtrip-skills",
            sourceType: "github",
            sourceUrl: "https://github.com/acme/roundtrip-skills.git",
            skillPath: "skills/ref-pinned/SKILL.md",
            branch: "main",
            ref: "release-v1",
            computedHash: releaseV1Hash,
          },
        },
      }),
      "utf8",
    );

    const firstImport = await importNpxSkills(
      workspace.skillDb,
      {
        lockPath: initialLockPath,
        includeGlobal: false,
        includeRemote: true,
      },
      {
        gitCloneImpl: realGitCloneThroughFixture,
      },
    );
    expect(firstImport.summary.imported).toBe(2);
    expect(firstImport.summary.failed).toBe(0);
    expect(workspace.skillDb.getByName("commit-pinned")?.description).toBe(
      "Pinned historical commit v1",
    );
    expect(workspace.skillDb.getByName("ref-pinned")?.description).toBe(
      "Pinned release-v1 branch payload",
    );

    const exportedLockPath = path.join(
      workspace.projectDir,
      "exported-roundtrip-lock.json",
    );
    const exported = await exportNpxSkillsLock(workspace.skillDb, {
      outputPath: exportedLockPath,
    });
    expect(exported.exportedCount).toBe(2);
    expect(exported.document.skills["commit-pinned"]?.commit).toBe(
      historicalCommitSha,
    );
    expect(exported.document.skills["commit-pinned"]?.branch).toBeUndefined();
    expect(exported.document.skills["commit-pinned"]?.computedHash).toBe(
      commitV1Hash,
    );
    expect(exported.document.skills["ref-pinned"]?.branch).toBe("release-v1");
    expect(exported.document.skills["ref-pinned"]?.commit).toBeUndefined();
    expect(exported.document.skills["ref-pinned"]?.computedHash).toBe(
      releaseV1Hash,
    );

    // 清空至全新空库，直接用导出的 skills-lock.json 经真实 Git 回导并校验摘要完全匹配
    closeDatabase();
    resetRuntimePaths();
    const freshUserDataDir = path.join(workspace.rootDir, "fresh-user-data");
    await fs.mkdir(freshUserDataDir, { recursive: true });
    configureRuntimePaths({
      userDataPath: freshUserDataDir,
      appDataPath: freshUserDataDir,
      exePath: process.execPath,
      isPackaged: false,
      platform: process.platform,
    });
    const freshDb = initDatabase();
    workspace.skillDb = new SkillDB(freshDb);

    const reimportResult = await importNpxSkills(
      workspace.skillDb,
      {
        lockPath: exportedLockPath,
        includeGlobal: false,
        includeRemote: true,
      },
      {
        gitCloneImpl: realGitCloneThroughFixture,
      },
    );
    expect(reimportResult.summary.imported).toBe(2);
    expect(reimportResult.summary.failed).toBe(0);
    expect(workspace.skillDb.getByName("commit-pinned")?.description).toBe(
      "Pinned historical commit v1",
    );
    expect(workspace.skillDb.getByName("ref-pinned")?.description).toBe(
      "Pinned release-v1 branch payload",
    );
  }, 30_000);

  it.skipIf(process.platform === "win32")(
    "allows direct export into /tmp/<file> on macOS/POSIX while still blocking user symlink directories",
    async () => {
      workspace.skillDb.create({
        name: "tmp-export-demo",
        description: "Direct tmp export demo",
        protocol_type: "skill",
        is_favorite: false,
        content: "---\nname: tmp-export-demo\n---\nBody",
        instructions: "---\nname: tmp-export-demo\n---\nBody",
        source_url: "https://github.com/acme/repo.git",
      });

      const directTmpFile = `/tmp/prompthub-npx-export-${crypto.randomUUID()}.json`;
      const tmpUserSymlinkDir = `/tmp/prompthub-npx-link-${crypto.randomUUID()}`;
      try {
        const exported = await exportNpxSkillsLock(workspace.skillDb, {
          outputPath: directTmpFile,
        });
        expect(exported.outputPath).toBe(path.resolve(directTmpFile));
        const written = await fs.readFile(directTmpFile, "utf8");
        expect(written).toContain('"tmp-export-demo"');

        await fs.symlink(workspace.externalDir, tmpUserSymlinkDir);
        await expect(
          exportNpxSkillsLock(workspace.skillDb, {
            outputPath: path.join(tmpUserSymlinkDir, "skills-lock.json"),
          }),
        ).rejects.toBeInstanceOf(NpxSkillsLockError);
      } finally {
        await fs.rm(directTmpFile, { force: true }).catch(() => undefined);
        await fs.rm(tmpUserSymlinkDir, { force: true }).catch(() => undefined);
      }
    },
  );

  it("drops unsafe source_branch on export and blocks ancestor symlinks without pre-creating directories (P1-6 & P1-7)", async () => {
    workspace.skillDb.create({
      name: "branch-dirty",
      description: "Dirty branch guard",
      protocol_type: "skill",
      is_favorite: false,
      content: "---\nname: branch-dirty\n---\nBody",
      instructions: "---\nname: branch-dirty\n---\nBody",
      source_url: "https://github.com/acme/repo.git",
      source_branch: "/etc/passwd",
    });
    workspace.skillDb.create({
      name: "branch-clean",
      description: "Clean branch",
      protocol_type: "skill",
      is_favorite: false,
      content: "---\nname: branch-clean\n---\nBody",
      instructions: "---\nname: branch-clean\n---\nBody",
      source_url: "https://github.com/acme/repo.git",
      source_branch: "release/v1.2",
    });

    const exported = await exportNpxSkillsLock(workspace.skillDb);
    expect(exported.document.skills["branch-dirty"]?.branch).toBeUndefined();
    expect(exported.document.skills["branch-clean"]?.branch).toBe(
      "release/v1.2",
    );

    // 导出目标位于软链祖先下的不存在深层子目录：必须在 mkdir 前即拒绝，绝不在外部目录建目录
    const symlinkAncestor = path.join(workspace.projectDir, "linked-ancestor");
    await fs.symlink(workspace.externalDir, symlinkAncestor);
    const nestedOutput = path.join(
      symlinkAncestor,
      "should-not-create",
      "deep",
      "skills-lock.json",
    );

    await expect(
      exportNpxSkillsLock(workspace.skillDb, {
        outputPath: nestedOutput,
      }),
    ).rejects.toBeInstanceOf(NpxSkillsLockError);

    const leakedDirExists = await fs
      .access(path.join(workspace.externalDir, "should-not-create"))
      .then(() => true)
      .catch(() => false);
    expect(leakedDirExists).toBe(false);

    // 扫描显式 lockPath 位于软链祖先下时同样拦截
    const realSubdir = path.join(workspace.externalDir, "real-lock-dir");
    await fs.mkdir(realSubdir, { recursive: true });
    await fs.writeFile(
      path.join(realSubdir, "skills-lock.json"),
      JSON.stringify({ version: 1, skills: {} }),
      "utf8",
    );
    await expect(
      scanNpxSkills(workspace.skillDb, {
        lockPath: path.join(symlinkAncestor, "real-lock-dir", "skills-lock.json"),
        includeGlobal: false,
      }),
    ).rejects.toBeInstanceOf(NpxSkillsLockError);
  });

  it("filters precisely by entryIds across duplicate-named entries in global and project lockfiles without expanding selection", async () => {
    const globalAgentsDir = path.join(workspace.homeDir, ".agents");
    const globalDemoDir = path.join(globalAgentsDir, "skills", "demo");
    await writeSkillPackageFiles(globalDemoDir, "demo", "Global lock demo");
    await fs.writeFile(
      path.join(globalAgentsDir, ".skill-lock.json"),
      JSON.stringify({
        version: 2,
        skills: {
          demo: {
            source: "acme/global-demo",
            sourceType: "github",
          },
        },
      }),
      "utf8",
    );

    const projectDemoDir = path.join(
      workspace.projectDir,
      ".agents",
      "skills",
      "demo",
    );
    await writeSkillPackageFiles(projectDemoDir, "demo", "Project lock demo");
    await fs.writeFile(
      path.join(workspace.projectDir, "skills-lock.json"),
      JSON.stringify({
        version: 1,
        skills: {
          demo: {
            source: "acme/project-demo",
            sourceType: "github",
          },
        },
      }),
      "utf8",
    );

    const envDeps = {
      env: {
        homeDir: workspace.homeDir,
        xdgStateHome: workspace.xdgStateDir,
      },
    };

    const scanResult = await scanNpxSkills(
      workspace.skillDb,
      {
        projectDir: workspace.projectDir,
        includeGlobal: true,
      },
      envDeps,
    );
    expect(scanResult.entries.length).toBe(2);
    const projectEntry = scanResult.entries.find(
      (entry) => entry.scope === "project",
    );
    const globalEntry = scanResult.entries.find(
      (entry) => entry.scope === "global",
    );
    expect(projectEntry).toBeDefined();
    expect(globalEntry).toBeDefined();
    expect(projectEntry!.entryId).not.toBe(globalEntry!.entryId);

    // 显式空数组 entryIds: [] 必须返回 0 项，绝不退化为全量导入
    const emptyResult = await importNpxSkills(
      workspace.skillDb,
      {
        projectDir: workspace.projectDir,
        includeGlobal: true,
        entryIds: [],
        strategy: "rename",
      },
      envDeps,
    );
    expect(emptyResult.items.length).toBe(0);
    expect(emptyResult.summary.total).toBe(0);
    expect(workspace.skillDb.getAll().length).toBe(0);

    // 仅选择项目锁的 demo（strategy: rename）绝不扩大导入全局锁中的同名 demo
    const selectedImport = await importNpxSkills(
      workspace.skillDb,
      {
        projectDir: workspace.projectDir,
        includeGlobal: true,
        entryIds: [projectEntry!.entryId],
        strategy: "rename",
      },
      envDeps,
    );
    expect(selectedImport.summary.total).toBe(1);
    expect(selectedImport.summary.imported).toBe(1);
    expect(selectedImport.summary.renamed).toBe(0);
    expect(selectedImport.items[0]?.entryId).toBe(projectEntry!.entryId);
    expect(workspace.skillDb.getAll().length).toBe(1);
    expect(workspace.skillDb.getByName("demo")?.description).toBe(
      "Project lock demo",
    );
    expect(workspace.skillDb.getByName("demo-2")).toBeNull();

    // 再以 strategy: rename 仅选中全局锁那 1 条，精准生成 demo-2 且不重导项目锁条目
    const secondSelectedImport = await importNpxSkills(
      workspace.skillDb,
      {
        projectDir: workspace.projectDir,
        includeGlobal: true,
        entryIds: [globalEntry!.entryId],
        skillNames: ["demo"],
        strategy: "rename",
      },
      envDeps,
    );
    expect(secondSelectedImport.summary.total).toBe(1);
    expect(secondSelectedImport.summary.renamed).toBe(1);
    expect(secondSelectedImport.items[0]?.entryId).toBe(globalEntry!.entryId);
    expect(secondSelectedImport.items[0]?.finalName).toBe("demo-2");
    expect(workspace.skillDb.getByName("demo-2")?.description).toBe(
      "Global lock demo",
    );
    expect(workspace.skillDb.getByName("demo-3")).toBeNull();
  });
});
