import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { closeDatabase, initDatabase } from "@prompthub/db";
import { getPlatformById } from "@prompthub/shared/constants/platforms";
import {
  KNOWN_RULE_FILE_TEMPLATES,
  RULE_PLATFORM_ORDER,
} from "@prompthub/shared/constants/rules";
import {
  AgentSettingsRepository,
  ALMA_MANAGED_RULE_BLOCK_END,
  ALMA_MANAGED_RULE_BLOCK_START,
  buildAlmaMcpPreview,
  configureRuntimePaths,
  CoreMcpLibraryService,
  coreRulesWorkspaceService,
  getDatabasePath,
  getDefaultPlatformRootDir,
  getMcpTargetPresets,
  listMcpServerNamesInAlmaJson,
  mergeAlmaProfileRuleContent,
  readAlmaProfileRuleTarget,
  redactAlmaMcpJsonContent,
  resetRuntimePaths,
} from "../src";
import { readMcpImportServers, readMcpTargetServers } from "../src/mcp-import";
import { createSkillPlatformService } from "../src/skills/platform-service";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createInMemoryMasterKeyStore() {
  const keys = new Map<string, Buffer>();
  return {
    read: (id: string) => keys.get(id) ?? null,
    write: (id: string, key: Buffer) => {
      keys.set(id, Buffer.from(key));
    },
  };
}

