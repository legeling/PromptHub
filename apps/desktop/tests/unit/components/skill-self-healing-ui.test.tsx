import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { useTranslation } from "react-i18next";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  Skill,
  SkillSameNameConflictInfo,
} from "@prompthub/shared/types";
import { SKILL_PLATFORMS } from "@prompthub/shared/constants/platforms";
import { SkillSameNameConflictDialog } from "../../../src/renderer/components/skill/SkillSameNameConflictDialog";
import { SkillDanglingBanner } from "../../../src/renderer/components/skill/SkillDanglingBanner";
import { SkillPlatformTargetRow } from "../../../src/renderer/components/skill/SkillPlatformTargetRow";
import { SkillGalleryCard } from "../../../src/renderer/components/skill/SkillGalleryCard";
import { SkillDistributionControls } from "../../../src/renderer/components/skill/SkillDistributionControls";
import { SkillPlatformPanel } from "../../../src/renderer/components/skill/SkillPlatformPanel";
import { renderWithI18n } from "../../helpers/i18n";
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

const samplePlatform = SKILL_PLATFORMS.find(
  (platform) => platform.id === "claude",
) ?? SKILL_PLATFORMS[0];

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

  it("supports multi-conflict switching and opt-in batch resolution with default unchecked", async () => {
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

    const batchCheckbox = screen.getByRole("checkbox", {
      name: "对剩余 2 个同名冲突应用相同选择",
    }) as HTMLInputElement;
    expect(batchCheckbox.checked).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: /Cursor/u }));
    expect(screen.getByText("Cursor custom review rules")).toBeInTheDocument();

    fireEvent.click(batchCheckbox);
    expect(batchCheckbox.checked).toBe(true);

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
      expect(onClose).toHaveBeenCalledTimes(1);
    });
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

    expect(
      screen.getByTestId("skill-project-dangling-hint"),
    ).toHaveTextContent("外部源文件已被移除，项目分发已暂停，请先清理断链。");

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
