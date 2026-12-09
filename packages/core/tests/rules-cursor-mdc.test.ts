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
  readCursorMdcRuleTarget,
} from "../src/rules-cursor-mdc";
import { createRulesWorkspaceService } from "../src/rules-workspace";
import { pathsEqual } from "../src/rules-workspace-support";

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

  it("parses and formats YAML frontmatter accurately without double-wrapping, misclassifying markdown HR, or corrupting BOM/CRLF", () => {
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
        input:
          "---\ndescription: Multi glob\nglobs:\n  - src/**/*.ts\n  - packages/**/*.ts\nalwaysApply: false\n---\nbody\n",
        frontmatter:
          "---\ndescription: Multi glob\nglobs:\n  - src/**/*.ts\n  - packages/**/*.ts\nalwaysApply: false\n---\n",
        body: "body\n",
      },
      {
        input: "---\n---\nbody\n",
        frontmatter: "",
        body: "---\n---\nbody\n",
      },
      {
        input: "---\n# Markdown Heading\nFollow strict rules.\n---\nMore body\n",
        frontmatter: "",
        body: "---\n# Markdown Heading\nFollow strict rules.\n---\nMore body\n",
      },
      {
        input: "---\nnote: ok\nPlain markdown sentence without colon\n---\nbody\n",
        frontmatter: "",
        body: "---\nnote: ok\nPlain markdown sentence without colon\n---\nbody\n",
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

    // 以普通 Markdown 水平线开头的纯正文不会被误判为 YAML frontmatter，正常补齐默认 frontmatter
    const markdownWithHr = "---\n# Section\nUse strict mode.\n---\nDetails\n";
    expect(formatCursorMdcRuleContent(markdownWithHr)).toBe(
      `${DEFAULT_CURSOR_MDC_FRONTMATTER}${markdownWithHr}`,
    );

    // 已自带有效 frontmatter 原样保留，绝不重复套娃
    const customFrontDoc =
      "---\ndescription: Custom Cursor globs\nglobs: src/**/*.ts\nalwaysApply: false\n---\n# Custom body\n";
    expect(formatCursorMdcRuleContent(customFrontDoc)).toBe(customFrontDoc);
    expect(customFrontDoc.match(/^---$/gmu)?.length).toBe(2);

    // 外部非默认自定义 frontmatter 与纯正文托管副本必须判为不同步（P1 ①）
    expect(areCursorMdcContentsSynced("# Custom body\n", customFrontDoc)).toBe(
      false,
    );
    expect(areCursorMdcContentsSynced(customFrontDoc, customFrontDoc)).toBe(
      true,
    );

    // UTF-8 BOM 与 CRLF 行尾完整保留，BOM 始终位于绝对偏移 0 且不混入中间（P2 ②）
    const bomCrlfPlain = "\uFEFF# Windows Rule\r\nLine 2\r\n";
    const formattedBomCrlf = formatCursorMdcRuleContent(bomCrlfPlain);
    expect(formattedBomCrlf.startsWith("\uFEFF---\r\n")).toBe(true);
    expect(formattedBomCrlf.indexOf("\uFEFF")).toBe(0);
    expect(formattedBomCrlf.lastIndexOf("\uFEFF")).toBe(0);
    expect(formattedBomCrlf.replace(/\r\n/gu, "")).not.toContain("\n");
    expect(formattedBomCrlf).toBe(
      "\uFEFF---\r\ndescription: Shared Cursor rules managed by PromptHub\r\nalwaysApply: true\r\n---\r\n# Windows Rule\r\nLine 2\r\n",
    );
    expect(areCursorMdcContentsSynced(bomCrlfPlain, formattedBomCrlf)).toBe(
      true,
    );
  });

  it("discovers missing cursor-global when sibling .mdc exists, detects custom frontmatter out-of-sync, preserves it across backup restore, and rejects HOME project conflict", async () => {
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

    // 0. 将 HOME 目录选为 Cursor 项目规则时，在尚未物化 cursor-global 前即拦截同路径冲突（P1 ②）
    await expect(
      service.createProjectRule({
        id: "home-cursor",
        kind: "cursor",
        name: "Home",
        rootPath: fakeHome,
      }),
    ).rejects.toThrow(/conflicts with global rule "cursor-global"/i);

    // 1. 仅有用户自建 my-own-rule.mdc 尚无 prompthub.mdc 时，scan 返回缺失 cursor-global 描述符以便首次一键新建（P1 ③）
    const initialScan = await service.scanRuleDescriptors();
    const missingCursorEntry = initialScan.find(
      (entry) => entry.id === "cursor-global",
    );
    expect(missingCursorEntry).toMatchObject({
      id: "cursor-global",
      platformId: "cursor",
      name: "prompthub.mdc",
      targetPath,
      exists: false,
      syncStatus: "target-missing",
    });
    expect(fs.existsSync(targetPath)).toBe(false);
    expect(fs.readFileSync(siblingRulePath, "utf8")).toBe(siblingContent);

    // 2. 首次创建写入纯正文（含 BOM + CRLF 验证）：自动补齐 alwaysApply: true frontmatter 且保留 BOM 在偏移 0
    const savedBomCrlf = await service.saveRuleContent(
      "cursor-global",
      "\uFEFF# Use TypeScript strict mode\r\nLine 2\r\n",
    );
    expect(savedBomCrlf.syncStatus).toBe("synced");
    const rawBytes = fs.readFileSync(targetPath);
    expect(Array.from(rawBytes.subarray(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
    const readBack = readCursorMdcRuleTarget(targetPath);
    expect(readBack.exists).toBe(true);
    expect(readBack.invalid).toBe(false);
    expect(readBack.content?.startsWith("\uFEFF---\r\n")).toBe(true);
    expect(readBack.content?.lastIndexOf("\uFEFF")).toBe(0);

    // 3. 保存标准 LF 纯正文后为 synced，且同目录用户自建 .mdc 零改动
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

    // 4. 外部手工将磁盘改写为 alwaysApply: false + globs，必须判为 out-of-sync（P1 ①）
    const userCustomFrontDoc =
      "---\ndescription: My team rule\nglobs: packages/**/*.ts\nalwaysApply: false\n---\n# Use TypeScript strict mode\n";
    fs.writeFileSync(targetPath, userCustomFrontDoc, "utf8");
    const afterExternalFrontEdit = await service.readRuleContent("cursor-global");
    expect(afterExternalFrontEdit.syncStatus).toBe("out-of-sync");
    expect(afterExternalFrontEdit.targetContent).toBe(userCustomFrontDoc);

    // 5. 导入外部完整自定义 frontmatter 入库后变为 synced，并经跨目录备份恢复重部署仍保留 alwaysApply: false（P1 ①）
    const adopted = await service.resolveRuleConflict(
      "cursor-global",
      "use-target",
    );
    expect(adopted.syncStatus).toBe("synced");
    expect(adopted.content).toBe(userCustomFrontDoc);

    const backupRecords = await service.exportRuleBackupRecords();
    const cursorBackup = backupRecords.find(
      (record) => record.id === "cursor-global",
    );
    expect(cursorBackup?.content).toBe(userCustomFrontDoc);

    const restoreTempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "ph-cursor-restore-"),
    );
    tempRoots.push(restoreTempDir);
    const restoredHome = path.join(restoreTempDir, "home");
    const restoredTargetPath = path.join(
      restoredHome,
      ".cursor",
      "rules",
      "prompthub.mdc",
    );
    const restoreDbPath = path.join(restoreTempDir, "data", "prompthub.db");
    fs.mkdirSync(path.dirname(restoreDbPath), { recursive: true });
    closeDatabase();
    configureRuntimePaths({ userDataPath: restoreTempDir });
    const restoredDb = initDatabase(restoreDbPath);

    const restoredService = createRulesWorkspaceService({
      getRulesDir,
      createRuleDb: () => new RuleDB(restoredDb),
      getPlatformRootDir: (platform) =>
        path.join(restoredHome, `.${platform.id}`),
      getPlatformGlobalRulePath: (platform) => {
        if (!platform.globalRuleFile) {
          return null;
        }
        return path.join(
          restoredHome,
          `.${platform.id}`,
          platform.globalRuleFile,
        );
      },
    });

    await restoredService.importRuleBackupRecords(backupRecords);
    expect(fs.existsSync(restoredTargetPath)).toBe(false);
    const redeployedRestored = await restoredService.deployRuleContent(
      "cursor-global",
    );
    expect(redeployedRestored.exists).toBe(true);
    expect(redeployedRestored.syncStatus).toBe("synced");
    expect(fs.readFileSync(restoredTargetPath, "utf8")).toBe(userCustomFrontDoc);

    // 6. 显式 use-managed 覆盖外部自定义头时恢复确定性落盘并立即同步
    await restoredService.saveRuleContent("cursor-global", "# Plain body\n");
    fs.writeFileSync(restoredTargetPath, userCustomFrontDoc, "utf8");
    expect(
      (await restoredService.readRuleContent("cursor-global")).syncStatus,
    ).toBe("out-of-sync");
    const overwritten = await restoredService.resolveRuleConflict(
      "cursor-global",
      "use-managed",
    );
    expect(overwritten.syncStatus).toBe("synced");
    expect(fs.readFileSync(restoredTargetPath, "utf8")).toBe(
      `${DEFAULT_CURSOR_MDC_FRONTMATTER}# Plain body\n`,
    );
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

    // 4. .cursor 根目录是软链且远端不含 rules 子目录时，deploy 与 save 先验软链再建目录，绝不在远端创建 rules/（P2 ④）
    const outsideCursorDir = path.join(tempDir, "outside-cursor-root");
    fs.mkdirSync(outsideCursorDir, { recursive: true });
    const cursorRootDir = path.join(fakeHome, ".cursor");
    fs.rmSync(cursorRootDir, { recursive: true, force: true });
    fs.symlinkSync(outsideCursorDir, cursorRootDir);

    const rootSymlinkSave = await service.saveRuleContent(
      "cursor-global",
      "# Should never create rules dir through symlinked .cursor\n",
    );
    expect(rootSymlinkSave.syncStatus).toBe("sync-error");
    expect(fs.existsSync(path.join(outsideCursorDir, "rules"))).toBe(false);

    await expect(service.deployRuleContent("cursor-global")).rejects.toThrow(
      /symbolic link/i,
    );
    expect(fs.existsSync(path.join(outsideCursorDir, "rules"))).toBe(false);
  });

  it("recognizes quoted YAML frontmatter keys and preserves them verbatim across import and cross-directory redeploy", async () => {
    const quotedFrontDoc =
      '---\n"alwaysApply": false\n\'globs\': "*.ts"\n\'description\': "Quoted key rule"\n---\n# Quoted body\n';

    const parsed = cutYamlFrontmatter(quotedFrontDoc);
    expect(parsed.frontmatter).toBe(
      '---\n"alwaysApply": false\n\'globs\': "*.ts"\n\'description\': "Quoted key rule"\n---\n',
    );
    expect(parsed.body).toBe("# Quoted body\n");
    expect(formatCursorMdcRuleContent(quotedFrontDoc)).toBe(quotedFrontDoc);
    expect(quotedFrontDoc.match(/^---$/gmu)?.length).toBe(2);

    // 非法空引号或无冒号引号句子仍不被误判为 YAML frontmatter
    expect(cutYamlFrontmatter('---\n"": false\n---\nbody\n').frontmatter).toBe(
      "",
    );
    expect(
      cutYamlFrontmatter('---\n"Just a quoted line"\n---\nbody\n').frontmatter,
    ).toBe("");

    const sourceDir = fs.mkdtempSync(path.join(os.tmpdir(), "ph-cursor-qsrc-"));
    const restoreDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "ph-cursor-qdst-"),
    );
    tempRoots.push(sourceDir, restoreDir);

    const sourceHome = path.join(sourceDir, "home");
    const sourceTarget = path.join(
      sourceHome,
      ".cursor",
      "rules",
      "prompthub.mdc",
    );
    const sourceDbPath = path.join(sourceDir, "data", "prompthub.db");
    fs.mkdirSync(path.dirname(sourceDbPath), { recursive: true });
    configureRuntimePaths({ userDataPath: sourceDir });
    const sourceDb = initDatabase(sourceDbPath);

    const sourceService = createRulesWorkspaceService({
      getRulesDir,
      createRuleDb: () => new RuleDB(sourceDb),
      getPlatformRootDir: (platform) =>
        path.join(sourceHome, `.${platform.id}`),
      getPlatformGlobalRulePath: (platform) => {
        if (!platform.globalRuleFile) {
          return null;
        }
        return path.join(
          sourceHome,
          `.${platform.id}`,
          platform.globalRuleFile,
        );
      },
    });

    await sourceService.saveRuleContent("cursor-global", "# Quoted body\n");
    fs.writeFileSync(sourceTarget, quotedFrontDoc, "utf8");
    expect(
      (await sourceService.readRuleContent("cursor-global")).syncStatus,
    ).toBe("out-of-sync");

    const adopted = await sourceService.resolveRuleConflict(
      "cursor-global",
      "use-target",
    );
    expect(adopted.syncStatus).toBe("synced");
    expect(adopted.content).toBe(quotedFrontDoc);

    const exported = await sourceService.exportRuleBackupRecords();

    const restoredHome = path.join(restoreDir, "home");
    const restoredTarget = path.join(
      restoredHome,
      ".cursor",
      "rules",
      "prompthub.mdc",
    );
    const restoreDbPath = path.join(restoreDir, "data", "prompthub.db");
    fs.mkdirSync(path.dirname(restoreDbPath), { recursive: true });
    closeDatabase();
    configureRuntimePaths({ userDataPath: restoreDir });
    const restoredDb = initDatabase(restoreDbPath);

    const restoredService = createRulesWorkspaceService({
      getRulesDir,
      createRuleDb: () => new RuleDB(restoredDb),
      getPlatformRootDir: (platform) =>
        path.join(restoredHome, `.${platform.id}`),
      getPlatformGlobalRulePath: (platform) => {
        if (!platform.globalRuleFile) {
          return null;
        }
        return path.join(
          restoredHome,
          `.${platform.id}`,
          platform.globalRuleFile,
        );
      },
    });

    await restoredService.importRuleBackupRecords(exported);
    const redeployed = await restoredService.deployRuleContent("cursor-global");
    expect(redeployed.syncStatus).toBe("synced");
    const deployedContent = fs.readFileSync(restoredTarget, "utf8");
    expect(deployedContent).toBe(quotedFrontDoc);
    expect(deployedContent.match(/^---$/gmu)?.length).toBe(2);
  });

  it("normalizes case-insensitive and canonical ancestor paths to reject case-variant HOME collisions", async () => {
    // 跨平台大小写归一化行为验证
    expect(
      pathsEqual(
        "/workspace/SampleHome/.cursor/rules/prompthub.mdc",
        "/workspace/samplehome/.CURSOR/rules/prompthub.mdc",
        "darwin",
      ),
    ).toBe(true);
    expect(
      pathsEqual(
        "/workspace/SampleHome/.cursor/rules/prompthub.mdc",
        "/workspace/samplehome/.CURSOR/rules/prompthub.mdc",
        "win32",
      ),
    ).toBe(true);
    expect(
      pathsEqual(
        "/workspace/SampleHome/.cursor/rules/prompthub.mdc",
        "/workspace/samplehome/.CURSOR/rules/prompthub.mdc",
        "linux",
      ),
    ).toBe(false);

    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ph-cursor-case-"));
    tempRoots.push(tempDir);

    const fakeHome = path.join(tempDir, "HomeDir");
    fs.mkdirSync(fakeHome, { recursive: true });
    const caseVariantHome = path.join(tempDir, "homedir");
    const symlinkHomeAlias = path.join(tempDir, "home-alias");
    fs.symlinkSync(fakeHome, symlinkHomeAlias);

    // 符号链接别名通过存在祖先 realpathSync.native 在所有平台均判为同路径
    expect(
      pathsEqual(
        path.join(fakeHome, ".cursor", "rules", "prompthub.mdc"),
        path.join(symlinkHomeAlias, ".cursor", "rules", "prompthub.mdc"),
        "linux",
      ),
    ).toBe(true);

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

    // 通过符号链接指向 HOME 添加 Cursor 项目规则必被拒绝
    await expect(
      service.createProjectRule({
        id: "symlink-home-cursor",
        kind: "cursor",
        name: "Alias Home",
        rootPath: symlinkHomeAlias,
      }),
    ).rejects.toThrow(/conflicts with global rule "cursor-global"/i);

    // 在大小写不敏感平台（darwin / win32）上仅改大小写的 HOME 同样被拒绝
    if (process.platform === "darwin" || process.platform === "win32") {
      await expect(
        service.createProjectRule({
          id: "case-home-cursor",
          kind: "cursor",
          name: "Case Home",
          rootPath: caseVariantHome,
        }),
      ).rejects.toThrow(/conflicts with global rule "cursor-global"/i);
    }
  });

  it("recognizes 1-space indented YAML block scalars alongside globs and alwaysApply: false without double-wrapping", async () => {
    const singleSpaceBlockDoc =
      "---\ndescription: |\n Shared team rule\n Applies to core packages\nglobs:\n - packages/**/*.ts\nalwaysApply: false\n---\n# Block scalar body\n";

    const parsed = cutYamlFrontmatter(singleSpaceBlockDoc);
    expect(parsed.frontmatter).toBe(
      "---\ndescription: |\n Shared team rule\n Applies to core packages\nglobs:\n - packages/**/*.ts\nalwaysApply: false\n---\n",
    );
    expect(parsed.body).toBe("# Block scalar body\n");
    expect(formatCursorMdcRuleContent(singleSpaceBlockDoc)).toBe(
      singleSpaceBlockDoc,
    );
    expect(
      areCursorMdcContentsSynced(singleSpaceBlockDoc, singleSpaceBlockDoc),
    ).toBe(true);

    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ph-cursor-yaml-"));
    tempRoots.push(tempDir);
    const fakeHome = path.join(tempDir, "home");
    const targetPath = path.join(fakeHome, ".cursor", "rules", "prompthub.mdc");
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

    const saved = await service.saveRuleContent(
      "cursor-global",
      singleSpaceBlockDoc,
    );
    expect(saved.syncStatus).toBe("synced");
    const written = fs.readFileSync(targetPath, "utf8");
    expect(written).toBe(singleSpaceBlockDoc);
    expect(written.match(/^---$/gmu)?.length).toBe(2);

    fs.rmSync(targetPath);
    const redeployed = await service.deployRuleContent("cursor-global");
    expect(redeployed.syncStatus).toBe("synced");
    expect(fs.readFileSync(targetPath, "utf8")).toBe(singleSpaceBlockDoc);
  });
});
