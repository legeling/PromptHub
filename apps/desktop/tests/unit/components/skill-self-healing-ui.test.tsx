import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { useTranslation } from "react-i18next";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Skill, SkillSameNameConflictInfo } from "@prompthub/shared/types";
import { SKILL_PLATFORMS } from "@prompthub/shared/constants/platforms";
import { formatSkillConflictError } from "../../../src/renderer/services/skill-platform-error";
import { SkillSameNameConflictDialog } from "../../../src/renderer/components/skill/SkillSameNameConflictDialog";
import { SkillDanglingBanner } from "../../../src/renderer/components/skill/SkillDanglingBanner";
import { SkillPlatformTargetRow } from "../../../src/renderer/components/skill/SkillPlatformTargetRow";
import { SkillGalleryCard } from "../../../src/renderer/components/skill/SkillGalleryCard";
import { SkillDistributionControls } from "../../../src/renderer/components/skill/SkillDistributionControls";
import { SkillPlatformPanel } from "../../../src/renderer/components/skill/SkillPlatformPanel";
import { createTestI18n, renderWithI18n } from "../../helpers/i18n";
import { installWindowMocks } from "../../helpers/window";

const claudeConflict: SkillSameNameConflictInfo = {
  skillId: "skill-1",
  skillName: "code-review",
  platformId: "claude",
  platformName: "Claude Code",
  agentVariant: {
    path: "/Users/test/.claude/skills/code-review",
    updatedAt: 1_710_000_000_000,
    fileCount: 3,
    excerpt: "Agent existing review checklist",
  },
  libraryVariant: {
    path: "/Users/test/.prompthub/skills/code-review",
    updatedAt: 1_720_000_000_000,
    fileCount: 5,
    excerpt: "PromptHub managed review workflow",
  },
};

const cursorConflict: SkillSameNameConflictInfo = {
  ...claudeConflict,
  platformId: "cursor",
  platformName: "Cursor",
  agentVariant: {
    path: "/Users/test/.cursor/skills/code-review",
    updatedAt: 1_715_000_000_000,
    fileCount: 2,
    excerpt: "Cursor custom review rules",
  },
};

const codexConflict: SkillSameNameConflictInfo = {
  ...claudeConflict,
  platformId: "codex",
  platformName: "Codex",
};

const conflicts = [claudeConflict, cursorConflict, codexConflict];

const samplePlatform =
  SKILL_PLATFORMS.find((platform) => platform.id === "claude") ??
  SKILL_PLATFORMS[0];

const sampleSkill: Skill = {
  id: "skill-1",
  name: "code-review",
  description: "Review pull requests",
  protocol_type: "skill",
  is_favorite: false,
  created_at: 1,
  updated_at: 1,
};