afterEach(() => {
  closeDatabase();
  resetRuntimePaths();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Wave 5 Alma independent built-in platform", () => {
  it("resolves cross-platform ~/.config/alma roots and registers MCP preset & alma-global rule", () => {
    const sandbox = createTempDir("alma-roots-");
    const fakeHome = path.join(sandbox, "home");
    fs.mkdirSync(fakeHome, { recursive: true });

    const alma = getPlatformById("alma");
    expect(alma).toBeDefined();

    expect(getDefaultPlatformRootDir(alma!, "darwin", {}, fakeHome)).toBe(
      path.join(fakeHome, ".config", "alma"),
    );
    expect(
      getDefaultPlatformRootDir(
        alma!,
        "win32",
        { USERPROFILE: "C:\\Users\\demo" },
        "C:\\Users\\demo",
      ),
    ).toBe("C:\\Users\\demo\\.config\\alma");
    expect(getDefaultPlatformRootDir(alma!, "linux", {}, fakeHome)).toBe(
      path.join(fakeHome, ".config", "alma"),
    );

    const presets = getMcpTargetPresets(fakeHome, "darwin", {});
    const almaPreset = presets.find((item) => item.id === "alma");
    expect(almaPreset).toMatchObject({
      id: "alma",
      target: "alma",
      platformId: "alma",
      path: path.join(fakeHome, ".config", "alma", "mcp.json"),
    });

    expect(RULE_PLATFORM_ORDER).toContain("alma");
    expect(KNOWN_RULE_FILE_TEMPLATES["alma-global"]).toMatchObject({
      id: "alma-global",
      platformId: "alma",
      name: "USER.md",
      group: "assistant",
    });
  });

  it("writes fmtAlma three-transport mcp.json losslessly, preserves sibling & extra fields across two pause/resume rounds encrypted in mcp_secrets, and redacts strictly", () => {
    const sandbox = createTempDir("alma-mcp-");
    const dataDir = path.join(sandbox, "user-data");
    const almaRoot = path.join(sandbox, "home", ".config", "alma");
    const mcpPath = path.join(almaRoot, "mcp.json");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(almaRoot, { recursive: true });

    const extraToken = "alma_extra_secret_9911";
    const siblingToken = "alma_sibling_secret_8822";
    const initialMcp =
      "\uFEFF" +
      JSON.stringify(
        {
          $schema: "https://alma.example/mcp.schema.json",
          extraRootFlag: true,
          mcpServers: {
            user_kept: {
              command: "uvx",
              args: ["mine"],
              env: {
                ELECTRON_RUN_AS_NODE: "1",
                SIBLING_KEY: siblingToken,
              },
            },
            alma_stdio: {
              command: "old-bin",
              args: ["old"],
              disabled: false,
              timeout: 45,
              oauth: false,
              customToken: extraToken,
            },
          },
        },
        null,
        2,
      ) +
      "\n";
    fs.writeFileSync(mcpPath, initialMcp, "utf8");

    configureRuntimePaths({ userDataPath: dataDir });
    const dbPath = getDatabasePath();
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    let database = initDatabase(dbPath);
    const masterKeyStore = createInMemoryMasterKeyStore();
    let service = new CoreMcpLibraryService({ database, masterKeyStore });

    const stdioServer = service.createServer({
      name: "alma_stdio",
      displayName: "Alma Stdio",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@mcp/fs"],
      env: { K: "V", RAW_KEY: "plain_secret_123" },
      envRefs: { REF_KEY: "${ALMA_REF_TOKEN}" },
      enabled: true,
    });
    const httpServer = service.createServer({
      name: "alma_http",
      displayName: "Alma HTTP",
      transport: "streamable-http",
      url: "https://example.com/mcp",
      headers: { Authorization: "Bearer raw_http_token" },
      headerRefs: { "X-Ref": "${ALMA_HEADER_REF}" },
      enabled: true,
    });
    const sseServer = service.createServer({
      name: "alma_sse",
      displayName: "Alma SSE",
      transport: "sse",
      url: "https://example.com/sse",
      enabled: true,
    });

    const preset = {
      id: "alma",
      target: "alma" as const,
      scope: "global" as const,
      label: "Alma",
      path: mcpPath,
      platformId: "alma",
    };

    const preview = buildAlmaMcpPreview([
      {
        ...stdioServer,
        args: ["-y", "@mcp/fs", "--token=raw-arg-secret"],
      },
      {
        ...httpServer,
        url: "https://example.com/mcp?token=url_secret_456",
      },
      sseServer,
    ]);
    expect(preview).toContain("${ALMA_REF_TOKEN}");
    expect(preview).toContain("${ALMA_HEADER_REF}");
    expect(preview).not.toContain("plain_secret_123");
    expect(preview).not.toContain("raw_http_token");
    expect(preview).not.toContain("raw-arg-secret");
    expect(preview).not.toContain("url_secret_456");

    const applyResult = service.apply({
      target: "alma",
      scope: "global",
      path: mcpPath,
      serverIds: [stdioServer.id, httpServer.id, sseServer.id],
      force: true,
    });
    expect(applyResult.appliedServerNames).toHaveLength(3);
    expect(applyResult.content).not.toContain(extraToken);
    expect(applyResult.content).not.toContain(siblingToken);

    const writtenRaw = fs.readFileSync(mcpPath, "utf8");
    expect(writtenRaw.startsWith("\uFEFF")).toBe(true);
    const writtenDoc = JSON.parse(writtenRaw.slice(1)) as {
      $schema: string;
      extraRootFlag: boolean;
      mcpServers: Record<string, Record<string, unknown>>;
    };

    expect(writtenDoc.$schema).toBe("https://alma.example/mcp.schema.json");
    expect(writtenDoc.extraRootFlag).toBe(true);
    expect(writtenDoc.mcpServers.user_kept).toMatchObject({
      command: "uvx",
      args: ["mine"],
      env: { ELECTRON_RUN_AS_NODE: "1", SIBLING_KEY: siblingToken },
    });

    // fmtAlma: stdio 无 type/transport；streamable-http 无 transport；仅 sse 写 transport: "sse"
    expect(writtenDoc.mcpServers.alma_stdio).toMatchObject({
      command: "npx",
      args: ["-y", "@mcp/fs"],
      env: {
        K: "V",
        RAW_KEY: "plain_secret_123",
        REF_KEY: "${ALMA_REF_TOKEN}",
      },
      disabled: false,
      timeout: 45,
      oauth: false,
      customToken: extraToken,
    });
    expect(writtenDoc.mcpServers.alma_stdio.type).toBeUndefined();
    expect(writtenDoc.mcpServers.alma_stdio.transport).toBeUndefined();

    expect(writtenDoc.mcpServers.alma_http).toMatchObject({
      url: "https://example.com/mcp",
      headers: {
        Authorization: "Bearer raw_http_token",
        "X-Ref": "${ALMA_HEADER_REF}",
      },
    });
    expect(writtenDoc.mcpServers.alma_http.type).toBeUndefined();
    expect(writtenDoc.mcpServers.alma_http.transport).toBeUndefined();

    expect(writtenDoc.mcpServers.alma_sse).toEqual({
      url: "https://example.com/sse",
      transport: "sse",
    });

    // 同步检测与目标状态
    for (const serverId of [stdioServer.id, httpServer.id, sseServer.id]) {
      const checks = service.checkServerTargetSync(serverId);
      expect(checks).toHaveLength(1);
      expect(checks[0]?.status).toBe("synced");
    }

    const statusList = service.getTargetStatus([preset]);
    expect(statusList).toHaveLength(1);
    expect(statusList[0]?.exists).toBe(true);
    expect([...(statusList[0]?.serverNames ?? [])].sort()).toEqual([
      "alma_http",
      "alma_sse",
      "alma_stdio",
      "user_kept",
    ]);

    // 两轮跨重开 SQLite pause -> resume（扩展字段加密存 mcp_secrets，SQLite/IPC 零明文）
    for (let round = 0; round < 2; round += 1) {
      const pauseResult = service.setServerPaused(stdioServer.id, true);
      expect(pauseResult.affectedTargets[0]?.action).toBe("withdrawn");
      expect(
        listMcpServerNamesInAlmaJson(fs.readFileSync(mcpPath, "utf8")),
      ).not.toContain("alma_stdio");

      expect(JSON.stringify(service.readForTransport())).not.toContain(
        extraToken,
      );
      const dbBytes = fs.readFileSync(dbPath);
      expect(dbBytes.includes(Buffer.from(extraToken, "utf8"))).toBe(false);

      closeDatabase();
      database = initDatabase(dbPath);
      service = new CoreMcpLibraryService({ database, masterKeyStore });

      const resumeResult = service.setServerPaused(stdioServer.id, false);
      expect(resumeResult.affectedTargets[0]?.action).toBe("restored");

      const afterResume = JSON.parse(
        fs.readFileSync(mcpPath, "utf8").slice(1),
      ) as { mcpServers: Record<string, Record<string, unknown>> };
      expect(afterResume.mcpServers.alma_stdio).toMatchObject({
        command: "npx",
        disabled: false,
        timeout: 45,
        oauth: false,
        customToken: extraToken,
      });
    }

    // 整文件脱敏覆盖所有敏感键与 URL/args
    const redacted = redactAlmaMcpJsonContent(fs.readFileSync(mcpPath, "utf8"));
    expect(redacted).not.toContain(extraToken);
    expect(redacted).not.toContain(siblingToken);
    expect(redacted).not.toContain("plain_secret_123");
    expect(redacted).not.toContain("raw_http_token");
    expect(redacted).toContain("${ALMA_REF_TOKEN}");
    expect(redacted).toContain("${ALMA_HEADER_REF}");

    const redactedInline = redactAlmaMcpJsonContent(
      JSON.stringify({
        mcpServers: {
          with_secret_url: {
            url: "https://example.com/mcp?token=url_secret_456",
            args: ["--token=raw-arg-secret"],
          },
        },
      }),
    );
    expect(redactedInline).not.toContain("url_secret_456");
    expect(redactedInline).not.toContain("raw-arg-secret");

    // 通用导入与定向导入：同时存在 url + command 时优先识别为远程服务，布尔 oauth: false 不拖垮同文件其余服务
    const importPath = path.join(sandbox, "alma-import.json");
    fs.writeFileSync(
      importPath,
      JSON.stringify({
        mcpServers: {
          dual_prefers_url: {
            url: "https://dual.example.com/mcp",
            command: "ignored-cmd",
            oauth: false,
          },
          sse_srv: {
            url: "https://sse.example.com/events",
            transport: "sse",
          },
          stdio_srv: {
            command: "node",
            args: ["server.js"],
          },
        },
      }),
      "utf8",
    );
    const imported = readMcpTargetServers(importPath, "alma", Date.now());
    expect(imported).toHaveLength(3);
    expect(imported.find((s) => s.name === "dual_prefers_url")?.transport).toBe(
      "streamable-http",
    );
    expect(imported.find((s) => s.name === "sse_srv")?.transport).toBe("sse");
    expect(imported.find((s) => s.name === "stdio_srv")?.transport).toBe(
      "stdio",
    );

    const genericImported = readMcpImportServers(mcpPath, Date.now());
    expect(
      genericImported.find((s) => s.name === "alma_stdio")?.transport,
    ).toBe("stdio");
    expect(genericImported.find((s) => s.name === "alma_http")?.transport).toBe(
      "streamable-http",
    );
    expect(genericImported.find((s) => s.name === "alma_sse")?.transport).toBe(
      "sse",
    );
  });

  it("enforces fail-closed protection for broken Alma mcp.json, read-only 0444 files, and symlink targets", () => {
    const sandbox = createTempDir("alma-mcp-hardening-");
    const dataDir = path.join(sandbox, "user-data");
    const almaRoot = path.join(sandbox, "home", ".config", "alma");
    const mcpPath = path.join(almaRoot, "mcp.json");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(almaRoot, { recursive: true });

    configureRuntimePaths({ userDataPath: dataDir });
    const dbPath = getDatabasePath();
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const database = initDatabase(dbPath);
    const service = new CoreMcpLibraryService({
      database,
      masterKeyStore: createInMemoryMasterKeyStore(),
    });
    const server = service.createServer({
      name: "probe",
      displayName: "Probe",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@mcp/probe"],
      enabled: true,
    });

    // 1. 坏 JSON fail-closed 且报错不回显原密钥
    const leakedSecret = "sk-broken-alma-secret-000";
    fs.writeFileSync(
      mcpPath,
      `{"mcpServers": {"bad": {"env": {"KEY": "${leakedSecret}"}`,
      "utf8",
    );
    let brokenErrorMessage = "";
    try {
      service.apply({
        target: "alma",
        scope: "global",
        path: mcpPath,
        serverIds: [server.id],
        force: true,
      });
    } catch (error) {
      brokenErrorMessage = String(error);
    }
    expect(brokenErrorMessage).toContain("JSON");
    expect(brokenErrorMessage).not.toContain(leakedSecret);

    // 2. 0444 只读拒写并保留只读权限位
    if (process.platform !== "win32") {
      fs.writeFileSync(mcpPath, '{"mcpServers":{}}\n', "utf8");
      fs.chmodSync(mcpPath, 0o444);
      expect(() =>
        service.apply({
          target: "alma",
          scope: "global",
          path: mcpPath,
          serverIds: [server.id],
          force: true,
        }),
      ).toThrow();
      expect(fs.statSync(mcpPath).mode & 0o777).toBe(0o444);
      fs.chmodSync(mcpPath, 0o644);

      // 3. 符号链接目标拒写
      const outside = path.join(sandbox, "outside.json");
      fs.writeFileSync(outside, '{"mcpServers":{}}\n', "utf8");
      fs.rmSync(mcpPath);
      fs.symlinkSync(outside, mcpPath);
      expect(() =>
        service.apply({
          target: "alma",
          scope: "global",
          path: mcpPath,
          serverIds: [server.id],
          force: true,
        }),
      ).toThrow();
      expect(fs.readFileSync(outside, "utf8")).toBe('{"mcpServers":{}}\n');
    }
  });

  it("protects Alma USER.md YAML frontmatter and user profile lines across scan, save, deploy, conflict resolution, clear, and fail-closed guards", async () => {
    const sandbox = createTempDir("alma-rules-");
    const dataDir = path.join(sandbox, "user-data");
    const almaRoot = path.join(sandbox, "home", ".config", "alma");
    const userMdPath = path.join(almaRoot, "USER.md");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(almaRoot, { recursive: true });

    const originalProfile =
      '---\nname: "Jie"\ntelegram_id: "123456789"\ndiscord_id: ""\n---\n# About My Human\n- Name: Jie\n- Language: 中文\n';
    fs.writeFileSync(userMdPath, originalProfile, "utf8");

    configureRuntimePaths({ userDataPath: dataDir });
    const dbPath = getDatabasePath();
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const database = initDatabase(dbPath);

    const settingsRepo = new AgentSettingsRepository(database);
    settingsRepo.setBuiltinOverride(
      "alma",
      { rootPath: almaRoot },
      new Set(["alma"]),
    );

    // 1. 首次扫描发现 USER.md，不把用户 YAML frontmatter 和 Profile 吸进托管正文
    const descriptors = await coreRulesWorkspaceService.scanRuleDescriptors();
    const almaDesc = descriptors.find((item) => item.id === "alma-global");
    expect(almaDesc).toMatchObject({
      id: "alma-global",
      platformId: "alma",
      name: "USER.md",
      path: userMdPath,
      exists: true,
      syncStatus: "synced",
    });

    const initialRead =
      await coreRulesWorkspaceService.readRuleContent("alma-global");
    expect(initialRead.content).toBe("");
    expect(fs.readFileSync(userMdPath, "utf8")).toBe(originalProfile);

    // 2. 保存托管规则：追加到受管块中，文件第 1 行 YAML frontmatter 与用户 Profile 完好无损
    const managedRule = "交流用中文，代码注释默认用英文。";
    const saved = await coreRulesWorkspaceService.saveRuleContent(
      "alma-global",
      managedRule,
    );
    expect(saved.syncStatus).toBe("synced");

    const afterSave = fs.readFileSync(userMdPath, "utf8");
    const almaFrontmatterPattern = /^---\n([\s\S]*?)\n---/u;
    const frontmatterMatch = almaFrontmatterPattern.exec(afterSave);
    expect(frontmatterMatch).not.toBeNull();
    expect(frontmatterMatch?.[1]).toContain('telegram_id: "123456789"');
    expect(afterSave).toContain(
      "# About My Human\n- Name: Jie\n- Language: 中文\n",
    );
    expect(afterSave).toContain(
      `${ALMA_MANAGED_RULE_BLOCK_START}\n${managedRule}\n${ALMA_MANAGED_RULE_BLOCK_END}\n`,
    );

    // 3. 用户在外部修改了 frontmatter（例如补充 discord_id）-> 仍保持 synced 且再次保存保留新 frontmatter
    const updatedUserFrontmatter = afterSave.replace(
      'discord_id: ""',
      'discord_id: "987654321"',
    );
    fs.writeFileSync(userMdPath, updatedUserFrontmatter, "utf8");
    const afterExternalFrontmatterEdit =
      await coreRulesWorkspaceService.readRuleContent("alma-global");
    expect(afterExternalFrontmatterEdit.syncStatus).toBe("synced");

    const updatedRule = "Reply in Chinese and keep comments concise.";
    await coreRulesWorkspaceService.saveRuleContent("alma-global", updatedRule);
    const afterSecondSave = fs.readFileSync(userMdPath, "utf8");
    expect(afterSecondSave).toContain('discord_id: "987654321"');
    expect(afterSecondSave).toContain(updatedRule);
    expect(afterSecondSave).not.toContain(managedRule);

    // 4. 外部修改受管块内部正文 -> 识别为 out-of-sync；use-target 仅采纳受管块正文不吸入 frontmatter
    const externallyEditedManaged = afterSecondSave.replace(
      updatedRule,
      "Externally tuned managed instruction.",
    );
    fs.writeFileSync(userMdPath, externallyEditedManaged, "utf8");
    const outOfSyncRead =
      await coreRulesWorkspaceService.readRuleContent("alma-global");
    expect(outOfSyncRead.syncStatus).toBe("out-of-sync");
    expect(outOfSyncRead.targetContent).toBe(
      "Externally tuned managed instruction.",
    );

    const adopted = await coreRulesWorkspaceService.resolveRuleConflict(
      "alma-global",
      "use-target",
    );
    expect(adopted.syncStatus).toBe("synced");
    expect(adopted.content).toBe("Externally tuned managed instruction.");
    expect(adopted.content).not.toContain("telegram_id");

    // 5. 清空托管正文 -> 移除受管块并 100% 还原用户的 Profile 内容（含最新的 discord_id）
    await coreRulesWorkspaceService.saveRuleContent("alma-global", "");
    expect(fs.readFileSync(userMdPath, "utf8")).toBe(
      originalProfile.replace('discord_id: ""', 'discord_id: "987654321"'),
    );

    // 6. 残缺标记 / 非法 UTF-8 / 0444 只读 / 软链均 fail-closed
    fs.writeFileSync(
      userMdPath,
      `${originalProfile}\n${ALMA_MANAGED_RULE_BLOCK_START}\nunclosed\n`,
      "utf8",
    );
    expect(readAlmaProfileRuleTarget(userMdPath).invalid).toBe(true);
    const malformedSave = await coreRulesWorkspaceService.saveRuleContent(
      "alma-global",
      "Should not overwrite malformed file",
    );
    expect(malformedSave.syncStatus).toBe("sync-error");

    expect(() =>
      mergeAlmaProfileRuleContent(
        originalProfile,
        `bad ${ALMA_MANAGED_RULE_BLOCK_END}`,
      ),
    ).toThrow();

    if (process.platform !== "win32") {
      fs.writeFileSync(userMdPath, originalProfile, "utf8");
      fs.chmodSync(userMdPath, 0o444);
      const readonlySave = await coreRulesWorkspaceService.saveRuleContent(
        "alma-global",
        "Should fail on readonly",
      );
      expect(readonlySave.syncStatus).toBe("sync-error");
      expect(fs.readFileSync(userMdPath, "utf8")).toBe(originalProfile);
      fs.chmodSync(userMdPath, 0o644);

      const outsideTarget = path.join(sandbox, "outside-user.md");
      fs.writeFileSync(outsideTarget, "# Outside\n", "utf8");
      fs.rmSync(userMdPath);
      fs.symlinkSync(outsideTarget, userMdPath);
      expect(readAlmaProfileRuleTarget(userMdPath).invalid).toBe(true);
      await expect(
        coreRulesWorkspaceService.deployRuleContent("alma-global"),
      ).rejects.toThrow();
      expect(fs.readFileSync(outsideTarget, "utf8")).toBe("# Outside\n");
    }
  });

  it("distributes and removes Skills inside Alma's own ~/.config/alma/skills without touching sibling directories", async () => {
    const sandbox = createTempDir("alma-skills-");
    const dataDir = path.join(sandbox, "user-data");
    const almaRoot = path.join(sandbox, "home", ".config", "alma");
    const almaSkillsDir = path.join(almaRoot, "skills");
    const claudeSkillsDir = path.join(sandbox, "home", ".claude", "skills");
    const localRepoRoot = path.join(sandbox, "managed-skills");
    const sourceSkillDir = path.join(localRepoRoot, "alma-skill");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(almaSkillsDir, { recursive: true });
    fs.mkdirSync(path.join(claudeSkillsDir, "keep-claude"), {
      recursive: true,
    });
    fs.mkdirSync(sourceSkillDir, { recursive: true });
    configureRuntimePaths({ userDataPath: dataDir });
    fs.writeFileSync(
      path.join(claudeSkillsDir, "keep-claude", "SKILL.md"),
      "# Claude Skill\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(sourceSkillDir, "SKILL.md"),
      "---\nname: alma-skill\ndescription: Alma Skill\n---\n# Alma\n",
      "utf8",
    );

    const alma = getPlatformById("alma")!;
    const skillService = createSkillPlatformService({
      getSupportedPlatforms: () => [alma],
      getPlatformRootDir: () => almaRoot,
      getPlatformSkillsDir: () => almaSkillsDir,
      saveContentToLocalRepo: async () => sourceSkillDir,
      getSkillsDirAccessor: () => localRepoRoot,
      initSkillsDir: async () => undefined,
    });

    await skillService.installSkillMd(
      "alma-skill",
      "---\nname: alma-skill\ndescription: Alma Skill\n---\n# Alma\n",
      "alma",
    );
    expect(
      fs.existsSync(path.join(almaSkillsDir, "alma-skill", "SKILL.md")),
    ).toBe(true);

    await skillService.uninstallSkillMd("alma-skill", "alma");
    expect(fs.existsSync(path.join(almaSkillsDir, "alma-skill"))).toBe(false);
    expect(
      fs.existsSync(path.join(claudeSkillsDir, "keep-claude", "SKILL.md")),
    ).toBe(true);
  });
});
