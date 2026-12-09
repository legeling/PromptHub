import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { closeDatabase, initDatabase } from "@prompthub/db";
import { getAgentPlatformCapabilityInventory } from "@prompthub/shared/constants/agent-platform-capabilities";
import {
  getPlatformById,
  getPlatformGlobalRuleTemplate,
} from "@prompthub/shared/constants/platforms";
import {
  KNOWN_RULE_FILE_TEMPLATES,
  RULE_PLATFORM_ORDER,
} from "@prompthub/shared/constants/rules";
import { afterEach, describe, expect, it } from "vitest";

import { RuleDB } from "../src/database";
import { getDefaultPlatformGlobalRulePath } from "../src/platform-paths";
import {
  configureRuntimePaths,
  getRulesDir,
  resetRuntimePaths,
} from "../src/runtime-paths";
import {
  areCursorMdcContentsSynced,
  cutYamlFrontmatter,
  DEFAULT_CURSOR_MDC_FRONTMATTER,
  formatCursorMdcRuleContent,
} from "../src/rules-cursor-mdc";
import { createRulesWorkspaceService } from "../src/rules-workspace";

describe("Cursor global .mdc rule & frontmatter contract (BACKLOG-14 Wave 3A-1)", () => {
  const tempRoots: string[] = [];

  afterEach(() => {
    closeDatabase();
    resetRuntimePaths();
    for (const dir of tempRoots.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("declares cursor global rule path across darwin, win32, and linux while preserving project rule compatibility", () => {
    const cursor = getPlatformById("cursor");
    expect(cursor).toBeDefined();
    expect(cursor?.globalRuleFile).toBe("rules/prompthub.mdc");
    expect(cursor?.projectRuleFile).toBe(".cursor/rules/prompthub.mdc");
    expect(cursor?.projectRuleKind).toBe("cursor");

    expect(getPlatformGlobalRuleTemplate(cursor!, "darwin")).toBe(
      "~/.cursor/rules/prompthub.mdc",
    );
    expect(getPlatformGlobalRuleTemplate(cursor!, "linux")).toBe(
      "~/.cursor/rules/prompthub.mdc",
    );
    expect(getPlatformGlobalRuleTemplate(cursor!, "win32")).toBe(
      "%USERPROFILE%\\.cursor\\rules\\prompthub.mdc",
    );
    expect(getDefaultPlatformGlobalRulePath(cursor!, "darwin")).toBe(
      path.join(os.homedir(), ".cursor", "rules", "prompthub.mdc"),
    );
    expect(getDefaultPlatformGlobalRulePath(cursor!, "linux")).toBe(
      path.join(os.homedir(), ".cursor", "rules", "prompthub.mdc"),
    );
    expect(getDefaultPlatformGlobalRulePath(cursor!, "win32")).toBe(
      `${os.homedir()}\\.cursor\\rules\\prompthub.mdc`,
    );

    expect(RULE_PLATFORM_ORDER).toContain("cursor");
    expect(KNOWN_RULE_FILE_TEMPLATES["cursor-global"]).toMatchObject({
      id: "cursor-global",
      platformId: "cursor",
      name: "prompthub.mdc",
      group: "assistant",
    });
    expect(getAgentPlatformCapabilityInventory(cursor!).rules).toEqual({
      status: "partial",
      evidence: "global-rule-path",
    });
  });

  it("parses and formats YAML frontmatter accurately without double-wrapping or truncating markdown rules", () => {
    const cases: Array<{ input: string; frontmatter: string; body: string }> = [
      { input: "", frontmatter: "", body: "" },
      { input: "Use tabs.\n", frontmatter: "", body: "Use tabs.\n" },
      {
        input: "---\nalwaysApply: true\n---\nbody\n",
        frontmatter: "---\nalwaysApply: true\n---\n",
        body: "body\n",
      },
      {
        input: "\uFEFF---\r\ndescription: win\r\nalwaysApply: true\r\n---\r\nbody\r\n",
        frontmatter: "---\ndescription: win\nalwaysApply: true\n---\n",
        body: "body\n",
      },
      {
        input: "---\n---\nbody\n",
        frontmatter: "---\n---\n",
        body: "body\n",
      },
      {
        input: "---\na: 1\n---",
        frontmatter: "---\na: 1\n---\n",
        body: "",
      },
      {
        input: "---\na: 1\n---\nbody\n\n---",
        frontmatter: "---\na: 1\n---\n",
        body: "body\n\n---",
      },
      {
        input: "---\nunclosed frontmatter\n",
        frontmatter: "",
        body: "---\nunclosed frontmatter\n",
      },
    ];

    for (const testCase of cases) {
      expect(cutYamlFrontmatter(testCase.input)).toEqual({
        frontmatter: testCase.frontmatter,
        body: testCase.body,
      });
    }

    // 无 frontmatter 正文自动补齐默认 alwaysApply: true frontmatter
    const autoFront = formatCursorMdcRuleContent("# Always use strict types\n");
    expect(autoFront).toBe(
      `${DEFAULT_CURSOR_MDC_FRONTMATTER}# Always use strict types\n`,
    );
    expect(areCursorMdcContentsSynced("# Always use strict types\n", autoFront)).toBe(
      true,
    );

    // 已自带 frontmatter 原样保留，绝不重复套娃
    const customFrontDoc =
      "---\ndescription: Custom Cursor globs\nglobs: src/**/*.ts\nalwaysApply: false\n---\n# Custom body\n";
    expect(formatCursorMdcRuleContent(customFrontDoc)).toBe(customFrontDoc);
    expect(customFrontDoc.match(/^---$/gmu)?.length).toBe(2);

    // 目标文件已含用户自定义 frontmatter，保存纯正文时保留用户 frontmatter
    const preserved = formatCursorMdcRuleContent(
      "# Updated body\n",
      customFrontDoc,
    );
    expect(preserved).toBe(
      "---\ndescription: Custom Cursor globs\nglobs: src/**/*.ts\nalwaysApply: false\n---\n# Updated body\n",
    );
    expect(areCursorMdcContentsSynced("# Updated body\n", preserved)).toBe(true);
  });

  it("manages ~/.cursor/rules/prompthub.mdc end-to-end without touching sibling user .mdc files", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ph-cursor-rule-"));
    tempRoots.push(tempDir);

    const fakeHome = path.join(tempDir, "home");
    const cursorRulesDir = path.join(fakeHome, ".cursor", "rules");
    const siblingRulePath = path.join(cursorRulesDir, "my-own-rule.mdc");
    const targetPath = path.join(cursorRulesDir, "prompthub.mdc");
    const siblingContent = "---\ndescription: User personal rule\nalwaysApply: true\n---\nNever touch this file.\n";

    fs.mkdirSync(cursorRulesDir, { recursive: true });
    fs.writeFileSync(siblingRulePath, siblingContent, "utf8");

    const dbPath = path.join(tempDir, "data", "prompthub.db");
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

    // 1. 首次创建写入纯正文：自动补齐 alwaysApply: true frontmatter
    const savedPlain = await service.saveRuleContent(
      "cursor-global",
      "# Use TypeScript strict mode\n",
    );
    expect(savedPlain.id).toBe("cursor-global");
    expect(savedPlain.name).toBe("prompthub.mdc");
    expect(savedPlain.syncStatus).toBe("synced");
    expect(fs.readFileSync(targetPath, "utf8")).toBe(
      `${DEFAULT_CURSOR_MDC_FRONTMATTER}# Use TypeScript strict mode\n`,
    );
    expect(fs.readFileSync(siblingRulePath, "utf8")).toBe(siblingContent);

    // 2. scanRuleDescriptors 正确发现 cursor-global 且为 synced
    const listed = await service.scanRuleDescriptors();
    const cursorEntry = listed.find((entry) => entry.id === "cursor-global");
    expect(cursorEntry).toMatchObject({
      id: "cursor-global",
      platformId: "cursor",
      name: "prompthub.mdc",
      targetPath,
      exists: true,
      syncStatus: "synced",
    });

    // 3. 用户手工改写磁盘 frontmatter（globs / alwaysApply: false），再次保存纯正文时保留自定义 frontmatter
    const userCustomFront =
      "---\ndescription: My team rule\nglobs: packages/**/*.ts\nalwaysApply: false\n---\n";
    fs.writeFileSync(
      targetPath,
      `${userCustomFront}# Use TypeScript strict mode\n`,
      "utf8",
    );
    const updatedPlain = await service.saveRuleContent(
      "cursor-global",
      "# Prefer pure functions\n",
    );
    expect(updatedPlain.syncStatus).toBe("synced");
    expect(fs.readFileSync(targetPath, "utf8")).toBe(
      `${userCustomFront}# Prefer pure functions\n`,
    );

    // 4. 保存自带 frontmatter 的正文时原样写入，不重复嵌套
    const explicitFrontDoc =
      "---\ndescription: Explicit frontmatter\nalwaysApply: true\n---\n# Explicit body\n";
    const savedExplicit = await service.saveRuleContent(
      "cursor-global",
      explicitFrontDoc,
    );
    expect(savedExplicit.syncStatus).toBe("synced");
    const explicitOnDisk = fs.readFileSync(targetPath, "utf8");
    expect(explicitOnDisk).toBe(explicitFrontDoc);
    expect(explicitOnDisk.match(/^---$/gmu)?.length).toBe(2);

    // 5. 移除目标文件后 scan 标 target-missing，且同目录用户自建 .mdc 完好无损；显式 deploy 恢复有效 .mdc
    fs.rmSync(targetPath);
    expect(fs.readFileSync(siblingRulePath, "utf8")).toBe(siblingContent);
    const afterRemove = await service.readRuleContent("cursor-global");
    expect(afterRemove.exists).toBe(false);
    expect(afterRemove.syncStatus).toBe("target-missing");

    const redeployed = await service.deployRuleContent("cursor-global");
    expect(redeployed.exists).toBe(true);
    expect(redeployed.syncStatus).toBe("synced");
    expect(fs.readFileSync(targetPath, "utf8")).toBe(explicitFrontDoc);
    expect(fs.readFileSync(siblingRulePath, "utf8")).toBe(siblingContent);
  });

  it("fails closed on symbolic link targets or parent directories without touching external files", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ph-cursor-sym-"));
    tempRoots.push(tempDir);

    const fakeHome = path.join(tempDir, "home");
    const cursorRulesDir = path.join(fakeHome, ".cursor", "rules");
    const targetPath = path.join(cursorRulesDir, "prompthub.mdc");
    const outsideDecoy = path.join(tempDir, "outside-secret.txt");
    fs.writeFileSync(outsideDecoy, "UNTOUCHED_OUTSIDE_CONTENT", "utf8");
    fs.mkdirSync(cursorRulesDir, { recursive: true });
    fs.symlinkSync(outsideDecoy, targetPath);

    const dbPath = path.join(tempDir, "data", "prompthub.db");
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

    // 1. 目标文件是软链：读取绝不泄露外部内容、保存返回 sync-error 且外部文件零改动、deploy 抛错拦截
    const readBlocked = await service.readRuleContent("cursor-global");
    expect(readBlocked.content).toBe("");
    expect(readBlocked.syncStatus).toBe("sync-error");

    const saveBlocked = await service.saveRuleContent(
      "cursor-global",
      "# Should never write through symlink\n",
    );
    expect(saveBlocked.syncStatus).toBe("sync-error");
    expect(fs.readFileSync(outsideDecoy, "utf8")).toBe(
      "UNTOUCHED_OUTSIDE_CONTENT",
    );

    await expect(service.deployRuleContent("cursor-global")).rejects.toThrow(
      /symbolic link/i,
    );
    expect(fs.readFileSync(outsideDecoy, "utf8")).toBe(
      "UNTOUCHED_OUTSIDE_CONTENT",
    );

    // 2. 悬空软链同样返回 sync-error 且拒绝写入或部署
    fs.rmSync(targetPath);
    const nonexistentOutside = path.join(tempDir, "does-not-exist-outside.txt");
    fs.symlinkSync(nonexistentOutside, targetPath);

    const danglingSave = await service.saveRuleContent(
      "cursor-global",
      "# Should never create file through dangling symlink\n",
    );
    expect(danglingSave.syncStatus).toBe("sync-error");
    expect(fs.existsSync(nonexistentOutside)).toBe(false);
    await expect(service.deployRuleContent("cursor-global")).rejects.toThrow(
      /symbolic link/i,
    );

    // 3. rules 目录本身是软链时同样 fail-closed 拦截
    const outsideDir = path.join(tempDir, "outside-rules-dir");
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.rmSync(cursorRulesDir, { recursive: true, force: true });
    fs.symlinkSync(outsideDir, cursorRulesDir);

    const dirSymlinkSave = await service.saveRuleContent(
      "cursor-global",
      "# Should never write into symlinked rules dir\n",
    );
    expect(dirSymlinkSave.syncStatus).toBe("sync-error");
    expect(fs.existsSync(path.join(outsideDir, "prompthub.mdc"))).toBe(false);
    await expect(service.deployRuleContent("cursor-global")).rejects.toThrow(
      /symbolic link/i,
    );
  });
});
