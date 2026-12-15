/** @vitest-environment node */
import path from "node:path";
import { expect, it } from "vitest";
import { AGENT_DEFINITIONS } from "@prompthub/shared/constants/agent-definitions";
import {
  getPlatformMcpRelativePath,
  getPlatformRootEnvironmentVariables,
} from "@prompthub/shared/constants/platforms";
import { getDefaultPlatformRootDir } from "@prompthub/core/platform-paths";
import { resolveAgentPlatformRoot } from "@prompthub/core/agent-management/agent-inventory";
import { getMcpTargetPresets } from "@prompthub/core/mcp-target-presets";
import { createAgentUsageService } from "../../../src/main/services/agent-usage-service";

const hostPlatform = process.platform;
const POSIX_HOME = "/fixture/home";
const POSIX_ENVIRONMENT_ROOT = "/fixture/environment";
const WINDOWS_HOME = "C:\\fixture\\home";
const WINDOWS_ENVIRONMENT_ROOT = "C:\\fixture\\environment";
const POSIX_CONTRACT_PLATFORMS: readonly NodeJS.Platform[] = [
  "darwin",
  "linux",
];

function getPlatformFixtureHome(targetPlatform: NodeJS.Platform): string {
  if (targetPlatform === "win32") {
    return WINDOWS_HOME;
  }
  return POSIX_HOME;
}

function getPlatformFixtureSelectedRoot(
  targetPlatform: NodeJS.Platform,
  id: string,
): string {
  if (targetPlatform === "win32") {
    return path.win32.join("C:\\fixture\\selected", id);
  }
  return path.posix.join("/fixture/selected", id);
}

function getPlatformFixtureEnvRoot(targetPlatform: NodeJS.Platform): string {
  if (targetPlatform === "win32") {
    return WINDOWS_ENVIRONMENT_ROOT;
  }
  return POSIX_ENVIRONMENT_ROOT;
}

function getPlatformPathApi(
  targetPlatform: NodeJS.Platform,
): path.PlatformPath {
  if (targetPlatform === "win32") {
    return path.win32;
  }
  return path.posix;
}

function createPlatformEnvironment(
  targetPlatform: NodeJS.Platform,
  extra: NodeJS.ProcessEnv = {},
): NodeJS.ProcessEnv {
  const homeDir = getPlatformFixtureHome(targetPlatform);
  if (targetPlatform === "win32") {
    return {
      HOME: homeDir,
      USERPROFILE: homeDir,
      APPDATA: path.win32.join(homeDir, "AppData", "Roaming"),
      LOCALAPPDATA: path.win32.join(homeDir, "AppData", "Local"),
      ...extra,
    };
  }
  return {
    HOME: homeDir,
    ...extra,
  };
}

const hostHome = getPlatformFixtureHome(hostPlatform);

it.each(
  AGENT_DEFINITIONS.map(({ platform }) => [platform.id, platform] as const),
)(
  "%s preserves explicit root precedence across core discovery and presets",
  async (id, platform) => {
    const root = getPlatformFixtureSelectedRoot(hostPlatform, id);
    const envVars = getPlatformRootEnvironmentVariables(platform);
    const extraEnv: NodeJS.ProcessEnv = {};
    for (const variableName of envVars) {
      extraEnv[variableName] = getPlatformFixtureEnvRoot(hostPlatform);
    }
    const environment = createPlatformEnvironment(hostPlatform, extraEnv);
    expect(
      getDefaultPlatformRootDir(
        platform,
        hostPlatform,
        environment,
        hostHome,
        root,
      ),
    ).toBe(root);
    expect(
      await resolveAgentPlatformRoot(
        platform,
        { rootPath: root },
        { environment, platform: hostPlatform },
      ),
    ).toBe(root);
    const preset = getMcpTargetPresets(hostHome, hostPlatform, environment, {
      [id]: { rootPath: root, mcpRelativePath: "selected-mcp.json" },
    }).find((p) => p.id === id);
    if (preset) {
      expect(preset.path).toBe(path.join(root, "selected-mcp.json"));
    }

    const winRoot = getPlatformFixtureSelectedRoot("win32", id);
    const winExtraEnv: NodeJS.ProcessEnv = {};
    for (const variableName of envVars) {
      winExtraEnv[variableName] = WINDOWS_ENVIRONMENT_ROOT;
    }
    const winEnv = createPlatformEnvironment("win32", winExtraEnv);
    expect(
      getDefaultPlatformRootDir(
        platform,
        "win32",
        winEnv,
        WINDOWS_HOME,
        winRoot,
      ),
    ).toBe(winRoot);
    expect(
      await resolveAgentPlatformRoot(
        platform,
        { rootPath: winRoot },
        { environment: winEnv, platform: "win32" },
      ),
    ).toBe(winRoot);
    const winPreset = getMcpTargetPresets(WINDOWS_HOME, "win32", winEnv, {
      [id]: { rootPath: winRoot, mcpRelativePath: "selected-mcp.json" },
    }).find((p) => p.id === id);
    if (winPreset) {
      expect(winPreset.path).toBe(
        path.win32.join(winRoot, "selected-mcp.json"),
      );
      expect(winPreset.path).not.toContain("/");
    }
  },
);

