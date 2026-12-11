import { act, fireEvent, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { CreateSkillModal } from "../../../src/renderer/components/skill/CreateSkillModal";
import { useSettingsStore } from "../../../src/renderer/stores/settings.store";
import { useSkillStore } from "../../../src/renderer/stores/skill.store";
import { useUIStore } from "../../../src/renderer/stores/ui.store";
import { renderWithI18n } from "../../helpers/i18n";
import { installWindowMocks } from "../../helpers/window";

const OPEN_AUTH_SETTINGS_BUTTON_NAME = "前往「设置 → Agent管理」配置认证";
const PERMISSION_DENIED_ZH = "访问被拒绝，请检查来源访问权限和目录写入权限。";
const REPOSITORY_ACCESS_ZH =
  "仓库、文件或分支不存在，或当前凭据无权访问。请核对地址、分支及 Token／SSH 权限。";

async function openZhGitImportPanel() {
  const view = await renderWithI18n(
    <CreateSkillModal isOpen={true} onClose={vi.fn()} />,
    { language: "zh" },
  );
  await act(async () => {
    fireEvent.click(view.getByText("从 Git 仓库安装"));
  });
  const urlInput = view.getByPlaceholderText(
    "https://github.com/owner/skill-repo",
  );
  return { view, urlInput };
}

describe("CreateSkillModal self-hosted GitLab auth settings guidance", () => {
  beforeEach(() => {
    useSkillStore.setState({
      skills: [],
      selectedSkillId: null,
      isLoading: false,
      error: null,
      viewMode: "gallery",
      searchQuery: "",
      filterType: "all",
      filterTags: [],
      deployedSkillNames: new Set<string>(),
      storeView: "store",
      registrySkills: [],
      isLoadingRegistry: false,
      storeCategory: "all",
      storeSearchQuery: "",
      selectedRegistrySlug: null,
      customStoreSources: [],
      selectedStoreSourceId: "claude-code",
      remoteStoreEntries: {},
      translationCache: {},
    });
    useSettingsStore.setState({ aiModels: [] } as never);
  });

  it("shows Settings -> Skills action on self-hosted HTTPS repository-access and install permission-denied, but not on SSH or non-auth errors", async () => {
    const scannedSkill = {
      slug: "corp-helper",
      source_id: "source-corp-helper",
      name: "corp-helper",
      install_name: "corp-helper",
      description: "Corp helper",
      category: "general",
      author: "team",
      source_url: "https://git.corp.internal/team/repo",
      source_branch: "main",
      source_directory: "skills/corp-helper",
      tags: [],
      version: "1.0.0",
      content: "# Corp Helper",
    };
    const scanRemoteGithub = vi
      .fn()
      .mockRejectedValueOnce(new Error("SKILL_PACKAGE_READ:network-timeout"))
      .mockRejectedValueOnce(new Error("SKILL_PACKAGE_READ:permission-denied"))
      .mockRejectedValueOnce(new Error("SKILL_PACKAGE_READ:repository-access"))
      .mockResolvedValueOnce([scannedSkill]);

    useSkillStore.setState({
      installRegistrySkill: vi
        .fn()
        .mockRejectedValue(new Error("SKILL_PACKAGE_READ:permission-denied")),
    } as never);
    installWindowMocks({
      api: {
        skill: {
          scanRemoteGithub,
        },
      },
    });

    const { view, urlInput } = await openZhGitImportPanel();

    // 1. 非鉴权类错误（network-timeout）不得误显示设置入口
    fireEvent.change(urlInput, {
      target: { value: "https://git.corp.internal/team/repo" },
    });
    await act(async () => {
      fireEvent.click(view.getByText("扫描仓库"));
    });
    await waitFor(() => {
      expect(view.getByText(/超时/)).toBeInTheDocument();
    });
    expect(
      view.queryByRole("button", { name: OPEN_AUTH_SETTINGS_BUTTON_NAME }),
    ).not.toBeInTheDocument();

    // 2. SSH 仓库（protocol === "ssh"）不得误显示 HTTP GitLab 认证设置入口
    fireEvent.change(urlInput, {
      target: { value: "git@git.corp.internal:team/repo.git" },
    });
    await act(async () => {
      fireEvent.click(view.getByText("扫描仓库"));
    });
    await waitFor(() => {
      expect(view.getByText(PERMISSION_DENIED_ZH)).toBeInTheDocument();
    });
    expect(
      view.queryByRole("button", { name: OPEN_AUTH_SETTINGS_BUTTON_NAME }),
    ).not.toBeInTheDocument();

    // 3. 自托管 HTTPS 仓库 repository-access 保留原错误文案并附带快捷入口
    fireEvent.change(urlInput, {
      target: { value: "https://git.corp.internal/team/repo" },
    });
    await act(async () => {
      fireEvent.click(view.getByText("扫描仓库"));
    });
    await waitFor(() => {
      expect(view.getByText(REPOSITORY_ACCESS_ZH)).toBeInTheDocument();
    });
    expect(
      view.getByRole("button", { name: OPEN_AUTH_SETTINGS_BUTTON_NAME }),
    ).toBeInTheDocument();

    // 4. 扫描成功后，安装阶段遭遇 permission-denied 保留原错误文案并展示快捷入口
    await act(async () => {
      fireEvent.click(view.getByText("扫描仓库"));
    });
    await waitFor(() => {
      expect(view.getByText("corp-helper")).toBeInTheDocument();
    });
    await act(async () => {
      fireEvent.click(view.getByText("导入选中"));
    });
    await waitFor(() => {
      expect(view.getByText(PERMISSION_DENIED_ZH)).toBeInTheDocument();
    });
    expect(
      view.getByRole("button", { name: OPEN_AUTH_SETTINGS_BUTTON_NAME }),
    ).toBeInTheDocument();
  });

  it("classifies Electron IPC-wrapped HTTP 401 on unregistered self-hosted repo as permission-denied (not GitHub auth) and navigates to Settings -> Skills", async () => {
    const onClose = vi.fn();
    const requestSettingsSectionSpy = vi.spyOn(
      useUIStore.getState(),
      "requestSettingsSection",
    );
    const scanRemoteGithub = vi
      .fn()
      .mockRejectedValueOnce(
        new Error(
          "Error invoking remote method 'skill:scanRemoteGithub': Error: HTTP 401 fetching remote content",
        ),
      );

    installWindowMocks({
      api: {
        skill: {
          scanRemoteGithub,
        },
      },
    });

    const view = await renderWithI18n(
      <CreateSkillModal isOpen={true} onClose={onClose} />,
      { language: "zh" },
    );
    await act(async () => {
      fireEvent.click(view.getByText("从 Git 仓库安装"));
    });
    const urlInput = view.getByPlaceholderText(
      "https://github.com/owner/skill-repo",
    );
    fireEvent.change(urlInput, {
      target: { value: "http://127.0.0.1:41999/team/private-skill.git" },
    });
    await act(async () => {
      fireEvent.click(view.getByText("扫描仓库"));
    });

    await waitFor(() => {
      expect(view.getByText(PERMISSION_DENIED_ZH)).toBeInTheDocument();
    });
    expect(
      view.queryByText(/GitHub 认证失败|GitHub Access Token/i),
    ).not.toBeInTheDocument();
    expect(
      view.queryByText(/Error invoking remote method/i),
    ).not.toBeInTheDocument();

    const openSettingsButton = view.getByRole("button", {
      name: OPEN_AUTH_SETTINGS_BUTTON_NAME,
    });
    expect(openSettingsButton).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(openSettingsButton);
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(requestSettingsSectionSpy).toHaveBeenCalledWith("skill");
  });
});