describe("Skill distribution self-healing UI (SPRINT-02 Part 2)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("compares side-by-side variants and resolves keep_agent and use_library explicitly", async () => {
    const onResolved = vi.fn();
    const onClose = vi.fn();
    const { api } = installWindowMocks({
      api: {
        skill: {
          resolveSameNameConflict: vi.fn(async (req) => ({
            skillId: req.skillId,
            platformId: req.platformId,
            decision: req.decision,
          })),
        },
      },
    });

    await renderWithI18n(
      <SkillSameNameConflictDialog
        isOpen
        conflicts={[claudeConflict]}
        onClose={onClose}
        onResolved={onResolved}
      />,
      { language: "zh" },
    );

    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(screen.queryByRole("button", { name: /对比/ })).toBeNull();
    expect(screen.getAllByText(/Claude Code/)).toHaveLength(1);
    expect(screen.getByText("Agent 现有原件")).toBeInTheDocument();
    expect(screen.getByText("PromptHub 托管库版")).toBeInTheDocument();
    expect(
      screen.getByText("Agent existing review checklist"),
    ).toBeInTheDocument();
    expect(
      screen.getByText("PromptHub managed review workflow"),
    ).toBeInTheDocument();
    expect(screen.getByText("包含 3 个文件")).toBeInTheDocument();
    expect(screen.getByText("包含 5 个文件")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("skill-conflict-keep-agent"));

    await waitFor(() => {
      expect(api.skill.resolveSameNameConflict).toHaveBeenCalledWith({
        skillId: "skill-1",
        platformId: "claude",
        decision: "keep_agent",
      });
      expect(onResolved).toHaveBeenCalledTimes(1);
      expect(onClose).toHaveBeenCalledTimes(1);
    });
  });

  it("keeps comparison separate from selection and displays every result until dismissed", async () => {
    const onResolved = vi.fn();
    const onClose = vi.fn();
    const { api } = installWindowMocks({
      api: {
        skill: {
          resolveSameNameConflict: vi.fn(async (req) => ({
            skillId: req.skillId,
            platformId: req.platformId,
            decision: req.decision,
          })),
        },
      },
    });

    await renderWithI18n(
      <SkillSameNameConflictDialog
        isOpen
        conflicts={[claudeConflict, cursorConflict]}
        onClose={onClose}
        onResolved={onResolved}
      />,
      { language: "zh" },
    );

    expect(screen.getByRole("checkbox", { name: "Claude Code" })).toBeChecked();
    const cursor = screen.getByRole("checkbox", { name: "Cursor" });
    expect(cursor).not.toBeChecked();
    fireEvent.click(screen.getByRole("button", { name: "对比 Cursor" }));
    expect(screen.getByText("Cursor custom review rules")).toBeInTheDocument();
    expect(cursor).not.toBeChecked();
    expect(cursor.closest("li")).toHaveAttribute("data-preview", "true");
    expect(
      screen.getByRole("region", { name: claudeConflict.skillName }),
    ).toContainElement(cursor);
    fireEvent.click(screen.getByRole("button", { name: "全选" }));
    expect(cursor).toBeChecked();
    fireEvent.click(screen.getByTestId("skill-conflict-use-library"));

    await waitFor(() => {
      expect(api.skill.resolveSameNameConflict).toHaveBeenCalledTimes(2);
      expect(api.skill.resolveSameNameConflict).toHaveBeenCalledWith({
        skillId: "skill-1",
        platformId: "claude",
        decision: "use_library",
      });
      expect(api.skill.resolveSameNameConflict).toHaveBeenCalledWith({
        skillId: "skill-1",
        platformId: "cursor",
        decision: "use_library",
      });
      expect(onResolved).toHaveBeenCalledTimes(1);
      expect(onClose).not.toHaveBeenCalled();
    });
    expect(screen.getAllByText("已改用库版")).toHaveLength(2);
    const done = screen.getByRole("button", { name: "完成" });
    expect(done).toHaveFocus();
    expect(done).toHaveAttribute("data-complete", "true");
    expect(cursor.closest("li")).toHaveAttribute("data-disabled", "true");
    fireEvent.click(done);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onResolved).toHaveBeenCalledTimes(1);
  });

  it("shows red dangling badge and disables distribution on target row and gallery card", async () => {
    const onToggle = vi.fn();
    const onQuickInstall = vi.fn();

    function Harness() {
      const { t } = useTranslation();
      return (
        <>
          <SkillPlatformTargetRow
            isBatchInstalling={false}
            isInstalled={false}
            isDangling
            danglingReason="source-deleted"
            isSelected={false}
            onToggle={onToggle}
            platform={samplePlatform}
            t={t}
          />
          <SkillGalleryCard
            animationDelayMs={0}
            isDangling
            isSelected={false}
            isSelectionMode={false}
            onDelete={vi.fn()}
            onOpen={vi.fn()}
            onQuickInstall={onQuickInstall}
            onToggleFavorite={vi.fn()}
            onToggleSelection={vi.fn()}
            skill={sampleSkill}
          />
        </>
      );
    }

    await renderWithI18n(<Harness />, { language: "zh" });

    const targetButton = screen.getByRole("button", {
      name: samplePlatform.name,
    });
    expect(targetButton).toBeDisabled();
    expect(
      screen.getByTestId(`skill-target-dangling-${samplePlatform.id}`),
    ).toHaveTextContent("断链已停发");
    fireEvent.click(targetButton);
    expect(onToggle).not.toHaveBeenCalled();

    expect(screen.getByTestId("skill-card-dangling-skill-1")).toHaveTextContent(
      "断链已停发",
    );
    const quickInstallButton = screen.getByRole("button", {
      name: "安装到平台",
    });
    expect(quickInstallButton).toBeDisabled();
    fireEvent.click(quickInstallButton);
    expect(onQuickInstall).not.toHaveBeenCalled();
  });

  it("confirms via ConfirmDialog before running cleanupDangling from SkillDanglingBanner", async () => {
    const onCleaned = vi.fn();
    const cleanupResult = {
      skillId: "skill-1",
      cleanedPlatformIds: ["claude"],
      removedPaths: ["/Users/test/.claude/skills/code-review"],
      clearedOrphanedSource: true,
      remainingDanglingTargets: [],
    };
    const { api } = installWindowMocks({
      api: {
        skill: {
          cleanupDangling: vi.fn().mockResolvedValue(cleanupResult),
        },
      },
    });

    await renderWithI18n(
      <SkillDanglingBanner
        skillId="skill-1"
        skillName="code-review"
        danglingTargets={[
          {
            platformId: "claude",
            platformName: "Claude Code",
            reason: "broken-symlink",
          },
        ]}
        onCleaned={onCleaned}
      />,
      { language: "zh" },
    );

    expect(screen.getByTestId("skill-dangling-banner")).toHaveTextContent(
      "源文件已移除，断链目标已自动停发",
    );

    fireEvent.click(screen.getByTestId("skill-dangling-cleanup-button"));
    expect(api.skill.cleanupDangling).not.toHaveBeenCalled();

    const confirmDialog = await screen.findByRole("alertdialog", {
      name: "确认清理断链",
    });
    fireEvent.click(
      within(confirmDialog).getByRole("button", { name: "确认清理" }),
    );

    await waitFor(() => {
      expect(api.skill.cleanupDangling).toHaveBeenCalledWith({
        skillId: "skill-1",
        platformIds: ["claude"],
      });
      expect(onCleaned).toHaveBeenCalledWith(cleanupResult);
    });
  });

  it("disables redistribute and project distribution actions when skill is dangling", async () => {
    const onRedistribute = vi.fn();
    const onDeployToProjects = vi.fn();
    const sampleProject = {
      id: "proj-1",
      name: "Demo Repo",
      rootPath: "/tmp/demo-repo",
      scanPaths: [],
      createdAt: 1,
      updatedAt: 1,
    };

    function DanglingHarness() {
      const { t } = useTranslation();
      return (
        <>
          <SkillDistributionControls
            availablePlatforms={[samplePlatform]}
            skillName={sampleSkill.name}
            installMode="symlink"
            setInstallMode={vi.fn()}
            installStatus={{ [samplePlatform.id]: true }}
            installDetails={{
              [samplePlatform.id]: {
                installed: true,
                dangling: true,
                danglingReason: "source-deleted",
              },
            }}
            selectedPlatforms={new Set()}
            isBusy={false}
            installProgress={null}
            onToggle={vi.fn()}
            onSelectAll={vi.fn()}
            onApply={vi.fn()}
            onRedistribute={onRedistribute}
          />
          <SkillPlatformPanel
            distributionOnly
            availablePlatforms={[]}
            handleExport={vi.fn()}
            installMode="copy"
            installProgress={null}
            isBatchInstalling={false}
            selectedPlatforms={new Set()}
            selectedSkill={sampleSkill}
            selectAllPlatforms={vi.fn()}
            deselectAllPlatforms={vi.fn()}
            setInstallMode={vi.fn()}
            skillMdInstallStatus={{}}
            installDetails={{
              [samplePlatform.id]: {
                installed: true,
                dangling: true,
                danglingReason: "source-deleted",
              },
            }}
            t={t}
            togglePlatformSelection={vi.fn()}
            uninstalledPlatforms={[]}
            onBatchInstall={vi.fn()}
            projects={[sampleProject]}
            getProjectDeployTargets={() => []}
            onCreateProject={vi.fn()}
            onDeployToProjects={onDeployToProjects}
          />
        </>
      );
    }

    await renderWithI18n(<DanglingHarness />, { language: "zh" });

    const redistributeButton = screen.getByRole("button", { name: "重新分发" });
    expect(redistributeButton).toBeDisabled();
    fireEvent.click(redistributeButton);
    expect(onRedistribute).not.toHaveBeenCalled();

    expect(screen.getByTestId("skill-project-dangling-hint")).toHaveTextContent(
      "外部源文件已被移除，项目分发已暂停，请先清理断链。",
    );

    // 勾选项目后，项目分发提交按钮依然保持禁用
    fireEvent.click(screen.getByText("Demo Repo"));
    const deployProjectButton = screen.getByRole("button", {
      name: /code-review/u,
    });
    expect(deployProjectButton).toBeDisabled();
    fireEvent.click(deployProjectButton);
    expect(onDeployToProjects).not.toHaveBeenCalled();
  });

  it("shows visible alert when onResolved refresh fails after conflict resolution without unhandled rejection", async () => {
    const onClose = vi.fn();
    const onResolved = vi
      .fn()
      .mockRejectedValue(new Error("status refresh failed"));
    installWindowMocks({
      api: {
        skill: {
          resolveSameNameConflict: vi.fn().mockResolvedValue({
            skillId: "skill-1",
            platformId: "claude",
            decision: "keep_agent",
          }),
        },
      },
    });

    await renderWithI18n(
      <SkillSameNameConflictDialog
        isOpen
        conflicts={[claudeConflict]}
        onClose={onClose}
        onResolved={onResolved}
      />,
      { language: "zh" },
    );

    fireEvent.click(screen.getByTestId("skill-conflict-keep-agent"));

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(
        "冲突已处理，但刷新最新状态失败，请手动刷新后确认",
      );
    });
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe("Agent conflict selection", () => {
  it("resolves two of three, retries only the failure and keeps the third untouched", async () => {
    const { api } = installWindowMocks();
    const resolve = api.skill.resolveSameNameConflict;
    resolve.mockRejectedValueOnce(
      new Error(
        "Error invoking remote method 'skill': Error: SKILL_PLATFORM:target-busy\nprivate detail",
      ),
    );
    resolve.mockImplementation(async (request) => request);
    const onResolved = vi.fn();
    const onClose = vi.fn();
    const view = (items: SkillSameNameConflictInfo[]) => (
      <SkillSameNameConflictDialog
        isOpen
        conflicts={items}
        onClose={onClose}
        onResolved={onResolved}
      />
    );
    const { rerender } = await renderWithI18n(view(conflicts), {
      language: "zh",
    });
    fireEvent.click(screen.getByRole("checkbox", { name: "Codex" }));
    fireEvent.click(screen.getByTestId("skill-conflict-use-library"));
    const retry = await screen.findByRole("button", {
      name: "重试选中的失败项（1）",
    });
    const failure = screen.getByText(/目标正在被占用/);
    expect(failure).toBeVisible();
    expect(failure).toHaveAttribute("title", failure.textContent);
    expect(failure.closest('[aria-live="polite"]')).not.toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(failure.title).not.toContain("private detail");
    expect(screen.queryByText(/private detail/)).toBeNull();
    expect(screen.getByText("已改用库版")).toBeVisible();
    expect(screen.getByRole("checkbox", { name: "Codex" })).toBeDisabled();
    expect(screen.getByRole("checkbox", { name: "Cursor" })).not.toBeChecked();
    expect(onResolved.mock.calls[0][0]).toMatchObject([
      { platformId: "codex" },
    ]);
    rerender(view([...conflicts]));
    fireEvent.click(retry);
    await waitFor(() =>
      expect(screen.getAllByText("已改用库版")).toHaveLength(2),
    );
    expect(resolve.mock.calls.map(([item]) => item.platformId)).toEqual([
      "claude",
      "codex",
      "claude",
    ]);
    expect(
      resolve.mock.calls.every(([item]) => item.decision === "use_library"),
    ).toBe(true);
    expect(onResolved.mock.calls[1][0]).toMatchObject([
      { platformId: "claude" },
    ]);
    expect(screen.queryByText(/目标正在被占用/)).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("disables both decisions when cleared, then selects just the previewed Agent", async () => {
    const { api } = installWindowMocks();
    api.skill.resolveSameNameConflict.mockImplementation(
      async (request) => request,
    );
    await renderWithI18n(
      <SkillSameNameConflictDialog
        isOpen
        conflicts={conflicts}
        onClose={vi.fn()}
        onResolved={vi.fn()}
      />,
      { language: "zh" },
    );
    fireEvent.click(screen.getByRole("button", { name: "全选" }));
    expect(screen.getAllByRole("checkbox", { checked: true })).toHaveLength(3);
    fireEvent.click(screen.getByRole("button", { name: "清空" }));
    expect(screen.getAllByRole("checkbox", { checked: false })).toHaveLength(3);
    expect(screen.getByTestId("skill-conflict-keep-agent")).toBeDisabled();
    expect(screen.getByTestId("skill-conflict-use-library")).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "对比 Cursor" }));
    fireEvent.click(screen.getByRole("button", { name: "只选 Cursor" }));
    fireEvent.click(screen.getByTestId("skill-conflict-keep-agent"));
    expect(await screen.findByText("已保留原件")).toBeVisible();
    expect(api.skill.resolveSameNameConflict).toHaveBeenCalledOnce();
    expect(api.skill.resolveSameNameConflict).toHaveBeenCalledWith({
      skillId: "skill-1",
      platformId: "cursor",
      decision: "keep_agent",
    });
  });

  it("locks pending requests, reports progress and never reruns successes after refresh failure", async () => {
    const { api } = installWindowMocks();
    let finish: () => void = () => {
      throw new Error("No request started");
    };
    const pause = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const resolve = api.skill.resolveSameNameConflict;
    resolve.mockImplementation(async (request) => {
      await pause;
      return request;
    });
    const onClose = vi.fn();
    const onResolved = vi.fn().mockRejectedValue(new Error("refresh failed"));
    await renderWithI18n(
      <SkillSameNameConflictDialog
        isOpen
        conflicts={conflicts}
        onClose={onClose}
        onResolved={onResolved}
      />,
      { language: "zh" },
    );
    fireEvent.click(screen.getByTestId("skill-conflict-use-library"));
    expect(screen.getByText("处理中…")).toBeVisible();
    expect(screen.queryByRole("button", { name: "关闭" })).toBeNull();
    fireEvent.click(screen.getByTestId("modal-backdrop"));
    expect(screen.getByRole("checkbox", { name: "Cursor" })).toBeDisabled();
    fireEvent.click(screen.getByTestId("skill-conflict-keep-agent"));
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();
    expect(resolve).toHaveBeenCalledTimes(1);
    finish();
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "刷新最新状态失败",
    );
    expect(
      screen.getByRole("checkbox", { name: "Claude Code" }),
    ).toBeDisabled();
    expect(
      screen.queryByRole("button", { name: /重试选中/ }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "关闭" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "全选" }));
    expect(screen.getAllByRole("checkbox", { checked: true })).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", { name: "完成" }));
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(onResolved).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("keeps single-target retry available without showing native diagnostics in the receipt or title", async () => {
    const { api } = installWindowMocks();
    const resolve = api.skill.resolveSameNameConflict;
    resolve.mockRejectedValueOnce(
      new Error("EACCES: '/Users/test/private-dir' token=redact-me"),
    );
    resolve.mockImplementation(async (request) => request);
    const onClose = vi.fn();
    await renderWithI18n(
      <SkillSameNameConflictDialog
        isOpen
        conflicts={[claudeConflict]}
        onClose={onClose}
        onResolved={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByTestId("skill-conflict-use-library"));
    const receipt = await screen.findByText(/Could not resolve conflict/);
    expect(receipt.title).toBe(receipt.textContent);
    expect(receipt.title).not.toMatch(/EACCES|private-dir|redact-me|Users/);
    expect(screen.queryByRole("checkbox")).toBeNull();
    fireEvent.click(
      screen.getByRole("button", { name: "Retry selected failures (1)" }),
    );
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(resolve).toHaveBeenCalledTimes(2);
    expect(resolve.mock.calls[1]).toEqual(resolve.mock.calls[0]);
  });

  it("abbreviates long selections without dropping checked targets", async () => {
    installWindowMocks();
    const more = ["A", "B", "C"].map((name) => ({
      ...claudeConflict,
      platformName: name,
      platformId: name,
    }));
    await renderWithI18n(
      <SkillSameNameConflictDialog
        isOpen
        conflicts={[...conflicts, ...more]}
        onClose={vi.fn()}
        onResolved={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Select all" }));
    expect(screen.getAllByRole("checkbox", { checked: true })).toHaveLength(6);
    expect(
      screen.getByText("Apply to Claude Code · Cursor · Codex · A +2"),
    ).toBeVisible();
  });

  it.each([
    new Error("EACCES: rename '/Users/test/.claude/skills' token=secret"),
    new Error(
      "EBUSY: C:\\Users\\test\\skills\\agent Authorization: Bearer secret",
    ),
    "SKILL_PLATFORM:unknown-code password=secret",
    "SKILL_PLATFORM:constructor",
    { message: "secret" },
    null,
  ])("never echoes an untrusted conflict error (#%#)", async (error) => {
    const i18n = await createTestI18n();
    expect(formatSkillConflictError(error, i18n.t)).toBe(
      i18n.t("skill.sameNameConflict.resolveFailed"),
    );
  });

  it.each(["en", "zh", "zh-TW", "de", "fr", "es", "ja"])(
    "ships all selection and progress messages in %s",
    async (language) => {
      const i18n = await createTestI18n(language);
      const busy = i18n.getResource(
        language,
        "translation",
        "skill.platformErrorBusy",
      );
      expect(busy).toBeTruthy();
      expect(
        formatSkillConflictError(
          new Error("SKILL_PLATFORM:target-busy"),
          i18n.t,
        ),
      ).toBe(busy);
      const keys = [
        "selectAll",
        "clear",
        "only",
        "compare",
        "compareAction",
        "scope",
        "scopeMore",
        "resolveFailed",
        "none",
        "selection",
        "pending",
        "running",
        "kept",
        "replaced",
        "failedKeep",
        "failedReplace",
        "retry",
        "done",
      ];
      for (const key of keys) {
        const message = i18n.getResource(
          language,
          "translation",
          "skill.sameNameConflict." + key,
        );
        expect(message).toBeTruthy();
        const english = i18n.getResource(
          "en",
          "translation",
          "skill.sameNameConflict." + key,
        );
        expect(
          String(message)
            .match(/\{\{\w+\}\}/gu)
            ?.sort(),
        ).toEqual(
          String(english)
            .match(/\{\{\w+\}\}/gu)
            ?.sort(),
        );
      }
    },
  );
});
