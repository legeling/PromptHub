import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { GitlabTokenSettings } from "../../../src/renderer/components/settings/GitlabTokenSettings";
import { useSettingsStore } from "../../../src/renderer/stores/settings.store";
import { renderWithI18n } from "../../helpers/i18n";
import { installWindowMocks } from "../../helpers/window";

const SAMPLE_GITLAB_TOKEN = "glpat-fixture-secret-token";
const SAMPLE_SELF_HOSTED_TOKEN = "glpat-fixture-self-hosted-token";

describe("GitlabTokenSettings", () => {
  let setSettingsMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    setSettingsMock = vi.fn().mockResolvedValue(undefined);
    installWindowMocks({
      api: {
        settings: {
          get: vi.fn().mockResolvedValue({}),
          set: setSettingsMock,
        },
      },
    });
    useSettingsStore.setState({
      gitlabHost: "",
      gitlabUsername: "",
      gitlabToken: "",
    });
  });

  it("renders default unconfigured state with clear host, username, and token hints", async () => {
    await renderWithI18n(<GitlabTokenSettings />, { language: "zh" });

    expect(screen.getByText("GitLab 私有仓库认证")).toBeInTheDocument();
    expect(screen.getByTestId("gitlab-auth-status-badge")).toHaveTextContent(
      "未配置",
    );
    expect(screen.getByLabelText("GitLab 实例地址（可选）")).toHaveAttribute(
      "placeholder",
      "gitlab.com",
    );
    expect(screen.getByLabelText("用户名（可选）")).toHaveAttribute(
      "placeholder",
      "oauth2",
    );
    expect(
      screen.getByLabelText("GitLab Access Token / 密码"),
    ).toHaveAttribute("type", "password");
    expect(screen.getByRole("button", { name: "保存认证" })).toBeDisabled();
    expect(
      screen.queryByRole("button", { name: "清除配置" }),
    ).not.toBeInTheDocument();
  });

  it("saves a gitlab.com access token and does not expose stored plaintext in the DOM input value", async () => {
    const view = await renderWithI18n(<GitlabTokenSettings />, {
      language: "zh",
    });

    const tokenInput = screen.getByLabelText("GitLab Access Token / 密码");
    fireEvent.change(tokenInput, {
      target: { value: `  ${SAMPLE_GITLAB_TOKEN}  ` },
    });
    fireEvent.click(screen.getByRole("button", { name: "保存认证" }));

    await waitFor(() => {
      expect(screen.getByTestId("gitlab-auth-feedback")).toHaveTextContent(
        "GitLab 认证配置已保存。",
      );
    });
    expect(useSettingsStore.getState().gitlabHost).toBe("");
    expect(useSettingsStore.getState().gitlabUsername).toBe("");
    expect(useSettingsStore.getState().gitlabToken).toBe(SAMPLE_GITLAB_TOKEN);
    expect(screen.getByTestId("gitlab-auth-status-badge")).toHaveTextContent(
      "已配置 · gitlab.com",
    );
    // 保存后草稿清空，不将已存明文暴露在 DOM input value 属性中。
    expect(tokenInput).toHaveValue("");
    expect(view.container.innerHTML).not.toContain(SAMPLE_GITLAB_TOKEN);
  });

  it("normalizes and saves self-hosted host, custom username, and token", async () => {
    await renderWithI18n(<GitlabTokenSettings />, { language: "en" });

    const hostInput = screen.getByLabelText("GitLab Instance Host (Optional)");
    const usernameInput = screen.getByLabelText("Username (Optional)");
    const tokenInput = screen.getByLabelText("GitLab Access Token / Password");

    fireEvent.change(hostInput, {
      target: { value: "https://Git.Company.COM:8443/" },
    });
    fireEvent.change(usernameInput, {
      target: { value: "  ci-bot  " },
    });
    fireEvent.change(tokenInput, {
      target: { value: SAMPLE_SELF_HOSTED_TOKEN },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save Auth" }));

    await waitFor(() => {
      expect(screen.getByTestId("gitlab-auth-status-badge")).toHaveTextContent(
        "Configured · git.company.com:8443",
      );
    });
    expect(useSettingsStore.getState().gitlabHost).toBe(
      "git.company.com:8443",
    );
    expect(useSettingsStore.getState().gitlabUsername).toBe("ci-bot");
    expect(useSettingsStore.getState().gitlabToken).toBe(
      SAMPLE_SELF_HOSTED_TOKEN,
    );
    expect(hostInput).toHaveValue("git.company.com:8443");
  });

  it("shows localized validation errors for invalid host and colon/control-char username without mutating saved state", async () => {
    useSettingsStore.setState({
      gitlabHost: "git.company.com",
      gitlabUsername: "team-bot",
      gitlabToken: SAMPLE_SELF_HOSTED_TOKEN,
    });

    await renderWithI18n(<GitlabTokenSettings />, { language: "zh" });

    const hostInput = screen.getByLabelText("GitLab 实例地址（可选）");
    const usernameInput = screen.getByLabelText("用户名（可选）");

    // 含子路径的非法 host + 含冒号的非法用户名
    fireEvent.change(hostInput, {
      target: { value: "https://git.company.com/group/project" },
    });
    fireEvent.change(usernameInput, {
      target: { value: "alice:secret" },
    });
    fireEvent.click(screen.getByRole("button", { name: "保存认证" }));

    expect(screen.getByTestId("gitlab-host-error")).toHaveTextContent(
      "GitLab 实例地址格式无效",
    );
    expect(screen.getByTestId("gitlab-username-error")).toHaveTextContent(
      "用户名不能包含冒号",
    );
    // 非法提交绝不覆盖原已保存配置
    expect(useSettingsStore.getState().gitlabHost).toBe("git.company.com");
    expect(useSettingsStore.getState().gitlabUsername).toBe("team-bot");
    expect(useSettingsStore.getState().gitlabToken).toBe(
      SAMPLE_SELF_HOSTED_TOKEN,
    );

    // 含控制字符的用户名同样被本地化拦截（HTML text input 按规范自动剔除 \r/\n，故用 \u0007 验证控制字符分支）
    fireEvent.change(hostInput, { target: { value: "git.company.com" } });
    fireEvent.change(usernameInput, { target: { value: "alice\u0007bob" } });
    fireEvent.click(screen.getByRole("button", { name: "保存认证" }));

    expect(screen.getByTestId("gitlab-username-error")).toHaveTextContent(
      "用户名不能包含冒号",
    );
    expect(useSettingsStore.getState().gitlabUsername).toBe("team-bot");
  });

  it("toggles token draft visibility and clears all GitLab auth fields cleanly", async () => {
    useSettingsStore.setState({
      gitlabHost: "git.company.com",
      gitlabUsername: "team-bot",
      gitlabToken: SAMPLE_SELF_HOSTED_TOKEN,
    });

    await renderWithI18n(<GitlabTokenSettings />, { language: "zh" });

    const tokenInput = screen.getByLabelText("GitLab Access Token / 密码");
    expect(tokenInput).toHaveAttribute("type", "password");

    const showButton = screen.getByRole("button", { name: "显示凭据" });
    fireEvent.click(showButton);
    expect(tokenInput).toHaveAttribute("type", "text");

    const hideButton = screen.getByRole("button", { name: "隐藏凭据" });
    fireEvent.click(hideButton);
    expect(tokenInput).toHaveAttribute("type", "password");

    // 清除整组配置，避免残留孤立 host/username
    fireEvent.click(screen.getByRole("button", { name: "清除配置" }));

    await waitFor(() => {
      expect(screen.getByTestId("gitlab-auth-feedback")).toHaveTextContent(
        "已清除 GitLab 认证配置",
      );
    });
    expect(useSettingsStore.getState().gitlabHost).toBe("");
    expect(useSettingsStore.getState().gitlabUsername).toBe("");
    expect(useSettingsStore.getState().gitlabToken).toBe("");
    expect(screen.getByTestId("gitlab-auth-status-badge")).toHaveTextContent(
      "未配置",
    );
  });

  it("reports failure and preserves stored state when main persistence rejects save or clear", async () => {
    useSettingsStore.setState({
      gitlabHost: "git.company.com",
      gitlabUsername: "team-bot",
      gitlabToken: SAMPLE_SELF_HOSTED_TOKEN,
    });

    await renderWithI18n(<GitlabTokenSettings />, { language: "zh" });

    const hostInput = screen.getByLabelText("GitLab 实例地址（可选）");
    const usernameInput = screen.getByLabelText("用户名（可选）");
    const tokenInput = screen.getByLabelText("GitLab Access Token / 密码");

    // 1. 保存失败：显示失败提示、不误报已保存、保留原 store 值和用户草稿
    setSettingsMock.mockRejectedValueOnce(new Error("vault write denied"));
    fireEvent.change(hostInput, { target: { value: "git.next.internal" } });
    fireEvent.change(usernameInput, { target: { value: "next-bot" } });
    fireEvent.change(tokenInput, { target: { value: "glpat-pending-token" } });
    fireEvent.click(screen.getByRole("button", { name: "保存认证" }));

    await waitFor(() => {
      expect(screen.getByTestId("gitlab-auth-feedback")).toHaveTextContent(
        "无法保存 GitLab 认证配置，请检查输入内容后重试。",
      );
    });
    expect(screen.getByTestId("gitlab-auth-feedback")).not.toHaveTextContent(
      "已保存",
    );
    expect(useSettingsStore.getState().gitlabHost).toBe("git.company.com");
    expect(useSettingsStore.getState().gitlabUsername).toBe("team-bot");
    expect(useSettingsStore.getState().gitlabToken).toBe(
      SAMPLE_SELF_HOSTED_TOKEN,
    );
    expect(hostInput).toHaveValue("git.next.internal");
    expect(usernameInput).toHaveValue("next-bot");
    expect(tokenInput).toHaveValue("glpat-pending-token");

    // 2. 清除失败：显示失败提示、不误报已清除、原 store 值纹丝不动
    setSettingsMock.mockRejectedValueOnce(new Error("vault clear denied"));
    fireEvent.click(screen.getByRole("button", { name: "清除配置" }));

    await waitFor(() => {
      expect(screen.getByTestId("gitlab-auth-feedback")).toHaveTextContent(
        "无法保存 GitLab 认证配置，请检查输入内容后重试。",
      );
    });
    expect(screen.getByTestId("gitlab-auth-feedback")).not.toHaveTextContent(
      "已清除",
    );
    expect(useSettingsStore.getState().gitlabHost).toBe("git.company.com");
    expect(useSettingsStore.getState().gitlabUsername).toBe("team-bot");
    expect(useSettingsStore.getState().gitlabToken).toBe(
      SAMPLE_SELF_HOSTED_TOKEN,
    );
  });

  it("keeps the existing stored token intact when a replacement token draft is typed and cleared back to empty", async () => {
    useSettingsStore.setState({
      gitlabHost: "git.company.com",
      gitlabUsername: "team-bot",
      gitlabToken: SAMPLE_SELF_HOSTED_TOKEN,
    });

    await renderWithI18n(<GitlabTokenSettings />, { language: "zh" });

    const usernameInput = screen.getByLabelText("用户名（可选）");
    const tokenInput = screen.getByLabelText("GitLab Access Token / 密码");

    // 先键入替代令牌再删空，并修改用户名后保存
    fireEvent.change(tokenInput, { target: { value: "glpat-temporary" } });
    fireEvent.change(tokenInput, { target: { value: "" } });
    fireEvent.change(usernameInput, { target: { value: "release-bot" } });
    fireEvent.click(screen.getByRole("button", { name: "保存认证" }));

    await waitFor(() => {
      expect(screen.getByTestId("gitlab-auth-feedback")).toHaveTextContent(
        "GitLab 认证配置已保存。",
      );
    });

    const savedPatch = setSettingsMock.mock.calls[0]?.[0];
    expect(savedPatch).toEqual({
      gitlabHost: "git.company.com",
      gitlabUsername: "release-bot",
    });
    expect(savedPatch).not.toHaveProperty("gitlabToken");
    expect(useSettingsStore.getState().gitlabUsername).toBe("release-bot");
    expect(useSettingsStore.getState().gitlabToken).toBe(
      SAMPLE_SELF_HOSTED_TOKEN,
    );
  });

  it("does not overwrite dirty host or username drafts during async store hydration", async () => {
    await renderWithI18n(<GitlabTokenSettings />, { language: "zh" });

    const hostInput = screen.getByLabelText("GitLab 实例地址（可选）");
    const usernameInput = screen.getByLabelText("用户名（可选）");

    // 用户开始编辑 host 与 username 草稿
    fireEvent.change(hostInput, { target: { value: "git.editing.local" } });
    fireEvent.change(usernameInput, { target: { value: "editing-user" } });

    // 主进程异步回填旧值，不得冲掉用户正在编辑的草稿
    act(() => {
      useSettingsStore.setState({
        gitlabHost: "git.hydrated.internal",
        gitlabUsername: "hydrated-bot",
        gitlabToken: SAMPLE_SELF_HOSTED_TOKEN,
      });
    });

    expect(hostInput).toHaveValue("git.editing.local");
    expect(usernameInput).toHaveValue("editing-user");
  });
});
