import { act, cleanup, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Skill } from "@prompthub/shared/types";
import { SKILL_PLATFORMS } from "@prompthub/shared/constants/platforms";
import { SkillFullDetailPage } from "../../../src/renderer/components/skill/SkillFullDetailPage";
import { SkillQuickInstall } from "../../../src/renderer/components/skill/SkillQuickInstall";
import { useSkillStore } from "../../../src/renderer/stores/skill.store";
import { useSettingsStore } from "../../../src/renderer/stores/settings.store";
import { renderWithI18n } from "../../helpers/i18n";
import { installWindowMocks } from "../../helpers/window";

vi.mock("../../../src/renderer/components/ui/Toast", () => ({
  useToast: () => ({ showToast: vi.fn() }),
}));

const initialSkills = useSkillStore.getState();
const initialSettings = useSettingsStore.getState();
const skill: Skill = {
  id: "platform-selection",
  name: "selection-fixture",
  description: "Platform selection fixture",
  content: "# Selection fixture",
  instructions: "# Selection fixture",
  protocol_type: "skill",
  tags: [],
  is_favorite: false,
  currentVersion: 1,
  created_at: 1,
  updated_at: 1,
};

beforeEach(() => {
  useSkillStore.setState({
    ...initialSkills,
    skills: [skill],
    selectedSkillId: skill.id,
  });
  useSettingsStore.setState({
    ...initialSettings,
    skillProjects: [],
    disabledPlatformIds: [],
    skillInstallMethod: "symlink",
  });
});
afterEach(() => {
  cleanup();
  useSkillStore.setState(initialSkills, true);
  useSettingsStore.setState(initialSettings, true);
  vi.restoreAllMocks();
});

function preparePlatforms(ids = ["claude", "cursor"]) {
  const mocks = installWindowMocks();
  mocks.api.skill.getSupportedPlatforms.mockResolvedValue(
    SKILL_PLATFORMS.filter((platform) => ids.includes(platform.id)),
  );
  mocks.api.skill.detectPlatforms.mockResolvedValue(ids);
  return mocks.api.skill;
}

it("applies newly selected targets from the actual detail-page button", async () => {
  const api = preparePlatforms();
  let installed = false;
  api.getMdInstallStatusDetails.mockImplementation(async () => ({
    claude: { installed, mode: "symlink" },
  }));
  api.installMdSymlink.mockImplementation(async () => {
    installed = true;
    return { requestedMode: "symlink", effectiveMode: "symlink" };
  });
  const user = userEvent.setup();
  await renderWithI18n(<SkillFullDetailPage />, { settleAsyncEffects: true });
  const target = await screen.findByRole("button", { name: "Claude Code" });
  await user.click(target);
  expect(api.installMdSymlink).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "Apply changes" }));
  await waitFor(() => expect(api.installMdSymlink).toHaveBeenCalledOnce());
  expect(api.installMdSymlink).toHaveBeenCalledWith(
    skill.id,
    expect.any(String),
    "claude",
  );
  await waitFor(() =>
    expect(
      screen.getByRole("button", { name: "Apply changes" }),
    ).toBeDisabled(),
  );
  expect(target).toHaveAttribute("aria-pressed", "true");
  expect(screen.getByRole("button", { name: "Redistribute" })).toBeEnabled();
});

