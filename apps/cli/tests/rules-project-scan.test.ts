import fs from "node:fs";
import path from "node:path";

import { closeDatabase, resetRuntimePaths } from "@prompthub/core";
import { afterEach, describe, expect, it } from "vitest";

import {
  execCli,
  makeTempRoot,
  withDataDir,
  withTempHome,
} from "./helpers/cli-harness";

describe("RULES-197 CLI scan-project and import-project commands", () => {
  const roots: string[] = [];

  afterEach(() => {
    closeDatabase();
    resetRuntimePaths();
    for (const root of roots.splice(0)) {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("scans whitelisted project rules, imports selected and remaining --all rules, and rejects unsafe or disallowed inputs", async () => {
    const root = makeTempRoot(roots);
    await withTempHome(root, async (homeDir) => {
      const projectRoot = path.join(root, "demo-project");
      fs.mkdirSync(path.join(projectRoot, ".claude", "rules", "api"), {
        recursive: true,
      });
      fs.mkdirSync(path.join(projectRoot, ".cursor", "rules"), {
        recursive: true,
      });
      fs.mkdirSync(path.join(projectRoot, "docs", "rules"), {
        recursive: true,
      });

      const claudeRuleText = "# API Rules\nValidate inputs.\n";
      const cursorRuleText =
        "---\ndescription: Scoped TS\nglobs: src/**/*.ts\nalwaysApply: false\n---\nNo implicit any.\n";
      const agentsRuleText = "# Workspace AGENTS\n";

      fs.writeFileSync(
        path.join(projectRoot, ".claude", "rules", "api", "rest.md"),
        claudeRuleText,
        "utf8",
      );
      fs.writeFileSync(
        path.join(projectRoot, ".cursor", "rules", "ts.mdc"),
        cursorRuleText,
        "utf8",
      );
      fs.writeFileSync(
        path.join(projectRoot, "AGENTS.md"),
        agentsRuleText,
        "utf8",
      );
      fs.writeFileSync(
        path.join(projectRoot, "docs", "rules", "ignored.md"),
        "# Should be excluded\n",
        "utf8",
      );

      // 1. 扫描项目白名单目录（JSON 与 table 输出）
      const scanned = await execCli([
        ...withDataDir(root),
        "rules",
        "scan-project",
        "--root-path",
        projectRoot,
      ]);
      expect(scanned.exitCode).toBe(0);
      expect(scanned.json.projectRootPath).toBe(path.resolve(projectRoot));
      expect(
        scanned.json.candidates.map(
          (item: { relativePath: string; status: string }) => ({
            relativePath: item.relativePath,
            status: item.status,
          }),
        ),
      ).toEqual([
        {
          relativePath: ".claude/rules/api/rest.md",
          status: "new",
        },
        {
          relativePath: ".cursor/rules/ts.mdc",
          status: "new",
        },
        {
          relativePath: "AGENTS.md",
          status: "new",
        },
      ]);

      const tableScanned = await execCli([
        ...withDataDir(root),
        "--output",
        "table",
        "rules",
        "scan-project",
        "--root-path",
        projectRoot,
      ]);
      expect(tableScanned.exitCode).toBe(0);
      expect(tableScanned.stdout.join("\n")).toContain(
        ".claude/rules/api/rest.md",
      );

      // 2. 选中部分路径纳管
      const importedSelected = await execCli([
        ...withDataDir(root),
        "rules",
        "import-project",
        "--root-path",
        projectRoot,
        "--name",
        "Demo Repo",
        "--path",
        ".claude/rules/api/rest.md",
        "--path",
        ".cursor/rules/ts.mdc",
      ]);
      expect(importedSelected.exitCode).toBe(0);
      expect(importedSelected.json.imported).toHaveLength(2);
      expect(importedSelected.json.skipped).toEqual([]);

      // 3. --all 自动纳管剩余 new 候选并跳过 already-managed
      const importedRemaining = await execCli([
        ...withDataDir(root),
        "rules",
        "import-project",
        "--root-path",
        projectRoot,
        "--name",
        "Demo Repo",
        "--all",
      ]);
      expect(importedRemaining.exitCode).toBe(0);
      expect(importedRemaining.json.imported).toHaveLength(1);
      expect(importedRemaining.json.imported[0]?.name).toBe("AGENTS.md");
      expect(importedRemaining.json.skipped).toHaveLength(2);

      // 4. 关闭数据库重开后验证读回内容与原磁盘文件零改写
      closeDatabase();
      const cursorRuleId = importedSelected.json.imported.find(
        (item: { name: string }) => item.name === ".cursor/rules/ts.mdc",
      )?.id;
      expect(typeof cursorRuleId).toBe("string");

      const readBack = await execCli([
        ...withDataDir(root),
        "rules",
        "read",
        cursorRuleId,
      ]);
      expect(readBack.exitCode).toBe(0);
      expect(readBack.json.content).toBe(cursorRuleText);
      expect(readBack.json.syncStatus).toBe("synced");
      expect(
        fs.readFileSync(
          path.join(projectRoot, ".cursor", "rules", "ts.mdc"),
          "utf8",
        ),
      ).toBe(cursorRuleText);

      // 5. 拒绝非法参数、非白名单路径与全局规则冲突
      const missingSelection = await execCli([
        ...withDataDir(root),
        "rules",
        "import-project",
        "--root-path",
        projectRoot,
      ]);
      expect(missingSelection.exitCode).not.toBe(0);

      const mutuallyExclusive = await execCli([
        ...withDataDir(root),
        "rules",
        "import-project",
        "--root-path",
        projectRoot,
        "--all",
        "--path",
        "AGENTS.md",
      ]);
      expect(mutuallyExclusive.exitCode).not.toBe(0);

      const disallowed = await execCli([
        ...withDataDir(root),
        "rules",
        "import-project",
        "--root-path",
        projectRoot,
        "--path",
        "docs/rules/ignored.md",
      ]);
      expect(disallowed.exitCode).not.toBe(0);

      // 主目录下与全局作用域规则冲突的路径在 scan-project 标为 global-conflict 且直接 --path 拒收
      const homeClaudeRuleDir = path.join(homeDir, ".claude", "rules");
      fs.mkdirSync(homeClaudeRuleDir, { recursive: true });
      fs.writeFileSync(
        path.join(homeClaudeRuleDir, "global-scoped.md"),
        "# Global scoped\n",
        "utf8",
      );

      const homeScan = await execCli([
        ...withDataDir(root),
        "rules",
        "scan-project",
        "--root-path",
        homeDir,
      ]);
      expect(homeScan.exitCode).toBe(0);
      expect(homeScan.json.candidates).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            relativePath: ".claude/rules/global-scoped.md",
            status: "global-conflict",
          }),
        ]),
      );

      const homeConflictImport = await execCli([
        ...withDataDir(root),
        "rules",
        "import-project",
        "--root-path",
        homeDir,
        "--path",
        ".claude/rules/global-scoped.md",
      ]);
      expect(homeConflictImport.exitCode).not.toBe(0);
    });
  });

  it("blocks plain CLI rules save with exit code 4 when external file is out-of-sync and allows explicit --force overwrite", async () => {
    const root = makeTempRoot(roots);
    await withTempHome(root, async (homeDir) => {
      const cursorRulePath = path.join(
        homeDir,
        ".cursor",
        "rules",
        "scoped.mdc",
      );
      fs.mkdirSync(path.dirname(cursorRulePath), { recursive: true });
      const initialManagedContent = "# Initial Cursor Scoped Rule\n";
      fs.writeFileSync(cursorRulePath, initialManagedContent, "utf8");

      const scanResult = await execCli([...withDataDir(root), "rules", "scan"]);
      expect(scanResult.exitCode).toBe(0);
      const cursorScoped = scanResult.json.find(
        (item: { path: string }) => item.path === cursorRulePath,
      );
      expect(cursorScoped).toBeDefined();

      const beforeRead = await execCli([
        ...withDataDir(root),
        "rules",
        "read",
        cursorScoped.id,
      ]);
      expect(beforeRead.exitCode).toBe(0);
      expect(beforeRead.json.versions).toHaveLength(1);

      // 外部手工改写磁盘文件，加入 globs 与 alwaysApply: false
      const externalEdit =
        "---\ndescription: External scoped override\nglobs: packages/**/*.ts\nalwaysApply: false\n---\nExternal body must be preserved.\n";
      fs.writeFileSync(cursorRulePath, externalEdit, "utf8");

      const conflictRead = await execCli([
        ...withDataDir(root),
        "rules",
        "read",
        cursorScoped.id,
      ]);
      expect(conflictRead.exitCode).toBe(0);
      expect(conflictRead.json.syncStatus).toBe("out-of-sync");
      expect(conflictRead.json.targetContent).toBe(externalEdit);

      // 普通 rules save 必须以退出码 4 (CONFLICT) 拒绝，且磁盘原文、托管副本与历史均保持原状
      const blockedSave = await execCli([
        ...withDataDir(root),
        "rules",
        "save",
        cursorScoped.id,
        "--content",
        "# Stale draft should not overwrite\n",
      ]);
      expect(blockedSave.exitCode).toBe(4);
      expect(fs.readFileSync(cursorRulePath, "utf8")).toBe(externalEdit);

      closeDatabase();
      const afterBlockedRead = await execCli([
        ...withDataDir(root),
        "rules",
        "read",
        cursorScoped.id,
      ]);
      expect(afterBlockedRead.exitCode).toBe(0);
      expect(afterBlockedRead.json.syncStatus).toBe("out-of-sync");
      expect(afterBlockedRead.json.content).toBe(initialManagedContent);
      expect(afterBlockedRead.json.versions).toEqual(beforeRead.json.versions);

      // 显式传入 --force 允许覆盖写回并新增版本记录
      const forcedContent = "# Explicitly forced update\n";
      const forcedSave = await execCli([
        ...withDataDir(root),
        "rules",
        "save",
        cursorScoped.id,
        "--content",
        forcedContent,
        "--force",
      ]);
      expect(forcedSave.exitCode).toBe(0);
      expect(forcedSave.json.syncStatus).toBe("synced");
      expect(fs.readFileSync(cursorRulePath, "utf8")).toBe(forcedContent);

      closeDatabase();
      const afterForcedRead = await execCli([
        ...withDataDir(root),
        "rules",
        "read",
        cursorScoped.id,
      ]);
      expect(afterForcedRead.exitCode).toBe(0);
      expect(afterForcedRead.json.syncStatus).toBe("synced");
      expect(afterForcedRead.json.content).toBe(forcedContent);
      expect(afterForcedRead.json.versions).toHaveLength(2);
    });
  });

  it("deduplicates same-batch case-variant paths in rules import-project on case-insensitive volumes", async () => {
    const root = makeTempRoot(roots);
    await withTempHome(root, async () => {
      const projectRoot = path.join(root, "case-dedup-project");
      const teamRulePath = path.join(
        projectRoot,
        ".cursor",
        "rules",
        "Team.mdc",
      );
      fs.mkdirSync(path.dirname(teamRulePath), { recursive: true });
      fs.writeFileSync(
        teamRulePath,
        "---\ndescription: Team rule\nalwaysApply: false\n---\n# Team\n",
        "utf8",
      );

      const lowerTeamPath = path.join(
        projectRoot,
        ".cursor",
        "rules",
        "team.mdc",
      );
      let isCaseInsensitiveVolume = false;
      try {
        const upperStat = fs.statSync(teamRulePath, { bigint: true });
        const lowerStat = fs.statSync(lowerTeamPath, { bigint: true });
        if (
          upperStat.dev === lowerStat.dev &&
          upperStat.ino === lowerStat.ino
        ) {
          isCaseInsensitiveVolume = true;
        }
      } catch {
        isCaseInsensitiveVolume = false;
      }

      if (!isCaseInsensitiveVolume) {
        return;
      }

      const imported = await execCli([
        ...withDataDir(root),
        "rules",
        "import-project",
        "--root-path",
        projectRoot,
        "--name",
        "Case Dedup",
        "--path",
        ".cursor/rules/Team.mdc",
        "--path",
        ".cursor/rules/team.mdc",
      ]);
      expect(imported.exitCode).toBe(0);
      expect(imported.json.imported).toHaveLength(1);
      expect(imported.json.skipped).toEqual([
        {
          relativePath: ".cursor/rules/team.mdc",
          reason: "already-managed",
        },
      ]);

      closeDatabase();
      const listed = await execCli([...withDataDir(root), "rules", "list"]);
      expect(listed.exitCode).toBe(0);
      const projectRules = listed.json.filter((item: { id: string }) =>
        item.id.startsWith("project:"),
      );
      expect(projectRules).toHaveLength(1);

      const detail = await execCli([
        ...withDataDir(root),
        "rules",
        "read",
        projectRules[0].id,
      ]);
      expect(detail.exitCode).toBe(0);
      expect(detail.json.versions).toHaveLength(1);
    });
  });

  it("scans and imports Devin Desktop .devin/rules, .windsurf/rules, and .windsurfrules via CLI while keeping windsurf platform ID", async () => {
    const root = makeTempRoot(roots);
    await withTempHome(root, async () => {
      const projectRoot = path.join(root, "devin-desktop-cli-project");
      fs.mkdirSync(path.join(projectRoot, ".devin", "rules", "core"), {
        recursive: true,
      });
      fs.mkdirSync(path.join(projectRoot, ".windsurf", "rules"), {
        recursive: true,
      });

      const devinRuleText = "# Devin Core Rule\n";
      const windsurfDirText = "# Windsurf Legacy Rule\n";
      const windsurfRootText = "# Root Windsurf Rules\n";

      fs.writeFileSync(
        path.join(projectRoot, ".devin", "rules", "core", "style.md"),
        devinRuleText,
        "utf8",
      );
      fs.writeFileSync(
        path.join(projectRoot, ".windsurf", "rules", "legacy.md"),
        windsurfDirText,
        "utf8",
      );
      fs.writeFileSync(
        path.join(projectRoot, ".windsurfrules"),
        windsurfRootText,
        "utf8",
      );

      const scanned = await execCli([
        ...withDataDir(root),
        "rules",
        "scan-project",
        "--root-path",
        projectRoot,
      ]);
      expect(scanned.exitCode).toBe(0);
      expect(
        scanned.json.candidates.map(
          (item: {
            relativePath: string;
            platformId: string;
            platformName: string;
            format: string;
          }) => ({
            relativePath: item.relativePath,
            platformId: item.platformId,
            platformName: item.platformName,
            format: item.format,
          }),
        ),
      ).toEqual([
        {
          relativePath: ".devin/rules/core/style.md",
          platformId: "windsurf",
          platformName: "Devin Desktop (Windsurf)",
          format: "md",
        },
        {
          relativePath: ".windsurf/rules/legacy.md",
          platformId: "windsurf",
          platformName: "Devin Desktop (Windsurf)",
          format: "md",
        },
        {
          relativePath: ".windsurfrules",
          platformId: "windsurf",
          platformName: "Devin Desktop (Windsurf)",
          format: "windsurfrules",
        },
      ]);

      const imported = await execCli([
        ...withDataDir(root),
        "rules",
        "import-project",
        "--root-path",
        projectRoot,
        "--all",
      ]);
      expect(imported.exitCode).toBe(0);
      expect(imported.json.imported).toHaveLength(3);
      expect(imported.json.skipped).toEqual([]);

      closeDatabase();
      const devinRuleId = imported.json.imported.find(
        (item: { name: string }) => item.name === ".devin/rules/core/style.md",
      )?.id;
      expect(typeof devinRuleId).toBe("string");

      const readBack = await execCli([
        ...withDataDir(root),
        "rules",
        "read",
        devinRuleId,
      ]);
      expect(readBack.exitCode).toBe(0);
      expect(readBack.json.content).toBe(devinRuleText);
      expect(readBack.json.platformId).toBe("windsurf");
    });
  });
});
