import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { closeDatabase, initDatabase } from "@prompthub/db";
import type { RuleFileId } from "@prompthub/shared/types";
import { afterEach, describe, expect, it } from "vitest";

import { RuleDB } from "../src/database";
import {
  configureRuntimePaths,
  getRulesDir,
  resetRuntimePaths,
} from "../src/runtime-paths";
import {
  DEFAULT_CURSOR_MDC_FRONTMATTER,
  isCursorMdcRuleTarget,
} from "../src/rules-cursor-mdc";
import {
  createRulesWorkspaceService,
  RuleOutOfSyncError,
} from "../src/rules-workspace";
import {
  CLAUDE_SCOPED_RULE_ID_PREFIX,
  CLINE_SCOPED_RULE_ID_PREFIX,
  CURSOR_SCOPED_RULE_ID_PREFIX,
  KILO_SCOPED_RULE_ID_PREFIX,
} from "../src/scoped-rules-registry";

describe("multi-platform user-level scoped rules registry (RULES-197)", () => {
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

  it("discovers Claude, Cursor, Kilo Code, and Cline scoped rules while skipping single-file global entries and preserving Cursor .mdc semantics", async () => {
    const { fakeHome, service } = createIsolatedWorkspace("ph-scoped-multi-");

    // 1. Claude Code: ~/.claude/rules/**/*.md
    const claudeNestedPath = path.join(
      fakeHome,
      ".claude",
      "rules",
      "backend",
      "api.md",
    );
    fs.mkdirSync(path.dirname(claudeNestedPath), { recursive: true });
    const claudeOriginal =
      '---\npaths:\n  - "apps/api/**"\n---\nValidate all inputs.\n';
    fs.writeFileSync(claudeNestedPath, claudeOriginal, "utf8");

    // 2. Cursor: ~/.cursor/rules/**/*.mdc (must skip prompthub.mdc and preserve user frontmatter / plain body verbatim)
    const cursorRulesDir = path.join(fakeHome, ".cursor", "rules");
    const cursorGlobalPath = path.join(cursorRulesDir, "prompthub.mdc");
    const cursorScopedFrontmatterPath = path.join(
      cursorRulesDir,
      "frontend",
      "react.mdc",
    );
    const cursorScopedPlainPath = path.join(cursorRulesDir, "plain-notes.mdc");
    fs.mkdirSync(path.dirname(cursorScopedFrontmatterPath), {
      recursive: true,
    });
    fs.writeFileSync(
      cursorGlobalPath,
      `${DEFAULT_CURSOR_MDC_FRONTMATTER}# Global Cursor rule\n`,
      "utf8",
    );
    const cursorScopedFrontmatterOriginal =
      "---\ndescription: React component guidance\nglobs: src/**/*.tsx\nalwaysApply: false\n---\nPrefer semantic HTML.\n";
    fs.writeFileSync(
      cursorScopedFrontmatterPath,
      cursorScopedFrontmatterOriginal,
      "utf8",
    );
    const cursorScopedPlainOriginal =
      "# Agent-requested notes\nNo frontmatter should be injected.\n";
    fs.writeFileSync(
      cursorScopedPlainPath,
      cursorScopedPlainOriginal,
      "utf8",
    );

    // 3. Kilo Code: ~/.kilo/rules/**/*.md (must skip global.md)
    const kiloRulesDir = path.join(fakeHome, ".kilo", "rules");
    const kiloGlobalPath = path.join(kiloRulesDir, "global.md");
    const kiloScopedPath = path.join(kiloRulesDir, "team", "testing.md");
    fs.mkdirSync(path.dirname(kiloScopedPath), { recursive: true });
    fs.writeFileSync(kiloGlobalPath, "# Kilo Global\n", "utf8");
    const kiloScopedOriginal = "# Kilo Testing Rule\nRun unit tests first.\n";
    fs.writeFileSync(kiloScopedPath, kiloScopedOriginal, "utf8");

    // 4. Cline: ~/.cline/data/settings/rules/**/*.md (must skip AGENTS.md)
    const clineRulesDir = path.join(
      fakeHome,
      ".cline",
      "data",
      "settings",
      "rules",
    );
    const clineGlobalPath = path.join(clineRulesDir, "AGENTS.md");
    const clineScopedPath = path.join(clineRulesDir, "security", "audit.md");
    fs.mkdirSync(path.dirname(clineScopedPath), { recursive: true });
    fs.writeFileSync(clineGlobalPath, "# Cline Global\n", "utf8");
    const clineScopedOriginal = "# Cline Security Rule\nEscape all SQL.\n";
    fs.writeFileSync(clineScopedPath, clineScopedOriginal, "utf8");

    // 扫描并验证发现结果与零重复
    const scanned = await service.scanRuleDescriptors();

    const claudeScopedId: RuleFileId = `${CLAUDE_SCOPED_RULE_ID_PREFIX}${Buffer.from("backend/api.md", "utf8").toString("base64url")}`;
    const cursorFrontmatterId: RuleFileId = `${CURSOR_SCOPED_RULE_ID_PREFIX}${Buffer.from("frontend/react.mdc", "utf8").toString("base64url")}`;
    const cursorPlainId: RuleFileId = `${CURSOR_SCOPED_RULE_ID_PREFIX}${Buffer.from("plain-notes.mdc", "utf8").toString("base64url")}`;
    const kiloScopedId: RuleFileId = `${KILO_SCOPED_RULE_ID_PREFIX}${Buffer.from("team/testing.md", "utf8").toString("base64url")}`;
    const clineScopedId: RuleFileId = `${CLINE_SCOPED_RULE_ID_PREFIX}${Buffer.from("security/audit.md", "utf8").toString("base64url")}`;

    // 确认单文件全局规则不重复出现在作用域列表
    expect(
      scanned.filter((item) => item.targetPath === cursorGlobalPath),
    ).toHaveLength(1);
    expect(
      scanned.filter((item) => item.targetPath === kiloGlobalPath),
    ).toHaveLength(1);
    expect(
      scanned.filter((item) => item.targetPath === clineGlobalPath),
    ).toHaveLength(1);

    // 确认四平台作用域规则均已准确发现、保持清晰相对名且同步状态正确
    expect(scanned.find((item) => item.id === claudeScopedId)).toMatchObject({
      id: claudeScopedId,
      platformId: "claude",
      name: "rules/backend/api.md",
      targetPath: claudeNestedPath,
      exists: true,
      syncStatus: "synced",
      group: "assistant",
    });
    expect(
      scanned.find((item) => item.id === cursorFrontmatterId),
    ).toMatchObject({
      id: cursorFrontmatterId,
      platformId: "cursor",
      name: "rules/frontend/react.mdc",
      targetPath: cursorScopedFrontmatterPath,
      exists: true,
      syncStatus: "synced",
      group: "assistant",
    });
    expect(scanned.find((item) => item.id === cursorPlainId)).toMatchObject({
      id: cursorPlainId,
      platformId: "cursor",
      name: "rules/plain-notes.mdc",
      targetPath: cursorScopedPlainPath,
      exists: true,
      syncStatus: "synced",
      group: "assistant",
    });
    expect(scanned.find((item) => item.id === kiloScopedId)).toMatchObject({
      id: kiloScopedId,
      platformId: "kilo",
      name: "rules/team/testing.md",
      targetPath: kiloScopedPath,
      exists: true,
      syncStatus: "synced",
      group: "tooling",
    });
    expect(scanned.find((item) => item.id === clineScopedId)).toMatchObject({
      id: clineScopedId,
      platformId: "cline",
      name: "data/settings/rules/security/audit.md",
      targetPath: clineScopedPath,
      exists: true,
      syncStatus: "synced",
      group: "tooling",
    });

    // 锁死 isCursorMdcRuleTarget 契约边界
    expect(
      isCursorMdcRuleTarget({
        id: "cursor-global",
        platformId: "cursor",
        targetPath: cursorGlobalPath,
        canonicalFileName: "prompthub.mdc",
      }),
    ).toBe(true);
    expect(
      isCursorMdcRuleTarget({
        id: cursorFrontmatterId,
        platformId: "cursor",
        targetPath: cursorScopedFrontmatterPath,
        canonicalFileName: "rules/frontend/react.mdc",
      }),
    ).toBe(false);
    expect(
      isCursorMdcRuleTarget({
        id: cursorPlainId,
        platformId: "cursor",
        targetPath: cursorScopedPlainPath,
        canonicalFileName: "rules/plain-notes.mdc",
      }),
    ).toBe(false);

    // 验证 Cursor 用户作用域 .mdc（自定义 frontmatter 与纯正文）编辑保存与缺失重部署均绝不注入 alwaysApply: true
    const cursorFrontmatterUpdated =
      "---\ndescription: React component guidance\nglobs: src/**/*.tsx\nalwaysApply: false\n---\nPrefer semantic HTML and ARIA labels.\n";
    const savedFrontmatter = await service.saveRuleContent(
      cursorFrontmatterId,
      cursorFrontmatterUpdated,
    );
    expect(savedFrontmatter.syncStatus).toBe("synced");
    expect(fs.readFileSync(cursorScopedFrontmatterPath, "utf8")).toBe(
      cursorFrontmatterUpdated,
    );

    const cursorPlainUpdated =
      "# Agent-requested notes\nUpdated plain body without frontmatter.\n";
    const savedPlain = await service.saveRuleContent(
      cursorPlainId,
      cursorPlainUpdated,
    );
    expect(savedPlain.syncStatus).toBe("synced");
    expect(fs.readFileSync(cursorScopedPlainPath, "utf8")).toBe(
      cursorPlainUpdated,
    );
    expect(fs.readFileSync(cursorScopedPlainPath, "utf8")).not.toContain(
      "alwaysApply: true",
    );

    // 删除磁盘文件后触发显式 deploy，纯正文 .mdc 依然原样落盘不补写 alwaysApply: true
    fs.rmSync(cursorScopedPlainPath);
    expect(
      (await service.readRuleContent(cursorPlainId)).syncStatus,
    ).toBe("target-missing");
    const deployedPlain = await service.deployRuleContent(cursorPlainId);
    expect(deployedPlain.syncStatus).toBe("synced");
    expect(fs.readFileSync(cursorScopedPlainPath, "utf8")).toBe(
      cursorPlainUpdated,
    );

    // 验证 cursor-global 仍然保有原有纯正文自动补 alwaysApply: true 契约
    await service.saveRuleContent("cursor-global", "# Global plain body\n");
    expect(fs.readFileSync(cursorGlobalPath, "utf8")).toBe(
      `${DEFAULT_CURSOR_MDC_FRONTMATTER}# Global plain body\n`,
    );

    // 验证 Kilo Code 与 Cline 作用域规则编辑、冲突检测、冲突解决与缺失部署
    await service.saveRuleContent(kiloScopedId, "# Kilo Updated\n");
    expect(fs.readFileSync(kiloScopedPath, "utf8")).toBe("# Kilo Updated\n");
    fs.writeFileSync(kiloScopedPath, "# Kilo External Edit\n", "utf8");
    const kiloConflict = await service.readRuleContent(kiloScopedId);
    expect(kiloConflict.syncStatus).toBe("out-of-sync");
    expect(kiloConflict.targetContent).toBe("# Kilo External Edit\n");
    const kiloAdopted = await service.resolveRuleConflict(
      kiloScopedId,
      "use-target",
    );
    expect(kiloAdopted.syncStatus).toBe("synced");
    expect(kiloAdopted.content).toBe("# Kilo External Edit\n");

    await service.saveRuleContent(clineScopedId, "# Cline Updated\n");
    fs.rmSync(clineScopedPath);
    const clineDeployed = await service.deployRuleContent(clineScopedId);
    expect(clineDeployed.syncStatus).toBe("synced");
    expect(fs.readFileSync(clineScopedPath, "utf8")).toBe("# Cline Updated\n");

    // 显式尝试读取排除项对应的伪造作用域 ID 必须被拒绝
    await expect(
      service.readRuleContent(
        `${CURSOR_SCOPED_RULE_ID_PREFIX}${Buffer.from("prompthub.mdc", "utf8").toString("base64url")}`,
      ),
    ).rejects.toThrow("Invalid Grok Build (Cursor) scoped Rule identity");
    await expect(
      service.readRuleContent(
        `${KILO_SCOPED_RULE_ID_PREFIX}${Buffer.from("global.md", "utf8").toString("base64url")}`,
      ),
    ).rejects.toThrow("Invalid Kilo Code scoped Rule identity");
    await expect(
      service.readRuleContent(
        `${CLINE_SCOPED_RULE_ID_PREFIX}${Buffer.from("AGENTS.md", "utf8").toString("base64url")}`,
      ),
    ).rejects.toThrow("Invalid Cline scoped Rule identity");
  });

  it("never creates directories during discovery, blocks symlinks and invalid UTF-8 fail-closed, and round-trips through backup restore", async () => {
    const { tempDir, fakeHome, service } =
      createIsolatedWorkspace("ph-scoped-safe-");

    // 空主目录下执行只读发现，绝不自动创建平台或 rules 目录
    const emptyScan = await service.scanRuleDescriptors();
    expect(emptyScan).toEqual([]);
    expect(fs.existsSync(path.join(fakeHome, ".claude", "rules"))).toBe(false);
    expect(fs.existsSync(path.join(fakeHome, ".cursor", "rules"))).toBe(false);
    expect(fs.existsSync(path.join(fakeHome, ".kilo", "rules"))).toBe(false);
    expect(
      fs.existsSync(path.join(fakeHome, ".cline", "data", "settings", "rules")),
    ).toBe(false);

    // 构造外部敏感文件与目录软链、非法 UTF-8 文件与正常文件
    const outsideSecretFile = path.join(tempDir, "outside-secret.mdc");
    fs.writeFileSync(outsideSecretFile, "TOP SECRET\n", "utf8");
    const outsideSecretDir = path.join(tempDir, "outside-dir");
    fs.mkdirSync(outsideSecretDir, { recursive: true });
    fs.writeFileSync(
      path.join(outsideSecretDir, "leaked.md"),
      "LEAKED DIR\n",
      "utf8",
    );

    const cursorRulesDir = path.join(fakeHome, ".cursor", "rules");
    const kiloRulesDir = path.join(fakeHome, ".kilo", "rules");
    fs.mkdirSync(cursorRulesDir, { recursive: true });
    fs.mkdirSync(kiloRulesDir, { recursive: true });

    fs.symlinkSync(outsideSecretFile, path.join(cursorRulesDir, "escape.mdc"));
    fs.symlinkSync(outsideSecretDir, path.join(kiloRulesDir, "linked-dir"));

    const invalidUtf8Path = path.join(kiloRulesDir, "broken.md");
    const invalidBytes = Buffer.from([0x23, 0x20, 0x80, 0xff, 0xfe]);
    fs.writeFileSync(invalidUtf8Path, invalidBytes);

    const validCursorPath = path.join(cursorRulesDir, "valid.mdc");
    const validCursorContent =
      "---\ndescription: Valid scoped rule\nalwaysApply: false\n---\nKeep it clean.\n";
    fs.writeFileSync(validCursorPath, validCursorContent, "utf8");

    const scanned = await service.scanRuleDescriptors();
    expect(
      scanned.some((entry) => entry.targetPath?.endsWith("escape.mdc")),
    ).toBe(false);
    expect(
      scanned.some((entry) => entry.targetPath?.endsWith("leaked.md")),
    ).toBe(false);

    // 直接访问软链 ID 必须 fail-closed
    await expect(
      service.readRuleContent(
        `${CURSOR_SCOPED_RULE_ID_PREFIX}${Buffer.from("escape.mdc", "utf8").toString("base64url")}`,
      ),
    ).rejects.toThrow("Grok Build (Cursor) scoped Rule escapes its directory");
    await expect(
      service.readRuleContent(
        `${KILO_SCOPED_RULE_ID_PREFIX}${Buffer.from("linked-dir/leaked.md", "utf8").toString("base64url")}`,
      ),
    ).rejects.toThrow("Kilo Code scoped Rule escapes its directory");

    // 非法 UTF-8 文件进入 sync-error 且保存拒写，不损毁原始字节
    const brokenKiloId: RuleFileId = `${KILO_SCOPED_RULE_ID_PREFIX}${Buffer.from("broken.md", "utf8").toString("base64url")}`;
    const brokenEntry = scanned.find((entry) => entry.id === brokenKiloId);
    expect(brokenEntry?.syncStatus).toBe("sync-error");
    const saveBroken = await service.saveRuleContent(
      brokenKiloId,
      "# Should not overwrite invalid bytes\n",
    );
    expect(saveBroken.syncStatus).toBe("sync-error");
    expect(fs.readFileSync(invalidUtf8Path).equals(invalidBytes)).toBe(true);

    // 备份导出与跨目录恢复：不静默写盘，显式部署后逐字节还原自定义 frontmatter
    const validCursorId: RuleFileId = `${CURSOR_SCOPED_RULE_ID_PREFIX}${Buffer.from("valid.mdc", "utf8").toString("base64url")}`;
    const exported = await service.exportRuleBackupRecords();
    const exportedCursor = exported.find((item) => item.id === validCursorId);
    expect(exportedCursor?.content).toBe(validCursorContent);
    expect(exportedCursor?.name).toBe("rules/valid.mdc");

    closeDatabase();
    const restoredWorkspace = createIsolatedWorkspace("ph-scoped-restore-");
    await restoredWorkspace.service.importRuleBackupRecords(exported);

    const restoredCursorPath = path.join(
      restoredWorkspace.fakeHome,
      ".cursor",
      "rules",
      "valid.mdc",
    );
    expect(fs.existsSync(restoredCursorPath)).toBe(false);

    const deployed =
      await restoredWorkspace.service.deployRuleContent(validCursorId);
    expect(deployed.syncStatus).toBe("synced");
    expect(fs.readFileSync(restoredCursorPath, "utf8")).toBe(
      validCursorContent,
    );
  });

  it("rejects out-of-sync saves when rejectOutOfSync is enabled without mutating disk, managed copy, or version history", async () => {
    const { fakeHome, service } = createIsolatedWorkspace("ph-scoped-oos-");
    const cursorRulePath = path.join(
      fakeHome,
      ".cursor",
      "rules",
      "team-style.mdc",
    );
    fs.mkdirSync(path.dirname(cursorRulePath), { recursive: true });
    const initialContent = "# Initial team style\n";
    fs.writeFileSync(cursorRulePath, initialContent, "utf8");

    const scanned = await service.scanRuleDescriptors();
    const ruleId: RuleFileId = `${CURSOR_SCOPED_RULE_ID_PREFIX}${Buffer.from("team-style.mdc", "utf8").toString("base64url")}`;
    expect(scanned.find((item) => item.id === ruleId)?.syncStatus).toBe(
      "synced",
    );

    const beforeConflict = await service.readRuleContent(ruleId);
    expect(beforeConflict.versions).toHaveLength(1);

    const externalEdit =
      "---\ndescription: Scoped external edit\nglobs: src/**/*.ts\nalwaysApply: false\n---\nKeep external edit.\n";
    fs.writeFileSync(cursorRulePath, externalEdit, "utf8");

    await expect(
      service.saveRuleContent(ruleId, "# Stale draft overwrite\n", {
        rejectOutOfSync: true,
      }),
    ).rejects.toThrow(RuleOutOfSyncError);

    expect(fs.readFileSync(cursorRulePath, "utf8")).toBe(externalEdit);
    const afterRejected = await service.readRuleContent(ruleId);
    expect(afterRejected.syncStatus).toBe("out-of-sync");
    expect(afterRejected.content).toBe(initialContent);
    expect(afterRejected.targetContent).toBe(externalEdit);
    expect(afterRejected.versions).toEqual(beforeConflict.versions);

    const forcedSave = await service.saveRuleContent(
      ruleId,
      "# Explicit overwrite\n",
      {
        rejectOutOfSync: false,
      },
    );
    expect(forcedSave.syncStatus).toBe("synced");
    expect(fs.readFileSync(cursorRulePath, "utf8")).toBe(
      "# Explicit overwrite\n",
    );
    expect(forcedSave.versions).toHaveLength(2);
  });
});
