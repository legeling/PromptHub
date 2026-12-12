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
});
