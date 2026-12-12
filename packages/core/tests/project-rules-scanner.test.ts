import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { closeDatabase, initDatabase } from "@prompthub/db";
import { afterEach, describe, expect, it } from "vitest";

import { RuleDB } from "../src/database";
import {
  configureRuntimePaths,
  getRulesDir,
  resetRuntimePaths,
} from "../src/runtime-paths";
import { createRulesWorkspaceService } from "../src/rules-workspace";
import {
  CLAUDE_SCOPED_RULE_ID_PREFIX,
  CURSOR_SCOPED_RULE_ID_PREFIX,
} from "../src/scoped-rules-registry";

describe("project-level whitelist rules scanner and batch import (RULES-197)", () => {
  const tempRoots: string[] = [];

  afterEach(() => {
    closeDatabase();
    resetRuntimePaths();
    for (const rootDir of tempRoots.splice(0)) {
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });

  function createIsolatedWorkspace(namePrefix: string) {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), namePrefix));
    tempRoots.push(tempDir);

    const fakeHome = path.join(tempDir, "home");
    const dbPath = path.join(tempDir, "data", "prompthub.db");
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });

    configureRuntimePaths({ userDataPath: tempDir });
    const db = initDatabase(dbPath);

    const service = createRulesWorkspaceService({
      getRulesDir,
      createRuleDb: () => new RuleDB(db),
      getPlatformRootDir: (platform) => path.join(fakeHome, `.${platform.id}`),
      getPlatformGlobalRulePath: (platform) => {
        if (!platform.globalRuleFile) {
          return null;
        }
        return path.join(fakeHome, `.${platform.id}`, platform.globalRuleFile);
      },
    });

    return {
      tempDir,
      fakeHome,
      service,
    };
  }

  function writeProjectFile(
    projectRoot: string,
    relativePath: string,
    content: string | Buffer,
  ): string {
    const fullPath = path.join(projectRoot, ...relativePath.split("/"));
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, content);
    return fullPath;
  }

  it("scans all supported platforms recursively in deterministic order and excludes non-whitelist directories", async () => {
    const { tempDir, service } = createIsolatedWorkspace("ph-proj-scan-all-");
    const projectRoot = path.join(tempDir, "acme-repo");
    fs.mkdirSync(projectRoot, { recursive: true });

    // 全部白名单来源（含多层嵌套子目录）
    writeProjectFile(projectRoot, "CLAUDE.md", "# Claude root\n");
    writeProjectFile(
      projectRoot,
      ".claude/rules/backend/api.md",
      "# Claude backend api\n",
    );
    writeProjectFile(
      projectRoot,
      ".claude/rules/alpha.md",
      "# Claude alpha\n",
    );
    const cursorFrontmatter =
      "---\ndescription: React TS\nglobs: src/**/*.tsx\nalwaysApply: false\n---\nUse strict hooks.\n";
    writeProjectFile(
      projectRoot,
      ".cursor/rules/frontend/react.mdc",
      cursorFrontmatter,
    );
    const cursorPlainBody = "# Cursor plain scoped body\nNo frontmatter.\n";
    writeProjectFile(projectRoot, ".cursor/rules/plain.mdc", cursorPlainBody);
    writeProjectFile(projectRoot, ".cursorrules", "Legacy cursor rules\n");
    writeProjectFile(
      projectRoot,
      ".windsurf/rules/team/style.md",
      "# Windsurf style\n",
    );
    writeProjectFile(
      projectRoot,
      ".clinerules/security/auth.md",
      "# Cline auth\n",
    );
    writeProjectFile(
      projectRoot,
      ".kilocode/rules/core/lint.md",
      "# Kilo lint\n",
    );
    writeProjectFile(
      projectRoot,
      ".github/copilot-instructions.md",
      "# Copilot root\n",
    );
    writeProjectFile(
      projectRoot,
      ".github/instructions/api/rest.instructions.md",
      "# Copilot REST\n",
    );
    writeProjectFile(projectRoot, "AGENTS.md", "# Generic workspace AGENTS\n");

    // 必须明确排除的非白名单目录与扩展名
    writeProjectFile(projectRoot, "docs/rules/guide.md", "# Docs rules\n");
    writeProjectFile(projectRoot, "rules/local.md", "# Bare rules dir\n");
    writeProjectFile(
      projectRoot,
      "node_modules/pkg/AGENTS.md",
      "# Node modules\n",
    );
    writeProjectFile(projectRoot, ".git/CLAUDE.md", "# Git internal\n");
    writeProjectFile(projectRoot, ".roo/rules/roo.md", "# Roo unsupported\n");
    writeProjectFile(
      projectRoot,
      ".cursor/rules/readme.md",
      "# Wrong ext in cursor\n",
    );
    writeProjectFile(
      projectRoot,
      ".github/instructions/notes.md",
      "# Wrong ext in copilot instructions\n",
    );
    writeProjectFile(
      projectRoot,
      ".claude/rules/notes.txt",
      "Wrong ext in claude\n",
    );

    const scanResult = await service.scanProjectRules(projectRoot);
    expect(scanResult.projectRootPath).toBe(path.resolve(projectRoot));
    expect(
      scanResult.candidates.map((candidate) => ({
        platformId: candidate.platformId,
        relativePath: candidate.relativePath,
        format: candidate.format,
        status: candidate.status,
      })),
    ).toEqual([
      {
        platformId: "claude",
        relativePath: ".claude/rules/alpha.md",
        format: "md",
        status: "new",
      },
      {
        platformId: "claude",
        relativePath: ".claude/rules/backend/api.md",
        format: "md",
        status: "new",
      },
      {
        platformId: "claude",
        relativePath: "CLAUDE.md",
        format: "md",
        status: "new",
      },
      {
        platformId: "cursor",
        relativePath: ".cursor/rules/frontend/react.mdc",
        format: "mdc",
        status: "new",
      },
      {
        platformId: "cursor",
        relativePath: ".cursor/rules/plain.mdc",
        format: "mdc",
        status: "new",
      },
      {
        platformId: "cursor",
        relativePath: ".cursorrules",
        format: "cursorrules",
        status: "new",
      },
      {
        platformId: "windsurf",
        relativePath: ".windsurf/rules/team/style.md",
        format: "md",
        status: "new",
      },
      {
        platformId: "cline",
        relativePath: ".clinerules/security/auth.md",
        format: "md",
        status: "new",
      },
      {
        platformId: "kilo",
        relativePath: ".kilocode/rules/core/lint.md",
        format: "md",
        status: "new",
      },
      {
        platformId: "copilot",
        relativePath: ".github/copilot-instructions.md",
        format: "md",
        status: "new",
      },
      {
        platformId: "copilot",
        relativePath: ".github/instructions/api/rest.instructions.md",
        format: "instructions-md",
        status: "new",
      },
      {
        platformId: "workspace",
        relativePath: "AGENTS.md",
        format: "md",
        status: "new",
      },
    ]);

    // 显式尝试纳管非白名单路径必须被拒绝
    for (const disallowedPath of [
      "docs/rules/guide.md",
      "rules/local.md",
      "node_modules/pkg/AGENTS.md",
      ".git/CLAUDE.md",
      ".roo/rules/roo.md",
      ".cursor/rules/readme.md",
      ".github/instructions/notes.md",
    ]) {
      await expect(
        service.importScannedProjectRules({
          rootPath: projectRoot,
          relativePaths: [disallowedPath],
        }),
      ).rejects.toThrow(/whitelist|Invalid project rule relativePath/i);
    }

    // 批量纳管选中项（含去重重复传参）
    const importResult = await service.importScannedProjectRules({
      rootPath: projectRoot,
      projectName: "Acme Repo",
      relativePaths: [
        ".claude/rules/backend/api.md",
        ".claude/rules/backend/api.md",
        ".cursor/rules/frontend/react.mdc",
        ".cursor/rules/plain.mdc",
        ".cursorrules",
        ".github/instructions/api/rest.instructions.md",
        "AGENTS.md",
      ],
    });
    expect(importResult.imported).toHaveLength(6);
    expect(importResult.skipped).toEqual([]);

    const importedClaude = importResult.imported.find(
      (item) => item.name === ".claude/rules/backend/api.md",
    );
    const importedCursorFrontmatter = importResult.imported.find(
      (item) => item.name === ".cursor/rules/frontend/react.mdc",
    );
    const importedCursorPlain = importResult.imported.find(
      (item) => item.name === ".cursor/rules/plain.mdc",
    );
    const importedWorkspace = importResult.imported.find(
      (item) => item.name === "AGENTS.md",
    );
    expect(importedClaude).toMatchObject({
      platformId: "claude",
      platformName: "Acme Repo / Claude Code",
      projectRootPath: path.resolve(projectRoot),
      syncStatus: "synced",
    });
    expect(importedWorkspace).toMatchObject({
      platformId: "workspace",
      platformName: "Acme Repo",
      syncStatus: "synced",
    });

    // 验证纳管绝不改写磁盘原文件，且 Cursor 扫描纳管的 .mdc 在保存后也绝不注入 alwaysApply: true
    expect(
      fs.readFileSync(
        path.join(projectRoot, ".cursor", "rules", "plain.mdc"),
        "utf8",
      ),
    ).toBe(cursorPlainBody);
    expect(importedCursorPlain?.syncStatus).toBe("synced");
    if (!importedCursorPlain || !importedCursorFrontmatter || !importedClaude) {
      throw new Error("Expected imported project rules to exist");
    }
    const updatedCursorPlain = "# Cursor plain edited\nStill no frontmatter.\n";
    await service.saveRuleContent(importedCursorPlain.id, updatedCursorPlain);
    expect(
      fs.readFileSync(
        path.join(projectRoot, ".cursor", "rules", "plain.mdc"),
        "utf8",
      ),
    ).toBe(updatedCursorPlain);
    expect(
      fs.readFileSync(
        path.join(projectRoot, ".cursor", "rules", "plain.mdc"),
        "utf8",
      ),
    ).not.toContain("alwaysApply: true");

    // 重复纳管同路径自动去重跳过，再次扫描标为 already-managed
    const duplicateImport = await service.importScannedProjectRules({
      rootPath: projectRoot,
      relativePaths: [".claude/rules/backend/api.md", "CLAUDE.md"],
    });
    expect(duplicateImport.imported).toHaveLength(1);
    expect(duplicateImport.imported[0]?.name).toBe("CLAUDE.md");
    expect(duplicateImport.skipped).toEqual([
      {
        relativePath: ".claude/rules/backend/api.md",
        reason: "already-managed",
        ruleId: importedClaude.id,
      },
    ]);

    const rescanAfterImport = await service.scanProjectRules(projectRoot);
    const managedClaudeCandidate = rescanAfterImport.candidates.find(
      (item) => item.relativePath === ".claude/rules/backend/api.md",
    );
    expect(managedClaudeCandidate).toMatchObject({
      status: "already-managed",
      existingRuleId: importedClaude.id,
    });

    // 验证相对路径型项目规则完整通过备份导出与恢复
    const backupRecords = await service.exportRuleBackupRecords();
    const backedUpClaude = backupRecords.find(
      (item) => item.id === importedClaude.id,
    );
    expect(backedUpClaude?.name).toBe(".claude/rules/backend/api.md");
    expect(backedUpClaude?.platformId).toBe("claude");

    closeDatabase();
    const restoredWorkspace = createIsolatedWorkspace("ph-proj-restore-");
    await restoredWorkspace.service.importRuleBackupRecords(backupRecords);
    const restoredClaude = await restoredWorkspace.service.readRuleContent(
      importedClaude.id,
    );
    expect(restoredClaude.name).toBe(".claude/rules/backend/api.md");
    expect(restoredClaude.content).toBe("# Claude backend api\n");
  });

  it("recognizes .clinerules as a single regular file and handles delete/rename rescan without ghosts", async () => {
    const { tempDir, service } = createIsolatedWorkspace(
      "ph-proj-clinerules-rename-",
    );
    const projectRoot = path.join(tempDir, "single-cline-repo");
    fs.mkdirSync(projectRoot, { recursive: true });

    const clineFilePath = writeProjectFile(
      projectRoot,
      ".clinerules",
      "# Single file cline rules\n",
    );
    const claudeOldPath = writeProjectFile(
      projectRoot,
      ".claude/rules/backend/old.md",
      "# Old API rule\n",
    );

    const initialScan = await service.scanProjectRules(projectRoot);
    expect(
      initialScan.candidates.map((item) => ({
        platformId: item.platformId,
        relativePath: item.relativePath,
        format: item.format,
      })),
    ).toEqual([
      {
        platformId: "claude",
        relativePath: ".claude/rules/backend/old.md",
        format: "md",
      },
      {
        platformId: "cline",
        relativePath: ".clinerules",
        format: "md",
      },
    ]);

    const imported = await service.importScannedProjectRules({
      rootPath: projectRoot,
      relativePaths: [".clinerules", ".claude/rules/backend/old.md"],
    });
    expect(imported.imported).toHaveLength(2);
    const oldClaudeRule = imported.imported.find(
      (item) => item.name === ".claude/rules/backend/old.md",
    );
    const clineRule = imported.imported.find(
      (item) => item.name === ".clinerules",
    );
    if (!oldClaudeRule || !clineRule) {
      throw new Error("Expected imported rules");
    }

    // 删除 .clinerules 并将 old.md 改名为 new.md
    fs.rmSync(clineFilePath);
    const claudeNewPath = path.join(
      projectRoot,
      ".claude",
      "rules",
      "backend",
      "new.md",
    );
    fs.renameSync(claudeOldPath, claudeNewPath);

    // 刷新工作区列表：缺失记录保持 target-missing，可由既有清理接口移除
    const refreshed = await service.scanRuleDescriptors();
    expect(
      refreshed.find((item) => item.id === oldClaudeRule.id),
    ).toMatchObject({
      exists: false,
      syncStatus: "target-missing",
    });
    expect(refreshed.find((item) => item.id === clineRule.id)).toMatchObject({
      exists: false,
      syncStatus: "target-missing",
    });

    // 重新扫描项目：无幽灵残留，改名后的新路径以 new 暴露
    const rescan = await service.scanProjectRules(projectRoot);
    expect(rescan.candidates).toHaveLength(1);
    expect(rescan.candidates[0]).toMatchObject({
      relativePath: ".claude/rules/backend/new.md",
      platformId: "claude",
      status: "new",
    });

    // 清理缺失项目规则
    const cleaned = await service.removeMissingProjectRules([
      oldClaudeRule.id,
      clineRule.id,
    ]);
    expect(cleaned.removed.sort()).toEqual(
      [oldClaudeRule.id, clineRule.id].sort(),
    );
  });

  it("blocks symlinks, invalid UTF-8 bytes, and global-rule path collisions fail-closed", async () => {
    const { tempDir, fakeHome, service } =
      createIsolatedWorkspace("ph-proj-security-");
    const projectRoot = path.join(tempDir, "sec-repo");
    fs.mkdirSync(projectRoot, { recursive: true });

    // 1. 符号链接文件、符号链接子目录与符号链接 .clinerules 均在扫描时跳过，且直接纳管必抛错
    const outsideFile = path.join(tempDir, "outside.md");
    fs.writeFileSync(outsideFile, "OUTSIDE SECRET\n", "utf8");
    const outsideDir = path.join(tempDir, "outside-dir");
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(
      path.join(outsideDir, "escaped.mdc"),
      "OUTSIDE MDC\n",
      "utf8",
    );

    fs.mkdirSync(path.join(projectRoot, ".claude", "rules"), {
      recursive: true,
    });
    fs.mkdirSync(path.join(projectRoot, ".cursor", "rules"), {
      recursive: true,
    });
    fs.symlinkSync(
      outsideFile,
      path.join(projectRoot, ".claude", "rules", "link.md"),
    );
    fs.symlinkSync(
      outsideDir,
      path.join(projectRoot, ".cursor", "rules", "linked"),
    );
    fs.symlinkSync(outsideFile, path.join(projectRoot, ".clinerules"));

    const symScan = await service.scanProjectRules(projectRoot);
    expect(symScan.candidates).toEqual([]);

    await expect(
      service.importScannedProjectRules({
        rootPath: projectRoot,
        relativePaths: [".claude/rules/link.md"],
      }),
    ).rejects.toThrow(/symbolic link/i);
    await expect(
      service.importScannedProjectRules({
        rootPath: projectRoot,
        relativePaths: [".cursor/rules/linked/escaped.mdc"],
      }),
    ).rejects.toThrow(/symbolic link/i);
    await expect(
      service.importScannedProjectRules({
        rootPath: projectRoot,
        relativePaths: [".clinerules"],
      }),
    ).rejects.toThrow(/symbolic link/i);

    // 符号链接项目根本身必须被拒绝
    const symlinkProjectRoot = path.join(tempDir, "sec-repo-link");
    fs.symlinkSync(projectRoot, symlinkProjectRoot);
    await expect(
      service.scanProjectRules(symlinkProjectRoot),
    ).rejects.toThrow(/symbolic link/i);

    // 2. 非法 UTF-8 字节拒读（原子失败，不导入同批次任何规则，原文件逐字节不变）
    writeProjectFile(projectRoot, "CLAUDE.md", "# Valid Claude\n");
    const badBytes = Buffer.from([0x23, 0x20, 0x80, 0xff, 0xfe]);
    const badPath = writeProjectFile(
      projectRoot,
      ".windsurf/rules/broken.md",
      badBytes,
    );

    await expect(
      service.importScannedProjectRules({
        rootPath: projectRoot,
        relativePaths: ["CLAUDE.md", ".windsurf/rules/broken.md"],
      }),
    ).rejects.toThrow(/invalid UTF-8/i);
    expect(
      (await service.scanRuleDescriptors()).filter((item) =>
        item.id.startsWith("project:"),
      ),
    ).toEqual([]);
    expect(fs.readFileSync(badPath).equals(badBytes)).toBe(true);

    // 3. 当项目根即用户主目录导致候选与全局规则（含用户级多文件作用域规则）同路径时，标为 global-conflict 且拒绝重复纳管
    writeProjectFile(
      fakeHome,
      ".claude/rules/a.md",
      "# Global Claude scoped\n",
    );
    writeProjectFile(
      fakeHome,
      ".cursor/rules/prompthub.mdc",
      "# Global Cursor\n",
    );
    writeProjectFile(
      fakeHome,
      ".cursor/rules/team.mdc",
      "# Global Cursor scoped\n",
    );

    const homeScan = await service.scanProjectRules(fakeHome);
    const claudeScopedConflictId = `${CLAUDE_SCOPED_RULE_ID_PREFIX}${Buffer.from("a.md", "utf8").toString("base64url")}`;
    const cursorScopedConflictId = `${CURSOR_SCOPED_RULE_ID_PREFIX}${Buffer.from("team.mdc", "utf8").toString("base64url")}`;

    expect(
      homeScan.candidates.find(
        (item) => item.relativePath === ".claude/rules/a.md",
      ),
    ).toMatchObject({
      status: "global-conflict",
      conflictingGlobalRuleId: claudeScopedConflictId,
    });
    expect(
      homeScan.candidates.find(
        (item) => item.relativePath === ".cursor/rules/prompthub.mdc",
      ),
    ).toMatchObject({
      status: "global-conflict",
      conflictingGlobalRuleId: "cursor-global",
    });
    expect(
      homeScan.candidates.find(
        (item) => item.relativePath === ".cursor/rules/team.mdc",
      ),
    ).toMatchObject({
      status: "global-conflict",
      conflictingGlobalRuleId: cursorScopedConflictId,
    });

    await expect(
      service.importScannedProjectRules({
        rootPath: fakeHome,
        relativePaths: [".claude/rules/a.md"],
      }),
    ).rejects.toThrow(/conflicts with global rule/i);
    await expect(
      service.importScannedProjectRules({
        rootPath: fakeHome,
        relativePaths: [".cursor/rules/prompthub.mdc"],
      }),
    ).rejects.toThrow(/conflicts with global rule "cursor-global"/i);
  });

  it("deduplicates same-batch physical file aliases (case-variant on case-insensitive volumes and hard links) while keeping distinct files separate", async () => {
    const { tempDir, service } = createIsolatedWorkspace(
      "ph-proj-batch-dedup-",
    );
    const projectRoot = path.join(tempDir, "dedup-repo");
    fs.mkdirSync(projectRoot, { recursive: true });

    const teamPath = writeProjectFile(
      projectRoot,
      ".cursor/rules/Team.mdc",
      "---\ndescription: Team rule\nalwaysApply: false\n---\n# Team\n",
    );
    const otherPath = writeProjectFile(
      projectRoot,
      ".cursor/rules/other.mdc",
      "# Distinct rule\n",
    );
    expect(fs.existsSync(otherPath)).toBe(true);

    // 探测当前测试卷是否大小写不敏感
    const lowerTeamPath = path.join(projectRoot, ".cursor", "rules", "team.mdc");
    let isCaseInsensitiveVolume = false;
    try {
      const upperStat = fs.statSync(teamPath, { bigint: true });
      const lowerStat = fs.statSync(lowerTeamPath, { bigint: true });
      if (upperStat.dev === lowerStat.dev && upperStat.ino === lowerStat.ino) {
        isCaseInsensitiveVolume = true;
      }
    } catch {
      isCaseInsensitiveVolume = false;
    }

    if (isCaseInsensitiveVolume) {
      const caseBatchResult = await service.importScannedProjectRules({
        rootPath: projectRoot,
        projectName: "Dedup Repo",
        relativePaths: [
          ".cursor/rules/Team.mdc",
          ".cursor/rules/team.mdc",
          ".cursor/rules/other.mdc",
        ],
      });
      expect(caseBatchResult.imported).toHaveLength(2);
      expect(caseBatchResult.skipped).toEqual([
        {
          relativePath: ".cursor/rules/team.mdc",
          reason: "already-managed",
        },
      ]);

      const projectRules = (await service.scanRuleDescriptors()).filter(
        (item) => item.id.startsWith("project:"),
      );
      expect(projectRules).toHaveLength(2);
      const importedTeam = projectRules.find(
        (item) => item.name === ".cursor/rules/Team.mdc",
      );
      if (!importedTeam) {
        throw new Error("Expected imported Team.mdc rule");
      }
      const teamDetail = await service.readRuleContent(importedTeam.id);
      expect(teamDetail.versions).toHaveLength(1);
    } else {
      // 在大小写敏感卷上分别创建两个不同 inode 的文件，验证均可独立导入；同时用硬链接验证物理身份去重
      writeProjectFile(
        projectRoot,
        ".cursor/rules/team.mdc",
        "# Distinct lowercase team rule\n",
      );
      fs.linkSync(
        teamPath,
        path.join(projectRoot, ".cursor", "rules", "team-hardlink.mdc"),
      );
      const sensitiveBatchResult = await service.importScannedProjectRules({
        rootPath: projectRoot,
        projectName: "Dedup Repo",
        relativePaths: [
          ".cursor/rules/Team.mdc",
          ".cursor/rules/team.mdc",
          ".cursor/rules/team-hardlink.mdc",
        ],
      });
      expect(sensitiveBatchResult.imported).toHaveLength(2);
      expect(sensitiveBatchResult.skipped).toEqual([
        {
          relativePath: ".cursor/rules/team-hardlink.mdc",
          reason: "already-managed",
        },
      ]);
    }
  });
});
