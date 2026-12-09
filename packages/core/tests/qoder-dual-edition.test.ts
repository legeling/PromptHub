import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { closeDatabase, initDatabase } from "@prompthub/db";
import { getPlatformById } from "@prompthub/shared/constants/platforms";
import {
  KNOWN_RULE_FILE_TEMPLATES,
  RULE_PLATFORM_ORDER,
} from "@prompthub/shared/constants/rules";
import { findAgentGlobalRule } from "@prompthub/shared/utils/agent-rule-target";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  buildCliManagedAgentInventory,
  resolveAgentPlatformRoot,
} from "../src/agent-management/agent-inventory";
import { buildManagedAgents } from "../src/agent-management/agent-query";
import { AgentSettingsRepository } from "../src/agent-management/agent-settings-repository";
import { RuleDB } from "../src/database";
import { CoreMcpLibraryService } from "../src/mcp-library";
import { getMcpTargetPresets } from "../src/mcp-target-presets";
import {
  getDefaultPlatformGlobalRulePath,
  getDefaultPlatformRootDir,
  hasUnsafeEnvironmentRootSymlink,
  isPlatformRootConfigured,
} from "../src/platform-paths";
import {
  collectProtectedContextRuleFileNames,
  isSafeContextRuleFileName,
  resolveSettingsContextRuleFileName,
} from "../src/rules-context-filename";
import { createRulesWorkspaceService } from "../src/rules-workspace";
import { coreRulesWorkspaceService } from "../src/rules-workspace-default";
import {
  configureRuntimePaths,
  getRulesDir,
  resetRuntimePaths,
} from "../src/runtime-paths";
import { createSkillPlatformService } from "../src/skills/platform-service";
import { createMcpTestStorage } from "./helpers/mcp-storage";