it("keeps global selections while switching the modal to project distribution and back", async () => {
  const api = preparePlatforms();
  const user = userEvent.setup();
  await renderWithI18n(<SkillQuickInstall skill={skill} onClose={vi.fn()} />, {
    settleAsyncEffects: true,
  });
  await user.click(await screen.findByRole("button", { name: "Claude Code" }));
  await user.click(
    screen.getByRole("button", { name: "Project Distribution" }),
  );
  expect(screen.getByRole("button", { name: "Add Project" })).toBeVisible();
  expect(
    screen.queryByRole("button", { name: "Shared Skill directory" }),
  ).not.toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "Global Distribution" }));
  expect(screen.getByRole("button", { name: "Claude Code" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  expect(api.installMd).not.toHaveBeenCalled();
  expect(api.installMdSymlink).not.toHaveBeenCalled();
  const apply = screen.getByRole("button", { name: "Apply changes" });
  apply.focus();
  await user.keyboard("[Tab]");
  expect(screen.getByRole("button", { name: "Close" })).toHaveFocus();
});

it("retains a clicked platform when opening the detail finishes synchronizing the same Skill", async () => {
  const api = preparePlatforms();
  let finishSync: ((value: Skill) => void) | undefined;
  api.syncFromRepo.mockImplementation(
    () =>
      new Promise<Skill>((resolve) => {
        finishSync = resolve;
      }),
  );
  const user = userEvent.setup();
  await renderWithI18n(<SkillFullDetailPage />, { settleAsyncEffects: true });
  const claude = await screen.findByRole("button", {
    name: "Claude Code",
  });
  await act(async () => {
    await user.click(claude);
  });
  expect(claude).toHaveAttribute("aria-pressed", "true");
  expect(screen.getByRole("button", { name: "Apply changes" })).toBeEnabled();

  await act(async () => {
    if (!finishSync)
      throw new Error("Expected detail synchronization to start");
    finishSync({ ...skill });
  });
  expect(claude).toHaveAttribute("aria-pressed", "true");
  expect(screen.getByRole("button", { name: "Apply changes" })).toBeEnabled();
  await act(async () => {
    await user.click(claude);
  });
  expect(claude).toHaveAttribute("aria-pressed", "false");
  expect(screen.getByRole("button", { name: "Apply changes" })).toBeDisabled();
});

it("retains select-all through a metadata reload and clears it when switching Skills", async () => {
  const api = preparePlatforms();
  const other = {
    ...skill,
    id: "other-platform-selection",
    name: "other-fixture",
  };
  const user = userEvent.setup();
  await renderWithI18n(<SkillFullDetailPage />, { settleAsyncEffects: true });
  const selectAll = await screen.findByRole("button", {
    name: "Select all platforms",
  });
  await act(async () => {
    await user.click(selectAll);
  });
  await act(async () => {
    useSkillStore.setState({
      skills: [{ ...skill, is_favorite: true }, other],
    });
  });
  expect(screen.getByRole("button", { name: "Claude Code" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  expect(
    screen.getByRole("button", { name: "Grok Build (Cursor)" }),
  ).toHaveAttribute("aria-pressed", "true");
  expect(
    screen.getByRole("button", { name: "Shared Skill directory" }),
  ).toHaveAttribute("aria-pressed", "false");
  await act(async () => {
    useSkillStore.getState().selectSkill(other.id);
  });
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Claude Code" })).toHaveAttribute(
      "aria-pressed",
      "false",
    ),
  );
  expect(screen.getByRole("button", { name: "Apply changes" })).toBeDisabled();
  expect(api.installMdSymlink).not.toHaveBeenCalled();
  expect(api.installMd).not.toHaveBeenCalled();
});

function conflict(platformId: string, platformName: string) {
  const variant = {
    path: "/example/review",
    updatedAt: 1,
    fileCount: 1,
    excerpt: "Review",
  };

  return {
    installed: false,
    sameNameConflict: {
      skillId: skill.id,
      skillName: skill.name,
      platformId,
      platformName,
      libraryVariant: variant,
      agentVariant: variant,
    },
  };
}

it("opens on the clicked Agent and keeps the successful row locked when the detail refresh fails", async () => {
  const api = preparePlatforms();
  api.getMdInstallStatusDetails.mockResolvedValue({
    claude: conflict("claude", "Claude Code"),
    cursor: conflict("cursor", "Cursor"),
  });
  api.resolveSameNameConflict.mockImplementation(async (request) => request);

  const user = userEvent.setup();
  await renderWithI18n(<SkillFullDetailPage />, { settleAsyncEffects: true });
  await user.click(
    await screen.findByRole("button", { name: "Grok Build (Cursor)" }),
  );
  expect(screen.getByRole("checkbox", { name: "Cursor" })).toBeChecked();
  expect(
    screen.getByRole("checkbox", { name: "Claude Code" }),
  ).not.toBeChecked();
  api.getMdInstallStatusDetails.mockRejectedValueOnce(
    new Error("refresh failed"),
  );
  await user.click(screen.getByTestId("skill-conflict-keep-agent"));
  expect(
    await screen.findByText(/Conflict resolved, but refreshing status failed/),
  ).toBeVisible();
  expect(screen.getByRole("checkbox", { name: "Cursor" })).toBeDisabled();
  await user.click(screen.getByRole("button", { name: "Done" }));
  expect(api.resolveSameNameConflict).toHaveBeenCalledOnce();
  expect(api.resolveSameNameConflict).toHaveBeenCalledWith({
    skillId: skill.id,
    platformId: "cursor",
    decision: "keep_agent",
  });
});

it("preserves a completed quick-install receipt on refresh failure and discards it across Skills", async () => {
  const api = preparePlatforms();
  api.getMdInstallStatusDetails.mockResolvedValue({
    claude: conflict("claude", "Claude Code"),
  });
  api.resolveSameNameConflict.mockImplementation(async (request) => request);
  const user = userEvent.setup();
  const onClose = vi.fn();
  const view = (record: Skill) => (
    <SkillQuickInstall skill={record} onClose={onClose} />
  );
  const { rerender } = await renderWithI18n(view(skill), {
    settleAsyncEffects: true,
  });

  await user.click(await screen.findByTestId("skill-target-conflict-claude"));
  api.getMdInstallStatusDetails.mockRejectedValueOnce(
    new Error("refresh failed"),
  );
  await user.click(screen.getByTestId("skill-conflict-keep-agent"));
  expect(await screen.findByRole("alert")).toHaveTextContent(
    /Conflict resolved, but refreshing status failed/,
  );
  expect(screen.getByText("Kept original")).toBeVisible();
  expect(screen.queryByTestId("skill-conflict-keep-agent")).toBeNull();
  expect(screen.getByRole("button", { name: "Done" })).toHaveFocus();
  expect(api.resolveSameNameConflict).toHaveBeenCalledOnce();
  expect(onClose).not.toHaveBeenCalled();

  const other = {
    ...skill,
    id: "other-skill",
  };
  rerender(view(other));
  expect(screen.queryByTestId("skill-same-name-conflict-dialog")).toBeNull();
  await screen.findByTestId("skill-target-conflict-claude");
  rerender(view(skill));
  await screen.findByTestId("skill-target-conflict-claude");
  expect(screen.queryByTestId("skill-same-name-conflict-dialog")).toBeNull();
});

it("does not dismiss the parent quick installer on Escape during a pending decision", async () => {
  const api = preparePlatforms();
  api.getMdInstallStatusDetails.mockResolvedValue({
    claude: conflict("claude", "Claude Code"),
  });
  let finish: () => void = () => {
    throw new Error("No pending decision");
  };
  const gate = new Promise<void>((resolve) => {
    finish = resolve;
  });
  api.resolveSameNameConflict.mockImplementation(async (request) => {
    await gate;
    return request;
  });
  const user = userEvent.setup();
  const onClose = vi.fn();
  await renderWithI18n(<SkillQuickInstall skill={skill} onClose={onClose} />, {
    settleAsyncEffects: true,
  });

  await user.click(await screen.findByTestId("skill-target-conflict-claude"));
  await user.click(screen.getByTestId("skill-conflict-use-library"));
  await user.keyboard("{Escape}");
  expect(screen.getByTestId("skill-same-name-conflict-dialog")).toBeVisible();
  expect(onClose).not.toHaveBeenCalled();
  finish();
  await waitFor(() =>
    expect(screen.queryByTestId("skill-same-name-conflict-dialog")).toBeNull(),
  );
  expect(onClose).not.toHaveBeenCalled();
  await user.keyboard("{Escape}");
  expect(onClose).toHaveBeenCalledOnce();
});

it("refreshes only resolved badges after applying two of three on the detail page", async () => {
  const api = preparePlatforms(["claude", "cursor", "codex"]);
  const updated = new Set<string>();
  const status = (id: string, name: string) => {
    if (updated.has(id)) {
      return { installed: true };
    }

    return conflict(id, name);
  };
  api.getMdInstallStatusDetails.mockImplementation(async () => ({
    claude: status("claude", "Claude Code"),
    cursor: status("cursor", "Cursor"),
    codex: status("codex", "Codex"),
  }));
  api.resolveSameNameConflict.mockImplementation(async (request) => {
    updated.add(request.platformId);
    return request;
  });

  const user = userEvent.setup();
  await renderWithI18n(<SkillFullDetailPage />, { settleAsyncEffects: true });
  expect(
    await screen.findByTestId("skill-target-conflict-claude"),
  ).toBeVisible();
  expect(screen.getByTestId("skill-target-conflict-cursor")).toBeVisible();
  await user.click(screen.getByTestId("skill-target-conflict-codex"));
  await user.click(screen.getByRole("checkbox", { name: "Claude Code" }));
  await user.click(screen.getByTestId("skill-conflict-use-library"));
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Done" })).toBeEnabled(),
  );
  await user.click(screen.getByRole("button", { name: "Done" }));

  expect(screen.queryByTestId("skill-same-name-conflict-dialog")).toBeNull();
  expect(updated).toEqual(new Set(["claude", "codex"]));
  expect(api.resolveSameNameConflict).toHaveBeenCalledTimes(2);
  expect(screen.queryByTestId("skill-target-conflict-claude")).toBeNull();
  expect(screen.queryByTestId("skill-target-conflict-codex")).toBeNull();
  expect(screen.getByTestId("skill-target-conflict-cursor")).toBeVisible();
});
