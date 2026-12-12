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

const home = "/fixture/home";
const hostPlatform = process.platform;
const POSIX_CONTRACT_PLATFORMS: readonly NodeJS.Platform[] = [
  "darwin",
  "linux",
];

it.each(
  AGENT_DEFINITIONS.map(({ platform }) => [platform.id, platform] as const),
)(
  "%s preserves explicit root precedence across core discovery and presets",
  async (id, platform) => {
    const root = `/fixture/selected/${id}`;
    const envVars = getPlatformRootEnvironmentVariables(platform);
    const environment: NodeJS.ProcessEnv = { HOME: home };
    for (const variableName of envVars) {
      environment[variableName] = "/fixture/environment";
    }
    expect(
      getDefaultPlatformRootDir(platform, hostPlatform, environment, home, root),
    ).toBe(root);
    expect(
      await resolveAgentPlatformRoot(
        platform,
        { rootPath: root },
        { environment, platform: hostPlatform },
      ),
    ).toBe(root);
    const preset = getMcpTargetPresets(home, hostPlatform, environment, {
      [id]: { rootPath: root, mcpRelativePath: "selected-mcp.json" },
    }).find((p) => p.id === id);
    if (preset) {
      expect(preset.path).toBe(path.join(root, "selected-mcp.json"));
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
    const environment = {
      HOME: home,
      [variableName]: "/fixture/environment",
    };
    const root = await resolveAgentPlatformRoot(platform, undefined, {
      environment,
    });
    expect(
      getDefaultPlatformRootDir(platform, hostPlatform, environment, home),
    ).toBe(root);
    const preset = getMcpTargetPresets(home, hostPlatform, environment).find(
      (p) => p.id === id,
    );
    const relativePath = getPlatformMcpRelativePath(platform, true);
    if (preset && relativePath) {
      expect(preset.path).toBe(path.join(root, relativePath));
    }

    for (const targetPlatform of POSIX_CONTRACT_PLATFORMS) {
      const targetRoot = await resolveAgentPlatformRoot(platform, undefined, {
        environment,
        platform: targetPlatform,
      });
      expect(
        getDefaultPlatformRootDir(platform, targetPlatform, environment, home),
      ).toBe(targetRoot);
      const targetPreset = getMcpTargetPresets(
        home,
        targetPlatform,
        environment,
      ).find((p) => p.id === id);
      if (targetPreset && relativePath) {
        expect(targetPreset.path).toBe(path.join(targetRoot, relativePath));
      }
    }
  },
);

it("preserves Qwen's declared relative environment-root contract", async () => {
  const platform = AGENT_DEFINITIONS.find(
    (d) => d.platform.id === "qwen",
  )!.platform;
  const environment = { HOME: home, QWEN_HOME: "relative-qwen" };
  const expected = path.resolve("relative-qwen");
  expect(
    getDefaultPlatformRootDir(platform, hostPlatform, environment, home),
  ).toBe(expected);
  expect(
    await resolveAgentPlatformRoot(platform, undefined, {
      environment,
      platform: hostPlatform,
    }),
  ).toBe(expected);
  expect(
    getMcpTargetPresets(home, hostPlatform, environment).find(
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
  const before = getMcpTargetPresets(home, "darwin", {});
  const after = getMcpTargetPresets(home, "darwin", {}, overrides);
  for (const id of ["vscode"]) {
    expect(before.some((p) => p.id === id)).toBe(true);
    expect(after.find((p) => p.id === id)).toEqual(
      before.find((p) => p.id === id),
    );
  }
  const afterOnlyClaude = getMcpTargetPresets(home, "darwin", {}, {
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
  let root = "/fixture/account-a";
  const reads: string[] = [];
  const service = createAgentUsageService({
    resolveConfigRoot: () => root,
    pathExists: async () => true,
    readFile: async (file) => {
      reads.push(file);
      return file.endsWith("config.toml")
        ? ""
        : JSON.stringify({ tokens: { access_token: path.dirname(file) } });
    },
    fetchImpl: async (_url, init) =>
      new Response(
        JSON.stringify({
          plan_type: new Headers(init?.headers).get("Authorization"),
        }),
      ),
  });
  expect((await service.getUsage("codex")).plan).toBe(
    "Bearer /fixture/account-a",
  );
  const count = reads.length;
  await service.getUsage("codex");
  expect(reads).toHaveLength(count);
  root = "/fixture/account-b";
  expect((await service.getUsage("codex")).plan).toBe(
    "Bearer /fixture/account-b",
  );
  expect(reads).toContain("/fixture/account-b/auth.json");
});
