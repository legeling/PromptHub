import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { emptyPluginInventory, getPluginTargetMatrix } from "@prompthub/core";
import { AgentPluginView } from "../../../src/renderer/components/plugin/PluginAgentViews";
import { PluginPlatformPanel } from "../../../src/renderer/components/plugin/PluginPlatformPanel";
import { filterVisiblePluginTargets } from "../../../src/renderer/components/plugin/plugin-detail-utils";
import { renderWithI18n } from "../../helpers/i18n";

vi.mock("../../../src/renderer/components/ui/Toast", () => ({
  useToast: () => ({ showToast: vi.fn() }),
}));

it("allows shared distribution independently and excludes it from Agent select-all", async () => {
  const user = userEvent.setup();
  const onDistribute = vi.fn().mockResolvedValue(undefined);
  const targetMatrix = getPluginTargetMatrix().filter((target) =>
    ["codex", "shared-agents"].includes(target.id),
  );
  expect(
    filterVisiblePluginTargets(targetMatrix, [], ["codex"]).map(
      (target) => target.id,
    ),
  ).toEqual(["shared-agents"]);
  await renderWithI18n(
    <PluginPlatformPanel
      plugin={{
        id: "fixture",
        name: "fixture",
        displayName: "Fixture",
        trustLevel: "custom",
        inventory: emptyPluginInventory(),
        classification: "bundle",
        source: { kind: "local" },
        installedAt: 1,
        updatedAt: 1,
      }}
      localPackagePath="/fixture"
      onDistribute={onDistribute}
      targetMatrix={targetMatrix}
    />,
  );
  const shared = screen.getByRole("button", {
    name: "Shared Plugin directory",
  });
  await user.click(screen.getByRole("button", { name: /^Select all$/i }));
  expect(shared).toHaveAttribute("aria-pressed", "false");
  await user.click(shared);
  await user.click(screen.getByRole("button", { name: /^Deselect all$/i }));
  expect(shared).toHaveAttribute("aria-pressed", "true");
  await user.click(screen.getByRole("button", { name: "Apply changes" }));
  expect(onDistribute).toHaveBeenCalledWith(["shared-agents"], "copy");
});

it.each([
  {
    language: "zh" as const,
    expectedTitle: "共享 Plugin 目录",
    expectedHint:
      "将完整 Plugin 包存放到 ~/.agents/plugins/<名称>/。使用时需要客户端支持该目录或另行注册。不参与“全选”。",
  },
  {
    language: "zh-TW" as const,
    expectedTitle: "共用 Plugin 目錄",
    expectedHint:
      "將完整 Plugin 包存放到 ~/.agents/plugins/<名稱>/。使用時需要用戶端支援此目錄或另行註冊。不參與「全選」。",
  },
])(
  "localizes shared-agents card and detail header in AgentPluginView for $language",
  async ({ language, expectedTitle, expectedHint }) => {
    const sharedTarget = getPluginTargetMatrix().find(
      (target) => target.id === "shared-agents",
    );
    expect(sharedTarget).toBeDefined();
    if (!sharedTarget) {
      return;
    }

    await renderWithI18n(
      <AgentPluginView
        importingTargetPluginId={null}
        installedPlugins={[]}
        isLoading={false}
        onDistributeLibraryPlugin={vi.fn()}
        onImportTargetPlugin={vi.fn()}
        onOpenLibraryPlugin={vi.fn()}
        onOpenStore={vi.fn()}
        onRefresh={vi.fn()}
        onRemoveLibraryPlugin={vi.fn()}
        removingLibraryPluginId={null}
        targets={[sharedTarget]}
      />,
      { language },
    );

    expect(screen.getAllByText(expectedTitle).length).toBeGreaterThanOrEqual(2);
    expect(screen.getAllByText(expectedHint).length).toBeGreaterThanOrEqual(2);
    expect(
      screen.queryByText(/Shared Plugin directory/i),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByText(/Store the complete package/i),
    ).not.toBeInTheDocument();
  },
);