it.each(
  AGENT_DEFINITIONS.flatMap(({ platform }) =>
    getPlatformRootEnvironmentVariables(platform).map(
      (variableName) => [platform.id, variableName, platform] as const,
    ),
  ),
)(
  "%s (%s) uses the same environment root across core discovery and MCP",
  async (id, variableName, platform) => {
    const environment = createPlatformEnvironment(hostPlatform, {
      [variableName]: getPlatformFixtureEnvRoot(hostPlatform),
    });
    const root = await resolveAgentPlatformRoot(platform, undefined, {
      environment,
    });
    expect(
      getDefaultPlatformRootDir(platform, hostPlatform, environment, hostHome),
    ).toBe(root);
    const preset = getMcpTargetPresets(
      hostHome,
      hostPlatform,
      environment,
    ).find((p) => p.id === id);
    const relativePath = getPlatformMcpRelativePath(platform, true);
    if (preset && relativePath) {
      expect(preset.path).toBe(path.join(root, relativePath));
    }

    const contractPlatforms: readonly NodeJS.Platform[] = [
      ...POSIX_CONTRACT_PLATFORMS,
      "win32",
    ];
    for (const targetPlatform of contractPlatforms) {
      const targetHome = getPlatformFixtureHome(targetPlatform);
      const targetEnv = createPlatformEnvironment(targetPlatform, {
        [variableName]: getPlatformFixtureEnvRoot(targetPlatform),
      });
      const targetPathApi = getPlatformPathApi(targetPlatform);
      const targetRoot = await resolveAgentPlatformRoot(platform, undefined, {
        environment: targetEnv,
        platform: targetPlatform,
      });
      expect(
        getDefaultPlatformRootDir(
          platform,
          targetPlatform,
          targetEnv,
          targetHome,
        ),
      ).toBe(targetRoot);
      const targetPreset = getMcpTargetPresets(
        targetHome,
        targetPlatform,
        targetEnv,
      ).find((p) => p.id === id);
      if (targetPreset && relativePath) {
        expect(targetPreset.path).toBe(
          targetPathApi.join(targetRoot, relativePath),
        );
      }
    }
  },
);

it("preserves Qwen's declared relative environment-root contract", async () => {
  const platform = AGENT_DEFINITIONS.find(
    (d) => d.platform.id === "qwen",
  )!.platform;
  const environment = createPlatformEnvironment(hostPlatform, {
    QWEN_HOME: "relative-qwen",
  });
  const expected = path.resolve("relative-qwen");
  expect(
    getDefaultPlatformRootDir(platform, hostPlatform, environment, hostHome),
  ).toBe(expected);
  expect(
    await resolveAgentPlatformRoot(platform, undefined, {
      environment,
      platform: hostPlatform,
    }),
  ).toBe(expected);
  expect(
    getMcpTargetPresets(hostHome, hostPlatform, environment).find(
      (p) => p.id === "qwen",
    )?.path,
  ).toBe(path.join(expected, "settings.json"));
});

it("does not move separate application targets or claude-desktop when claude root moves", () => {
  const overrides = Object.fromEntries(
    AGENT_DEFINITIONS.map(({ platform }) => [
      platform.id,
      { rootPath: `/selected/${platform.id}` },
    ]),
  );
  const before = getMcpTargetPresets(POSIX_HOME, "darwin", {});
  const after = getMcpTargetPresets(POSIX_HOME, "darwin", {}, overrides);
  for (const id of ["vscode"]) {
    expect(before.some((p) => p.id === id)).toBe(true);
    expect(after.find((p) => p.id === id)).toEqual(
      before.find((p) => p.id === id),
    );
  }
  const afterOnlyClaude = getMcpTargetPresets(POSIX_HOME, "darwin", {}, {
    claude: { rootPath: "/selected/claude" },
  });
  expect(afterOnlyClaude.find((p) => p.id === "claude-desktop")).toEqual(
    before.find((p) => p.id === "claude-desktop"),
  );
  expect(after.find((p) => p.id === "claude-desktop")?.path).toBe(
    "/selected/claude-desktop/claude_desktop_config.json",
  );
});

it("scopes Codex quota cache and its read to the captured selected root", async () => {
  const accountARoot = path.join(hostHome, "account-a");
  const accountBRoot = path.join(hostHome, "account-b");
  let root = accountARoot;
  const reads: string[] = [];
  const service = createAgentUsageService({
    resolveConfigRoot: () => root,
    pathExists: async () => true,
    readFile: async (file) => {
      reads.push(file);
      if (file.endsWith("config.toml")) {
        return "";
      }
      return JSON.stringify({ tokens: { access_token: path.dirname(file) } });
    },
    fetchImpl: async (_url, init) =>
      new Response(
        JSON.stringify({
          plan_type: new Headers(init?.headers).get("Authorization"),
        }),
      ),
  });
  expect((await service.getUsage("codex")).plan).toBe(`Bearer ${accountARoot}`);
  const count = reads.length;
  await service.getUsage("codex");
  expect(reads).toHaveLength(count);
  root = accountBRoot;
  expect((await service.getUsage("codex")).plan).toBe(`Bearer ${accountBRoot}`);
  expect(reads).toContain(path.join(accountBRoot, "auth.json"));
});
