import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  createRulesWorkspaceService,
  getMcpTargetPresets,
  RuleStorageDB,
} from "@prompthub/core";
import { closeDatabase, DatabaseAdapter, SCHEMA } from "@prompthub/db";
import {
  DEFAULT_SKILL_PLATFORM_ORDER,
  getPlatformById,
} from "@prompthub/shared/constants/platforms";
import {
  KNOWN_RULE_FILE_TEMPLATES,
  RULE_PLATFORM_ORDER,
} from "@prompthub/shared/constants/rules";
import { detectInstalledPlatforms } from "../../../src/main/services/skill-installer-platform";
import { invalidateCustomPathsCache } from "../../../src/main/services/skill-installer-utils";
import { resetRuntimePaths } from "../../../src/main/runtime-paths";
import { initializeAgentSettingsFixture } from "../../helpers/agent-settings";

function makePlist(bundleId: string): string {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<plist version="1.0"><dict>',
    "<key>CFBundleIdentifier</key>",
    `<string>${bundleId}</string>`,
    "</dict></plist>",
  ].join("");
}

describe("WorkBuddy & WorkBuddy AI calibration", () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "prompthub-workbuddy-"));
    initializeAgentSettingsFixture(root);
  });

  afterEach(() => {
    closeDatabase();
    resetRuntimePaths();
    invalidateCustomPathsCache();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("exposes calibrated definitions, MCP presets, and global rule templates for both builds", () => {
    const cn = getPlatformById("workbuddy");
    const intl = getPlatformById("workbuddy-ai");
    expect(cn).toMatchObject({
      id: "workbuddy",
      rootEnvironmentVariable: "WORKBUDDY_CONFIG_DIR",
      macBundleId: "com.tencent.workbuddy.mac",
      skillsRelativePath: "skills",
      mcpRelativePath: "mcp.json",
      globalRuleFile: "app/app-config.json",
      globalRuleJsonField: "personalization.customPrompt",
      configFiles: ["mcp.json", "models.json", "app/app-config.json"],
    });
    expect(intl).toMatchObject({
      id: "workbuddy-ai",
      macBundleId: "com.workbuddy.workbuddy-ai",
      skillsRelativePath: "skills",
      mcpRelativePath: "mcp.json",
      globalRuleFile: "app/app-config.json",
      globalRuleJsonField: "personalization.customPrompt",
      configFiles: ["mcp.json", "models.json", "app/app-config.json"],
    });
    expect(intl?.rootEnvironmentVariable).toBeUndefined();
    expect(DEFAULT_SKILL_PLATFORM_ORDER).toContain("workbuddy");
    expect(DEFAULT_SKILL_PLATFORM_ORDER).toContain("workbuddy-ai");
    expect(RULE_PLATFORM_ORDER).toContain("workbuddy");
    expect(RULE_PLATFORM_ORDER).toContain("workbuddy-ai");
    expect(KNOWN_RULE_FILE_TEMPLATES["workbuddy-global"]).toMatchObject({
      platformId: "workbuddy",
      name: "app-config.json",
    });
    expect(KNOWN_RULE_FILE_TEMPLATES["workbuddy-ai-global"]).toMatchObject({
      platformId: "workbuddy-ai",
      name: "app-config.json",
    });

    const presets = getMcpTargetPresets("/Users/test", "darwin", {
      WORKBUDDY_CONFIG_DIR: "/Users/test/custom-wb",
    });
    const cnPreset = presets.find((entry) => entry.id === "workbuddy");
    const intlPreset = presets.find((entry) => entry.id === "workbuddy-ai");
    expect(cnPreset?.path).toBe("/Users/test/custom-wb/mcp.json");
    expect(intlPreset?.path).toBe("/Users/test/.workbuddy-ai/mcp.json");
  });

  it("detects WorkBuddy builds on macOS strictly by CFBundleIdentifier instead of leftover folders", async () => {
    const leftoverFolders = new Set([
      path.join(os.homedir(), ".workbuddy"),
      path.join(os.homedir(), ".workbuddy-ai"),
    ]);

    const onlyFoldersDetected = await detectInstalledPlatforms({
      targetPlatform: "darwin",
      pathExists: vi.fn(async (candidate: string) =>
        leftoverFolders.has(candidate),
      ),
      resolveExecutable: vi.fn().mockResolvedValue(null),
      readFile: vi.fn().mockRejectedValue(new Error("ENOENT")),
    });
    expect(onlyFoldersDetected).not.toContain("workbuddy");
    expect(onlyFoldersDetected).not.toContain("workbuddy-ai");

    // Wrong bundle ID under WorkBuddy.app must not be accepted.
    const wrongBundleDetected = await detectInstalledPlatforms({
      targetPlatform: "darwin",
      pathExists: vi.fn(
        async (candidate: string) =>
          candidate === "/Applications/WorkBuddy.app/Contents/Info.plist",
      ),
      resolveExecutable: vi.fn().mockResolvedValue(null),
      readFile: vi.fn(async () => makePlist("com.example.other")),
    });
    expect(wrongBundleDetected).not.toContain("workbuddy");

    // WorkBuddy AI.app alone detects only workbuddy-ai.
    const intlDetected = await detectInstalledPlatforms({
      targetPlatform: "darwin",
      pathExists: vi.fn(
        async (candidate: string) =>
          candidate === "/Applications/WorkBuddy AI.app/Contents/Info.plist",
      ),
      resolveExecutable: vi.fn().mockResolvedValue(null),
      readFile: vi.fn(async () => makePlist("com.workbuddy.workbuddy-ai")),
    });
    expect(intlDetected).toContain("workbuddy-ai");
    expect(intlDetected).not.toContain("workbuddy");

    // WorkBuddy.app in ~/Applications detects only workbuddy.
    const userAppPlist = path.join(
      os.homedir(),
      "Applications",
      "WorkBuddy.app",
      "Contents",
      "Info.plist",
    );
    const cnDetected = await detectInstalledPlatforms({
      targetPlatform: "darwin",
      pathExists: vi.fn(async (candidate: string) => candidate === userAppPlist),
      resolveExecutable: vi.fn().mockResolvedValue(null),
      readFile: vi.fn(async () => makePlist("com.tencent.workbuddy.mac")),
    });
    expect(cnDetected).toContain("workbuddy");
    expect(cnDetected).not.toContain("workbuddy-ai");

    // On Linux, fallback folder detection remains active (using the configured isolated root).
    const linuxIntlRoot = path.join(root, "agent-homes", "workbuddy-ai");
    const linuxDetected = await detectInstalledPlatforms({
      targetPlatform: "linux",
      pathExists: vi.fn(async (candidate: string) => candidate === linuxIntlRoot),
      resolveExecutable: vi.fn().mockResolvedValue(null),
      readFile: vi.fn().mockRejectedValue(new Error("ENOENT")),
    });
    expect(linuxDetected).toContain("workbuddy-ai");
    expect(linuxDetected).not.toContain("workbuddy");

    // XML comments containing a fake CFBundleIdentifier must not trigger a false positive.
    const commentedPlist = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<plist version="1.0"><dict>',
      "<!-- <key>CFBundleIdentifier</key><string>com.tencent.workbuddy.mac</string> -->",
      "<key>CFBundleIdentifier</key><string>com.example.spoof</string>",
      "</dict></plist>",
    ].join("");
    const commentSpoofDetected = await detectInstalledPlatforms({
      targetPlatform: "darwin",
      pathExists: vi.fn(
        async (candidate: string) =>
          candidate === "/Applications/WorkBuddy.app/Contents/Info.plist",
      ),
      resolveExecutable: vi.fn().mockResolvedValue(null),
      readFile: vi.fn(async () => commentedPlist),
    });
    expect(commentSpoofDetected).not.toContain("workbuddy");

    // Binary plist header ("bplist00") delegates to binary plist parser and matches accurately.
    const binaryPlistDetected = await detectInstalledPlatforms({
      targetPlatform: "darwin",
      pathExists: vi.fn(
        async (candidate: string) =>
          candidate === "/Applications/WorkBuddy AI.app/Contents/Info.plist",
      ),
      resolveExecutable: vi.fn().mockResolvedValue(null),
      readFileBuffer: vi.fn(async () => Buffer.from("bplist00mock", "ascii")),
      parseBinaryPlist: vi.fn(async () => "com.workbuddy.workbuddy-ai"),
    });
    expect(binaryPlistDetected).toContain("workbuddy-ai");
    expect(binaryPlistDetected).not.toContain("workbuddy");

    // On macOS, verify the real plutil binary plist reader against a genuine binary1 plist file.
    if (process.platform === "darwin" && fs.existsSync("/usr/bin/plutil")) {
      const binaryPlistFile = path.join(root, "Info.plist");
      fs.writeFileSync(
        binaryPlistFile,
        makePlist("com.tencent.workbuddy.mac"),
        "utf8",
      );
      execFileSync("/usr/bin/plutil", ["-convert", "binary1", binaryPlistFile]);
      const realBinaryBytes = fs.readFileSync(binaryPlistFile);
      expect(realBinaryBytes.subarray(0, 6).toString("ascii")).toBe("bplist");

      const realBinaryDetected = await detectInstalledPlatforms({
        targetPlatform: "darwin",
        pathExists: vi.fn(
          async (candidate: string) =>
            candidate === "/Applications/WorkBuddy.app/Contents/Info.plist",
        ),
        resolveExecutable: vi.fn().mockResolvedValue(null),
        readFileBuffer: vi.fn(async () => realBinaryBytes),
        parseBinaryPlist: async () => {
          const converted = execFileSync(
            "/usr/bin/plutil",
            ["-convert", "json", "-o", "-", binaryPlistFile],
            { encoding: "utf8" },
          );
          const parsed = JSON.parse(converted) as {
            CFBundleIdentifier?: string;
          };
          return parsed.CFBundleIdentifier ?? null;
        },
      });
      expect(realBinaryDetected).toContain("workbuddy");
    }
  });

  it("reads, writes, clears, and fails closed on personalization.customPrompt inside app/app-config.json", async () => {
    const dbPath = path.join(root, "rules.sqlite");
    const database = new DatabaseAdapter(dbPath);
    try {
      database.exec(SCHEMA);
      const rulesDir = path.join(root, "managed-rules");
      fs.mkdirSync(rulesDir, { recursive: true });
      const ruleDb = new RuleStorageDB(database, {
        rootPath: root,
        rulesRoot: rulesDir,
        ownerUserId: "local",
      });
      const targetRoots: Record<string, string> = {
        workbuddy: path.join(root, "wb-cn"),
        "workbuddy-ai": path.join(root, "wb-intl"),
      };
      const service = createRulesWorkspaceService({
        getRulesDir: () => rulesDir,
        createRuleDb: () => ruleDb,
        getPlatformGlobalRulePath: (platform) => {
          const base = targetRoots[platform.id] ?? path.join(root, platform.id);
          if (!platform.globalRuleFile) {
            return null;
          }
          return path.join(base, platform.globalRuleFile);
        },
        getPlatformRootDir: (platform) =>
          targetRoots[platform.id] ?? path.join(root, platform.id),
      });

      const cnConfigPath = path.join(
        targetRoots.workbuddy,
        "app",
        "app-config.json",
      );
      fs.mkdirSync(path.dirname(cnConfigPath), { recursive: true });
      fs.writeFileSync(
        cnConfigPath,
        JSON.stringify(
          {
            theme: "dark",
            personalization: {
              language: "zh-CN",
              customPrompt: "Initial prompt",
            },
          },
          null,
          2,
        ),
        "utf8",
      );

      // Materializes existing personalization.customPrompt from app/app-config.json.
      const initial = await service.readRuleContent("workbuddy-global");
      expect(initial.content).toBe("Initial prompt");
      expect(initial.syncStatus).toBe("synced");

      // Saving updates only personalization.customPrompt and preserves all other keys.
      const saved = await service.saveRuleContent(
        "workbuddy-global",
        "Answer concisely in Chinese.",
      );
      expect(saved.syncStatus).toBe("synced");
      const afterSave = JSON.parse(fs.readFileSync(cnConfigPath, "utf8")) as {
        theme: string;
        personalization: { language: string; customPrompt?: string };
      };
      expect(afterSave).toEqual({
        theme: "dark",
        personalization: {
          language: "zh-CN",
          customPrompt: "Answer concisely in Chinese.",
        },
      });

      // Clearing removes personalization.customPrompt while preserving other personalization keys.
      await service.saveRuleContent("workbuddy-global", "");
      const afterClear = JSON.parse(fs.readFileSync(cnConfigPath, "utf8")) as {
        theme: string;
        personalization: { language: string; customPrompt?: string };
      };
      expect(afterClear).toEqual({
        theme: "dark",
        personalization: { language: "zh-CN" },
      });

      // WorkBuddy AI starting from a file with only customPrompt prunes empty personalization on clear.
      const intlConfigPath = path.join(
        targetRoots["workbuddy-ai"],
        "app",
        "app-config.json",
      );
      fs.mkdirSync(path.dirname(intlConfigPath), { recursive: true });
      fs.writeFileSync(
        intlConfigPath,
        JSON.stringify({ theme: "light" }, null, 2),
        "utf8",
      );
      await service.saveRuleContent("workbuddy-ai-global", "English only.");
      expect(
        JSON.parse(fs.readFileSync(intlConfigPath, "utf8")),
      ).toEqual({
        theme: "light",
        personalization: { customPrompt: "English only." },
      });
      await service.saveRuleContent("workbuddy-ai-global", "");
      expect(JSON.parse(fs.readFileSync(intlConfigPath, "utf8"))).toEqual({
        theme: "light",
      });

      // Fail-closed: invalid JSON is never overwritten and reports sync-error.
      const corruptedRaw = "{ not-valid-json";
      fs.writeFileSync(cnConfigPath, corruptedRaw, "utf8");
      const failedSave = await service.saveRuleContent(
        "workbuddy-global",
        "Should not clobber",
      );
      expect(failedSave.syncStatus).toBe("sync-error");
      expect(fs.readFileSync(cnConfigPath, "utf8")).toBe(corruptedRaw);

      // Fail-closed: non-string personalization.customPrompt is never overwritten (number and null).
      const nonStringRaw = JSON.stringify(
        { personalization: { customPrompt: 42 } },
        null,
        2,
      );
      fs.writeFileSync(cnConfigPath, nonStringRaw, "utf8");
      const nonStringSave = await service.saveRuleContent(
        "workbuddy-global",
        "Still should not clobber",
      );
      expect(nonStringSave.syncStatus).toBe("sync-error");
      expect(fs.readFileSync(cnConfigPath, "utf8")).toBe(nonStringRaw);

      const nullFieldRaw = JSON.stringify(
        { theme: "dark", personalization: { customPrompt: null } },
        null,
        2,
      );
      fs.writeFileSync(cnConfigPath, nullFieldRaw, "utf8");
      const nullFieldSave = await service.saveRuleContent(
        "workbuddy-global",
        "Must not clobber null field",
      );
      expect(nullFieldSave.syncStatus).toBe("sync-error");
      expect(fs.readFileSync(cnConfigPath, "utf8")).toBe(nullFieldRaw);

      // Fail-closed: existing blank/whitespace-only file is invalid JSON and must not be overwritten.
      const blankRaw = "   \n\t\n";
      fs.writeFileSync(cnConfigPath, blankRaw, "utf8");
      const blankSave = await service.saveRuleContent(
        "workbuddy-global",
        "Must not clobber blank file",
      );
      expect(blankSave.syncStatus).toBe("sync-error");
      expect(fs.readFileSync(cnConfigPath, "utf8")).toBe(blankRaw);

      // Fail-closed: invalid UTF-8 byte sequence must not be decoded with U+FFFD or overwritten.
      const invalidUtf8Bytes = Buffer.from([
        0x7b, 0x22, 0x61, 0x22, 0x3a, 0x22, 0xff, 0xfe, 0x22, 0x7d,
      ]);
      fs.writeFileSync(cnConfigPath, invalidUtf8Bytes);
      const invalidUtf8Save = await service.saveRuleContent(
        "workbuddy-global",
        "Must not clobber non-UTF8 bytes",
      );
      expect(invalidUtf8Save.syncStatus).toBe("sync-error");
      expect(fs.readFileSync(cnConfigPath).equals(invalidUtf8Bytes)).toBe(true);

      // Creating from a non-existent file still succeeds cleanly.
      fs.unlinkSync(cnConfigPath);
      const createdFresh = await service.saveRuleContent(
        "workbuddy-global",
        "Fresh config file",
      );
      expect(createdFresh.syncStatus).toBe("synced");
      expect(JSON.parse(fs.readFileSync(cnConfigPath, "utf8"))).toEqual({
        personalization: { customPrompt: "Fresh config file" },
      });
    } finally {
      database.close();
    }
  });
});