describe("Qoder global AGENTS.md & Qoder CN split (BACKLOG-14 Wave 3A-3)", () => {
  const tempRoots: string[] = [];

  afterEach(() => {
    vi.unstubAllEnvs();
    closeDatabase();
    resetRuntimePaths();
    for (const dir of tempRoots.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("isolates QODER_CONFIG_DIR and QODERCN_CONFIG_DIR env vars and rejects symlinked env roots", () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ph-qoder-env-"));
    tempRoots.push(tempDir);

    const fakeHome = path.join(tempDir, "home");
    const intlEnvRoot = path.join(tempDir, "custom-qoder");
    const cnEnvRoot = path.join(tempDir, "custom-qoder-cn");
    const outsideTarget = path.join(tempDir, "outside-dir");
    const symlinkEnvRoot = path.join(tempDir, "symlink-qoder");
    fs.mkdirSync(intlEnvRoot, { recursive: true });
    fs.mkdirSync(cnEnvRoot, { recursive: true });
    fs.mkdirSync(outsideTarget, { recursive: true });
    fs.symlinkSync(outsideTarget, symlinkEnvRoot, "dir");

    const qoder = getPlatformById("qoder")!;
    const qoderCn = getPlatformById("qoder-cn")!;

    // 默认根目录隔离
    expect(getDefaultPlatformRootDir(qoder, "darwin", {}, fakeHome)).toBe(
      path.join(fakeHome, ".qoder"),
    );
    expect(getDefaultPlatformRootDir(qoderCn, "darwin", {}, fakeHome)).toBe(
      path.join(fakeHome, ".qoder-cn"),
    );
    expect(getDefaultPlatformRootDir(qoder, "win32", {}, "C:\\Users\\Alice")).toBe(
      "C:\\Users\\Alice\\.qoder",
    );
    expect(
      getDefaultPlatformRootDir(qoderCn, "win32", {}, "C:\\Users\\Alice"),
    ).toBe("C:\\Users\\Alice\\.qoder-cn");

    // 独立环境变量互不串台
    const isolatedEnv: NodeJS.ProcessEnv = {
      QODER_CONFIG_DIR: intlEnvRoot,
      QODERCN_CONFIG_DIR: cnEnvRoot,
    };
    expect(getDefaultPlatformRootDir(qoder, "darwin", isolatedEnv, fakeHome)).toBe(
      intlEnvRoot,
    );
    expect(
      getDefaultPlatformRootDir(qoderCn, "darwin", isolatedEnv, fakeHome),
    ).toBe(cnEnvRoot);

    // 仅设置一个环境变量不影响另一版
    expect(
      getDefaultPlatformRootDir(
        qoderCn,
        "darwin",
        { QODER_CONFIG_DIR: intlEnvRoot },
        fakeHome,
      ),
    ).toBe(path.join(fakeHome, ".qoder-cn"));
    expect(
      getDefaultPlatformRootDir(
        qoder,
        "darwin",
        { QODERCN_CONFIG_DIR: cnEnvRoot },
        fakeHome,
      ),
    ).toBe(path.join(fakeHome, ".qoder"));

    // 空白、相对路径与软链环境变量全部安全回退默认根目录
    expect(
      getDefaultPlatformRootDir(
        qoder,
        "darwin",
        { QODER_CONFIG_DIR: "   " },
        fakeHome,
      ),
    ).toBe(path.join(fakeHome, ".qoder"));
    expect(
      getDefaultPlatformRootDir(
        qoder,
        "darwin",
        { QODER_CONFIG_DIR: "relative/path" },
        fakeHome,
      ),
    ).toBe(path.join(fakeHome, ".qoder"));
    expect(
      getDefaultPlatformRootDir(
        qoder,
        "darwin",
        { QODER_CONFIG_DIR: symlinkEnvRoot },
        fakeHome,
      ),
    ).toBe(path.join(fakeHome, ".qoder"));
    expect(
      getDefaultPlatformRootDir(
        qoderCn,
        "darwin",
        { QODERCN_CONFIG_DIR: symlinkEnvRoot },
        fakeHome,
      ),
    ).toBe(path.join(fakeHome, ".qoder-cn"));

    // 祖先目录软链同样被拦截，且合法的 macOS /var 系统临时目录路径不被误伤
    const symlinkAncestor = path.join(tempDir, "symlink-ancestor");
    fs.symlinkSync(outsideTarget, symlinkAncestor, "dir");
    const nestedUnderSymlinkAncestor = path.join(symlinkAncestor, "nested-qoder");
    expect(hasUnsafeEnvironmentRootSymlink(intlEnvRoot)).toBe(false);
    expect(hasUnsafeEnvironmentRootSymlink(symlinkEnvRoot)).toBe(true);
    expect(hasUnsafeEnvironmentRootSymlink(nestedUnderSymlinkAncestor)).toBe(true);
    expect(
      getDefaultPlatformRootDir(
        qoder,
        "darwin",
        { QODER_CONFIG_DIR: nestedUnderSymlinkAncestor },
        fakeHome,
      ),
    ).toBe(path.join(fakeHome, ".qoder"));
    expect(
      isPlatformRootConfigured(qoder, path.join(fakeHome, ".qoder"), {
        environment: { QODER_CONFIG_DIR: nestedUnderSymlinkAncestor },
        homeDir: fakeHome,
        targetPlatform: "darwin",
      }),
    ).toBe(false);

    // POSIX 下含反斜杠的合法目录名不被误拆，后挂末级或祖先软链均被完整拦截
    if (process.platform !== "win32") {
      const backslashParent = path.join(tempDir, "dir\\with\\backslash");
      const realUnderBackslash = path.join(backslashParent, "real-qoder");
      const leafSymlinkUnderBackslash = path.join(
        backslashParent,
        "symlink-qoder",
      );
      const ancestorSymlinkUnderBackslash = path.join(
        backslashParent,
        "symlink-parent",
      );
      fs.mkdirSync(realUnderBackslash, { recursive: true });
      fs.symlinkSync(outsideTarget, leafSymlinkUnderBackslash, "dir");
      fs.symlinkSync(outsideTarget, ancestorSymlinkUnderBackslash, "dir");

      expect(hasUnsafeEnvironmentRootSymlink(realUnderBackslash)).toBe(false);
      expect(hasUnsafeEnvironmentRootSymlink(leafSymlinkUnderBackslash)).toBe(
        true,
      );
      expect(
        hasUnsafeEnvironmentRootSymlink(
          path.join(ancestorSymlinkUnderBackslash, "nested-qoder"),
        ),
      ).toBe(true);
      expect(
        getDefaultPlatformRootDir(
          qoder,
          "darwin",
          { QODER_CONFIG_DIR: leafSymlinkUnderBackslash },
          fakeHome,
        ),
      ).toBe(path.join(fakeHome, ".qoder"));
      expect(
        getDefaultPlatformRootDir(
          qoderCn,
          "darwin",
          {
            QODERCN_CONFIG_DIR: path.join(
              ancestorSymlinkUnderBackslash,
              "nested-qoder",
            ),
          },
          fakeHome,
        ),
      ).toBe(path.join(fakeHome, ".qoder-cn"));
    }
  });

  it("rejects leaf and ancestor symlinked env roots consistently in agent-inventory and exposes resolved context.fileName in agent get", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ph-qoder-inv-"));
    tempRoots.push(tempDir);

    const fakeHome = path.join(tempDir, "home");
    const outsideTarget = path.join(tempDir, "outside");
    const leafSymlink = path.join(tempDir, "leaf-link");
    const ancestorSymlink = path.join(tempDir, "ancestor-link");
    const validIntlRoot = path.join(tempDir, "valid-intl");
    const validCnRoot = path.join(tempDir, "valid-cn");
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.mkdirSync(outsideTarget, { recursive: true });
    fs.mkdirSync(validIntlRoot, { recursive: true });
    fs.mkdirSync(validCnRoot, { recursive: true });
    fs.symlinkSync(outsideTarget, leafSymlink, "dir");
    fs.symlinkSync(outsideTarget, ancestorSymlink, "dir");

    const qoder = getPlatformById("qoder")!;
    const qoderCn = getPlatformById("qoder-cn")!;
    const expectedDefaultIntl = path.join(fakeHome, ".qoder");
    const expectedDefaultCn = path.join(fakeHome, ".qoder-cn");

    // 末级软链与祖先软链在 agent-inventory 中同样被拒并回退默认根
    expect(
      await resolveAgentPlatformRoot(qoder, undefined, {
        environment: { HOME: fakeHome, QODER_CONFIG_DIR: leafSymlink },
        platform: "darwin",
      }),
    ).toBe(expectedDefaultIntl);
    expect(
      await resolveAgentPlatformRoot(qoderCn, undefined, {
        environment: {
          HOME: fakeHome,
          QODERCN_CONFIG_DIR: path.join(ancestorSymlink, "nested-cn"),
        },
        platform: "darwin",
      }),
    ).toBe(expectedDefaultCn);

    // 有效自定义目录下配置 context.fileName 时，agent-inventory / agent get 展示实际解析后的规则路径
    fs.writeFileSync(
      path.join(validIntlRoot, "settings.json"),
      JSON.stringify({ context: { fileName: "INTL.md" } }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(validCnRoot, "settings.json"),
      JSON.stringify({ context: { fileName: "CUSTOM.md" } }),
      "utf8",
    );

    const inventory = await buildCliManagedAgentInventory(
      [qoder, qoderCn],
      {
        builtinAgentOverrides: {},
        customAgents: [],
        disabledPlatformIds: [],
        agentIdentityPreferences: {},
      },
      {
        environment: {
          HOME: fakeHome,
          QODER_CONFIG_DIR: validIntlRoot,
          QODERCN_CONFIG_DIR: validCnRoot,
        },
        platform: "darwin",
      },
    );
    expect(inventory.find((item) => item.id === "qoder")?.paths.rules).toBe(
      path.join(validIntlRoot, "INTL.md"),
    );
    expect(inventory.find((item) => item.id === "qoder-cn")?.paths.rules).toBe(
      path.join(validCnRoot, "CUSTOM.md"),
    );
  });

  it("blocks config filenames and structured config extensions in context.fileName and preserves settings.json untouched", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ph-qoder-cfg-"));
    tempRoots.push(tempDir);

    const rootDir = path.join(tempDir, ".qoder-cn");
    fs.mkdirSync(rootDir, { recursive: true });
    const qoderCn = getPlatformById("qoder-cn")!;
    const protectedNames = collectProtectedContextRuleFileNames(qoderCn);

    expect(isSafeContextRuleFileName("settings.json", protectedNames)).toBe(false);
    expect(isSafeContextRuleFileName("SETTINGS.JSON", protectedNames)).toBe(false);
    expect(isSafeContextRuleFileName("mcp.jsonc", protectedNames)).toBe(false);
    expect(isSafeContextRuleFileName("config.yaml", protectedNames)).toBe(false);
    expect(isSafeContextRuleFileName("config.YML", protectedNames)).toBe(false);
    expect(isSafeContextRuleFileName("config.toml", protectedNames)).toBe(false);
    expect(isSafeContextRuleFileName("CUSTOM.md", protectedNames)).toBe(true);

    const originalSettings = JSON.stringify(
      {
        context: { fileName: "settings.json" },
        model: { name: "qwen-max" },
        mcpServers: { demo: { command: "node" } },
      },
      null,
      2,
    );
    const settingsPath = path.join(rootDir, "settings.json");
    fs.writeFileSync(settingsPath, originalSettings, "utf8");

    expect(
      resolveSettingsContextRuleFileName(
        rootDir,
        "settings.json",
        "AGENTS.md",
        protectedNames,
      ),
    ).toBe("AGENTS.md");

    // rules scan/save 写入 AGENTS.md，原 settings.json 零改动
    const dbPath = path.join(tempDir, "data", "prompthub.db");
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    configureRuntimePaths({ userDataPath: tempDir });
    const db = initDatabase(dbPath);
    const env: NodeJS.ProcessEnv = { QODERCN_CONFIG_DIR: rootDir };
    const service = createRulesWorkspaceService({
      getRulesDir,
      createRuleDb: () => new RuleDB(db),
      getPlatformRootDir: (platform) =>
        getDefaultPlatformRootDir(platform, "darwin", env, tempDir),
      getPlatformGlobalRulePath: (platform) =>
        getDefaultPlatformGlobalRulePath(platform, "darwin", env, tempDir),
    });

    const saved = await service.saveRuleContent(
      "qoder-cn-global",
      "# Safe fallback rule\n",
    );
    expect(saved.targetPath).toBe(path.join(rootDir, "AGENTS.md"));
    expect(fs.readFileSync(path.join(rootDir, "AGENTS.md"), "utf8")).toBe(
      "# Safe fallback rule\n",
    );
    expect(fs.readFileSync(settingsPath, "utf8")).toBe(originalSettings);
  });

  it("prioritizes persisted custom root over QODERCN_CONFIG_DIR in coreRulesWorkspaceService scan and save", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ph-qoder-override-"));
    tempRoots.push(tempDir);

    const oldEnvRoot = path.join(tempDir, "old-env-qoder-cn");
    const customNewRoot = path.join(tempDir, "custom-new-qoder-cn");
    fs.mkdirSync(oldEnvRoot, { recursive: true });
    fs.mkdirSync(customNewRoot, { recursive: true });
    fs.writeFileSync(
      path.join(oldEnvRoot, "settings.json"),
      JSON.stringify({ context: { fileName: "OLD_ENV.md" } }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(customNewRoot, "settings.json"),
      JSON.stringify({ context: { fileName: "CUSTOM.md" } }),
      "utf8",
    );

    vi.stubEnv("QODERCN_CONFIG_DIR", oldEnvRoot);
    const userDataDir = path.join(tempDir, "user-data");
    configureRuntimePaths({ userDataPath: userDataDir });
    const db = initDatabase(path.join(userDataDir, "data", "prompthub.db"));
    const repo = new AgentSettingsRepository(db);
    repo.setBuiltinOverride(
      "qoder-cn",
      { rootPath: customNewRoot },
      new Set(["qoder-cn"]),
    );

    const scanned = await coreRulesWorkspaceService.scanRuleDescriptors();
    const cnDescriptor = scanned.find((entry) => entry.id === "qoder-cn-global");
    expect(cnDescriptor?.targetPath).toBe(path.join(customNewRoot, "CUSTOM.md"));

    const saved = await coreRulesWorkspaceService.saveRuleContent(
      "qoder-cn-global",
      "# Saved to custom root\n",
    );
    expect(saved.targetPath).toBe(path.join(customNewRoot, "CUSTOM.md"));
    expect(fs.readFileSync(path.join(customNewRoot, "CUSTOM.md"), "utf8")).toBe(
      "# Saved to custom root\n",
    );
    expect(fs.existsSync(path.join(oldEnvRoot, "OLD_ENV.md"))).toBe(false);
    expect(fs.existsSync(path.join(oldEnvRoot, "CUSTOM.md"))).toBe(false);
  });

  it("falls back to AGENTS.md without failing rules scan when a Qoder root directory is unreadable (EACCES)", async () => {
    if (process.platform === "win32" || process.getuid?.() === 0) {
      return;
    }
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ph-qoder-perm-"));
    tempRoots.push(tempDir);

    const lockedRoot = path.join(tempDir, "locked-qoder");
    fs.mkdirSync(lockedRoot, { recursive: true });
    fs.writeFileSync(
      path.join(lockedRoot, "settings.json"),
      JSON.stringify({ context: { fileName: "LOCKED.md" } }),
      "utf8",
    );

    fs.chmodSync(lockedRoot, 0o000);
    try {
      expect(
        resolveSettingsContextRuleFileName(
          lockedRoot,
          "settings.json",
          "AGENTS.md",
        ),
      ).toBe("AGENTS.md");

      const userDataDir = path.join(tempDir, "user-data");
      configureRuntimePaths({ userDataPath: userDataDir });
      const db = initDatabase(path.join(userDataDir, "data", "prompthub.db"));
      const env: NodeJS.ProcessEnv = { QODER_CONFIG_DIR: lockedRoot };
      const service = createRulesWorkspaceService({
        getRulesDir,
        createRuleDb: () => new RuleDB(db),
        getPlatformRootDir: (platform) =>
          getDefaultPlatformRootDir(platform, "darwin", env, tempDir),
        getPlatformGlobalRulePath: (platform) =>
          getDefaultPlatformGlobalRulePath(platform, "darwin", env, tempDir),
      });

      const descriptors = await service.scanRuleDescriptors();
      expect(Array.isArray(descriptors)).toBe(true);
    } finally {
      fs.chmodSync(lockedRoot, 0o755);
    }
  });

  it("reads settings.json context.fileName safely and falls back to AGENTS.md on traversal, absolute paths, symlinks, or corrupt JSON", () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ph-qoder-ctx-"));
    tempRoots.push(tempDir);

    const rootDir = path.join(tempDir, ".qoder");
    fs.mkdirSync(rootDir, { recursive: true });
    const settingsPath = path.join(rootDir, "settings.json");

    // 默认不存在 settings.json 时回退 AGENTS.md
    expect(
      resolveSettingsContextRuleFileName(rootDir, "settings.json", "AGENTS.md"),
    ).toBe("AGENTS.md");

    // 合法字符串自定义文件名（含 JSONC 注释与尾逗号）
    fs.writeFileSync(
      settingsPath,
      '{\n  // custom rule file\n  "context": { "fileName": "TEAM_RULES.md", },\n}\n',
      "utf8",
    );
    expect(
      resolveSettingsContextRuleFileName(rootDir, "settings.json", "AGENTS.md"),
    ).toBe("TEAM_RULES.md");

    // 合法字符串数组跳过空白取首个有效项
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({ context: { fileName: ["  ", "QODER_GUIDE.md", "ALT.md"] } }),
      "utf8",
    );
    expect(
      resolveSettingsContextRuleFileName(rootDir, "settings.json", "AGENTS.md"),
    ).toBe("QODER_GUIDE.md");

    // 非法文件名（路径穿越、子目录、绝对路径、盘符、空串、非字符串）一律回退 AGENTS.md 且不抛错
    const unsafeValues: unknown[] = [
      "../escape.md",
      "..\\escape.md",
      "nested/RULES.md",
      "/etc/passwd",
      "C:\\Windows\\system.ini",
      "   ",
      ".",
      "..",
      ["../evil.md", "GOOD.md"],
      [123],
      null,
      42,
    ];
    for (const unsafeValue of unsafeValues) {
      fs.writeFileSync(
        settingsPath,
        JSON.stringify({ context: { fileName: unsafeValue } }),
        "utf8",
      );
      expect(
        resolveSettingsContextRuleFileName(rootDir, "settings.json", "AGENTS.md"),
      ).toBe("AGENTS.md");
    }

    expect(isSafeContextRuleFileName("CUSTOM.md")).toBe(true);
    expect(isSafeContextRuleFileName("../escape.md")).toBe(false);
    expect(isSafeContextRuleFileName("/abs/file.md")).toBe(false);
    expect(isSafeContextRuleFileName("C:rules.md")).toBe(false);

    // 损坏 JSON 回退 AGENTS.md 且不崩溃
    fs.writeFileSync(settingsPath, "{ broken json", "utf8");
    expect(
      resolveSettingsContextRuleFileName(rootDir, "settings.json", "AGENTS.md"),
    ).toBe("AGENTS.md");

    // 符号链接 settings.json 拒绝跟随并回退 AGENTS.md
    const outsideSettings = path.join(tempDir, "outside-settings.json");
    fs.writeFileSync(
      outsideSettings,
      JSON.stringify({ context: { fileName: "LEAKED.md" } }),
      "utf8",
    );
    fs.rmSync(settingsPath);
    fs.symlinkSync(outsideSettings, settingsPath);
    expect(
      resolveSettingsContextRuleFileName(rootDir, "settings.json", "AGENTS.md"),
    ).toBe("AGENTS.md");
  });

  it("keeps qoder and qoder-cn global Rules, Skills, and MCP completely isolated and fails closed on rule symlinks", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ph-qoder-iso-"));
    tempRoots.push(tempDir);

    const fakeHome = path.join(tempDir, "home");
    const intlRoot = path.join(fakeHome, ".qoder");
    const cnRoot = path.join(fakeHome, ".qoder-cn");
    fs.mkdirSync(intlRoot, { recursive: true });
    fs.mkdirSync(cnRoot, { recursive: true });

    // 国际版自定义 context.fileName，国内版保持默认 AGENTS.md
    fs.writeFileSync(
      path.join(intlRoot, "settings.json"),
      JSON.stringify({ context: { fileName: "QODER_CUSTOM.md" } }),
      "utf8",
    );
    fs.writeFileSync(path.join(cnRoot, "settings.json"), "{}", "utf8");

    const qoder = getPlatformById("qoder")!;
    const qoderCn = getPlatformById("qoder-cn")!;
    expect(RULE_PLATFORM_ORDER).toContain("qoder");
    expect(RULE_PLATFORM_ORDER).toContain("qoder-cn");
    expect(KNOWN_RULE_FILE_TEMPLATES["qoder-global"].platformId).toBe("qoder");
    expect(KNOWN_RULE_FILE_TEMPLATES["qoder-cn-global"].platformId).toBe(
      "qoder-cn",
    );

    const env: NodeJS.ProcessEnv = {
      QODER_CONFIG_DIR: intlRoot,
      QODERCN_CONFIG_DIR: cnRoot,
    };
    const expectedIntlRule = path.join(intlRoot, "QODER_CUSTOM.md");
    const expectedCnRule = path.join(cnRoot, "AGENTS.md");
    expect(getDefaultPlatformGlobalRulePath(qoder, "darwin", env, fakeHome)).toBe(
      expectedIntlRule,
    );
    expect(
      getDefaultPlatformGlobalRulePath(qoderCn, "darwin", env, fakeHome),
    ).toBe(expectedCnRule);

    // 1. Rules 工作区：双轨读写隔离、展示自定义文件名、软链 fail-closed
    const dbPath = path.join(tempDir, "data", "prompthub.db");
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    configureRuntimePaths({ userDataPath: tempDir });
    const db = initDatabase(dbPath);

    const service = createRulesWorkspaceService({
      getRulesDir,
      createRuleDb: () => new RuleDB(db),
      getPlatformRootDir: (platform) =>
        getDefaultPlatformRootDir(platform, "darwin", env, fakeHome),
      getPlatformGlobalRulePath: (platform) =>
        getDefaultPlatformGlobalRulePath(platform, "darwin", env, fakeHome),
    });

    const savedIntl = await service.saveRuleContent(
      "qoder-global",
      "# Qoder Intl Rules\n",
    );
    const savedCn = await service.saveRuleContent(
      "qoder-cn-global",
      "# Qoder CN Rules\n",
    );
    expect(savedIntl.syncStatus).toBe("synced");
    expect(savedIntl.name).toBe("QODER_CUSTOM.md");
    expect(savedCn.syncStatus).toBe("synced");
    expect(savedCn.name).toBe("AGENTS.md");
    expect(fs.readFileSync(expectedIntlRule, "utf8")).toBe("# Qoder Intl Rules\n");
    expect(fs.readFileSync(expectedCnRule, "utf8")).toBe("# Qoder CN Rules\n");

    const descriptors = await service.scanRuleDescriptors();
    const agents = buildManagedAgents({
      platforms: [
        {
          ...qoder,
          resolvedRootPath: intlRoot,
          resolvedGlobalRulePath: expectedIntlRule,
        },
        {
          ...qoderCn,
          resolvedRootPath: cnRoot,
          resolvedGlobalRulePath: expectedCnRule,
        },
      ],
      detectedPlatformIds: ["qoder", "qoder-cn"],
      pinnedPlatformIds: [],
      builtinOverrides: {},
      osKey: "darwin",
    });
    expect(
      findAgentGlobalRule(
        agents.find((entry) => entry.id === "qoder")!,
        descriptors,
      )?.id,
    ).toBe("qoder-global");
    expect(
      findAgentGlobalRule(
        agents.find((entry) => entry.id === "qoder-cn")!,
        descriptors,
      )?.id,
    ).toBe("qoder-cn-global");

    // 软链 fail-closed 防护：目标为软链时拒绝读写、部署与采用外部版本
    const decoy = path.join(tempDir, "outside-qoder-secret.txt");
    fs.writeFileSync(decoy, "SECRET_DO_NOT_READ", "utf8");
    fs.rmSync(expectedCnRule);
    fs.symlinkSync(decoy, expectedCnRule);

    await expect(
      service.resolveRuleConflict("qoder-cn-global", "use-target"),
    ).rejects.toThrow(/symbolic link/i);
    const blockedSave = await service.saveRuleContent(
      "qoder-cn-global",
      "# Must not overwrite decoy\n",
    );
    expect(blockedSave.syncStatus).toBe("sync-error");
    expect(fs.readFileSync(decoy, "utf8")).toBe("SECRET_DO_NOT_READ");
    await expect(service.deployRuleContent("qoder-cn-global")).rejects.toThrow(
      /symbolic link/i,
    );

    // 2. Skills 双轨独立安装互不干扰
    const managedSkillsRoot = path.join(tempDir, "managed-skills");
    const skillSourceDir = path.join(managedSkillsRoot, "qoder-helper");
    fs.mkdirSync(skillSourceDir, { recursive: true });
    const skillContent =
      "---\nname: qoder-helper\ndescription: Qoder helper\n---\nHelp.\n";
    fs.writeFileSync(
      path.join(skillSourceDir, "SKILL.md"),
      skillContent,
      "utf8",
    );
    const skillService = createSkillPlatformService({
      getSupportedPlatforms: () => [qoder, qoderCn],
      getPlatformRootDir: (platform) =>
        getDefaultPlatformRootDir(platform, "darwin", env, fakeHome),
      getPlatformSkillsDir: (platform) =>
        path.join(
          getDefaultPlatformRootDir(platform, "darwin", env, fakeHome),
          platform.skillsRelativePath,
        ),
      saveContentToLocalRepo: async () => skillSourceDir,
      getSkillsDirAccessor: () => managedSkillsRoot,
      initSkillsDir: async () => undefined,
    });
    const skillIdentity = {
      id: "skill-qoder-1",
      name: "qoder-helper",
      local_repo_path: skillSourceDir,
    };
    await skillService.installSkillMdForSkill(
      skillIdentity,
      skillContent,
      "qoder-cn",
      skillSourceDir,
    );
    expect(fs.existsSync(path.join(cnRoot, "skills", "qoder-helper"))).toBe(true);
    expect(fs.existsSync(path.join(intlRoot, "skills", "qoder-helper"))).toBe(
      false,
    );

    // 3. MCP 双轨 settings.json 独立写入与状态隔离
    const storage = createMcpTestStorage();
    try {
      const presets = getMcpTargetPresets(fakeHome, "darwin", env, {});
      const intlPreset = presets.find((entry) => entry.id === "qoder")!;
      const cnPreset = presets.find((entry) => entry.id === "qoder-cn")!;
      expect(intlPreset.path).toBe(path.join(intlRoot, "settings.json"));
      expect(cnPreset.path).toBe(path.join(cnRoot, "settings.json"));

      const mcpService = new CoreMcpLibraryService(storage.options);
      const server = mcpService.createServer({
        name: "qoder-cn-only-mcp",
        transport: "stdio",
        command: "node",
        args: ["server.js"],
      });
      mcpService.apply({
        target: cnPreset.target,
        scope: cnPreset.scope,
        path: cnPreset.path,
        serverIds: [server.id],
      });
      const statuses = mcpService.getTargetStatus([intlPreset, cnPreset]);
      expect(statuses[0].serverNames).not.toContain("qoder-cn-only-mcp");
      expect(statuses[1].serverNames).toContain("qoder-cn-only-mcp");
    } finally {
      storage.dispose();
    }
  });
});
