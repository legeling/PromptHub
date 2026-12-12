import fs from "node:fs";
import path from "node:path";

import {
  closeDatabase,
  configureRuntimePaths,
  initDatabase,
  resetRuntimePaths,
} from "@prompthub/core";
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

  it("rejects ambiguous rules save Grok Build with 4/CONFLICT when cursor-global and grok-global coexist without altering either side", async () => {
    const root = makeTempRoot(roots);
    await withTempHome(root, async (homeDir) => {
      const cursorRulePath = path.join(
        homeDir,
        ".cursor",
        "rules",
        "prompthub.mdc",
      );
      const grokRulePath = path.join(homeDir, ".grok", "AGENTS.md");
      fs.mkdirSync(path.dirname(cursorRulePath), { recursive: true });
      fs.mkdirSync(path.dirname(grokRulePath), { recursive: true });

      const cursorInitial = "---\nalwaysApply: true\n---\n# Cursor Desk A\n";
      const grokInitial = "# Grok CLI A\n";
      fs.writeFileSync(cursorRulePath, cursorInitial, "utf8");
      fs.writeFileSync(grokRulePath, grokInitial, "utf8");

      const scanned = await execCli([...withDataDir(root), "rules", "scan"]);
      expect(scanned.exitCode).toBe(0);

      const ambiguousSave = await execCli([
        ...withDataDir(root),
        "rules",
        "save",
        "Grok Build",
        "--content",
        "# Must Not Overwrite Either\n",
      ]);
      expect(ambiguousSave.exitCode).toBe(4);
      expect(ambiguousSave.errorJson.error.code).toBe("CONFLICT");
      expect(
        ambiguousSave.errorJson.error.details.candidates.map(
          (candidate: { id: string }) => candidate.id,
        ),
      ).toEqual(expect.arrayContaining(["cursor-global", "grok-global"]));

      expect(fs.readFileSync(cursorRulePath, "utf8")).toBe(cursorInitial);
      expect(fs.readFileSync(grokRulePath, "utf8")).toBe(grokInitial);

      closeDatabase();
      const cursorBefore = await execCli([
        ...withDataDir(root),
        "rules",
        "read",
        "cursor-global",
      ]);
      const grokBefore = await execCli([
        ...withDataDir(root),
        "rules",
        "read",
        "grok-global",
      ]);
      expect(cursorBefore.exitCode).toBe(0);
      expect(cursorBefore.json.versions).toHaveLength(1);
      expect(grokBefore.exitCode).toBe(0);
      expect(grokBefore.json.platformName).toBe("Grok Build CLI");
      expect(grokBefore.json.versions).toHaveLength(1);

      const cursorUpdated = "---\nalwaysApply: true\n---\n# Cursor Desk B\n";
      const saveCursor = await execCli([
        ...withDataDir(root),
        "rules",
        "save",
        "cursor-global",
        "--content",
        cursorUpdated,
      ]);
      expect(saveCursor.exitCode).toBe(0);
      expect(fs.readFileSync(cursorRulePath, "utf8")).toBe(cursorUpdated);
      expect(fs.readFileSync(grokRulePath, "utf8")).toBe(grokInitial);

      const grokUpdated = "# Grok CLI B\n";
      const saveGrokByName = await execCli([
        ...withDataDir(root),
        "rules",
        "save",
        "Grok Build CLI",
        "--content",
        grokUpdated,
      ]);
      expect(saveGrokByName.exitCode).toBe(0);
      expect(fs.readFileSync(grokRulePath, "utf8")).toBe(grokUpdated);
      expect(fs.readFileSync(cursorRulePath, "utf8")).toBe(cursorUpdated);

      closeDatabase();
      const cursorAfter = await execCli([
        ...withDataDir(root),
        "rules",
        "read",
        "Grok Build (Cursor)",
      ]);
      const grokAfter = await execCli([
        ...withDataDir(root),
        "rules",
        "read",
        "grok-global",
      ]);
      expect(cursorAfter.exitCode).toBe(0);
      expect(cursorAfter.json.id).toBe("cursor-global");
      expect(cursorAfter.json.versions).toHaveLength(2);
      expect(grokAfter.exitCode).toBe(0);
      expect(grokAfter.json.id).toBe("grok-global");
      expect(grokAfter.json.versions).toHaveLength(2);
    });
  });

  it("matches legacy v0.6.9 project rules by rebranded platform names and aliases without mutating stored names", async () => {
    const root = makeTempRoot(roots);
    await withTempHome(root, async () => {
      const projectRoot = path.join(root, "prev");
      const cursorProjectFile = path.join(
        projectRoot,
        ".cursor",
        "rules",
        "api.mdc",
      );
      const windsurfProjectFile = path.join(
        projectRoot,
        ".windsurf",
        "rules",
        "style.md",
      );
      fs.mkdirSync(path.dirname(cursorProjectFile), { recursive: true });
      fs.mkdirSync(path.dirname(windsurfProjectFile), { recursive: true });
      fs.writeFileSync(cursorProjectFile, "# Legacy Cursor Project\n", "utf8");
      fs.writeFileSync(
        windsurfProjectFile,
        "# Legacy Windsurf Project\n",
        "utf8",
      );

      const imported = await execCli([
        ...withDataDir(root),
        "rules",
        "import-project",
        "--root-path",
        projectRoot,
        "--name",
        "prev",
        "--all",
      ]);
      expect(imported.exitCode).toBe(0);
      expect(imported.json.imported).toHaveLength(2);

      // 模拟从 v0.6.9 升级而来的存量项目规则名称，验证不篡改数据库即可按新旧品牌检索
      closeDatabase();
      resetRuntimePaths();
      configureRuntimePaths({
        userDataPath: path.join(root, "user-data"),
      });
      const db = initDatabase();
      db.prepare(
        "UPDATE rules SET platform_name = ? WHERE scope = 'project' AND platform_id = 'cursor'",
      ).run("prev / Cursor");
      db.prepare(
        "UPDATE rules SET platform_name = ? WHERE scope = 'project' AND platform_id = 'windsurf'",
      ).run("prev / Windsurf");
      closeDatabase();
      resetRuntimePaths();

      const listed = await execCli([...withDataDir(root), "rules", "list"]);
      expect(listed.exitCode).toBe(0);
      expect(
        listed.json.map((item: { platformName: string }) => item.platformName),
      ).toEqual(expect.arrayContaining(["prev / Cursor", "prev / Windsurf"]));

      const searchGrok = await execCli([
        ...withDataDir(root),
        "rules",
        "list",
        "--search",
        "Grok Build",
      ]);
      expect(searchGrok.exitCode).toBe(0);
      expect(
        searchGrok.json.map(
          (item: { platformName: string }) => item.platformName,
        ),
      ).toEqual(["prev / Cursor"]);

      const searchDevinDesktop = await execCli([
        ...withDataDir(root),
        "rules",
        "list",
        "--search",
        "Devin Desktop",
      ]);
      expect(searchDevinDesktop.exitCode).toBe(0);
      expect(
        searchDevinDesktop.json.map(
          (item: { platformName: string }) => item.platformName,
        ),
      ).toEqual(["prev / Windsurf"]);

      const readGrok = await execCli([
        ...withDataDir(root),
        "rules",
        "read",
        "Grok Build",
      ]);
      expect(readGrok.exitCode).toBe(0);
      expect(readGrok.json.platformId).toBe("cursor");
      expect(readGrok.json.platformName).toBe("prev / Cursor");
      expect(readGrok.json.content).toBe("# Legacy Cursor Project\n");

      const readDevinDesktop = await execCli([
        ...withDataDir(root),
        "rules",
        "read",
        "Devin Desktop",
      ]);
      expect(readDevinDesktop.exitCode).toBe(0);
      expect(readDevinDesktop.json.platformId).toBe("windsurf");
      expect(readDevinDesktop.json.platformName).toBe("prev / Windsurf");
      expect(readDevinDesktop.json.content).toBe("# Legacy Windsurf Project\n");

      const readLegacyCursor = await execCli([
        ...withDataDir(root),
        "rules",
        "read",
        "Cursor",
      ]);
      expect(readLegacyCursor.exitCode).toBe(0);
      expect(readLegacyCursor.json.platformName).toBe("prev / Cursor");

      const readLegacyWindsurf = await execCli([
        ...withDataDir(root),
        "rules",
        "read",
        "Windsurf",
      ]);
      expect(readLegacyWindsurf.exitCode).toBe(0);
      expect(readLegacyWindsurf.json.platformName).toBe("prev / Windsurf");
    });
  });
});
