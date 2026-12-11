import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getSettingsStateSnapshot,
  SENSITIVE_SETTINGS_FIELDS,
} from "../../../src/renderer/services/settings-snapshot";

const rendererPersistence = window.api.settings.rendererPersistence;
const changeLanguageMock = vi.fn();

vi.mock("../../../src/renderer/i18n", () => ({
  __esModule: true,
  default: { language: "en" },
  changeLanguage: changeLanguageMock,
}));

async function importStoreWithSpy() {
  vi.resetModules();
  const setSpy = vi.fn().mockResolvedValue(undefined);
  const getSpy = vi.fn().mockResolvedValue({
    gitlabHost: "",
    gitlabUsername: "",
    gitlabToken: "",
  });
  window.api.settings.get = getSpy;
  window.api.settings.set = setSpy;
  const mod = await import("../../../src/renderer/stores/settings.store");
  await Promise.resolve();
  return {
    useSettingsStore: mod.useSettingsStore,
    loadSettingsFromMainProcess: mod.loadSettingsFromMainProcess,
    setSpy,
    getSpy,
  };
}

function lastPayloadWithKey(
  spy: ReturnType<typeof vi.fn>,
  key: string,
): Record<string, unknown> | undefined {
  for (let i = spy.mock.calls.length - 1; i >= 0; i -= 1) {
    const payload = spy.mock.calls[i]?.[0] as
      | Record<string, unknown>
      | undefined;
    if (payload && key in payload) {
      return payload;
    }
  }
  return undefined;
}

describe("settings store · GitLab authentication fields (GH #250)", () => {
  beforeEach(() => {
    window.api.settings.rendererPersistence = rendererPersistence;
    changeLanguageMock.mockReset();
    localStorage.clear();
  });

  afterEach(() => {
    window.api.settings.rendererPersistence = rendererPersistence;
    localStorage.clear();
  });

  it("normalizes gitlabHost, sanitizes username/token, pushes to main, and never writes gitlabToken to localStorage", async () => {
    const { useSettingsStore, setSpy } = await importStoreWithSpy();

    useSettingsStore
      .getState()
      .setGitlabHost("HTTPS://GitLab.Corp.Internal:8443/");
    useSettingsStore.getState().setGitlabUsername(" alice ");
    useSettingsStore.getState().setGitlabToken(" glpat-RendererSecret123\n ");

    expect(useSettingsStore.getState().gitlabHost).toBe(
      "gitlab.corp.internal:8443",
    );
    expect(useSettingsStore.getState().gitlabUsername).toBe("alice");
    expect(useSettingsStore.getState().gitlabToken).toBe(
      "glpat-RendererSecret123",
    );

    expect(lastPayloadWithKey(setSpy, "gitlabHost")?.gitlabHost).toBe(
      "gitlab.corp.internal:8443",
    );
    expect(lastPayloadWithKey(setSpy, "gitlabUsername")?.gitlabUsername).toBe(
      "alice",
    );
    expect(lastPayloadWithKey(setSpy, "gitlabToken")?.gitlabToken).toBe(
      "glpat-RendererSecret123",
    );

    const persistedRaw = localStorage.getItem("prompthub-settings") ?? "";
    expect(persistedRaw).not.toContain("glpat-RendererSecret123");

    // Control-character-only or control-character-bearing host inputs must throw and MUST preserve prior enterprise host (never reset to "" / gitlab.com).
    for (const invalidHost of [
      "\r\n",
      "\u0000",
      " \n ",
      "gitlab.corp.internal\r\n",
      "https://gitlab.corp.internal:8443/group/repo",
    ]) {
      expect(() =>
        useSettingsStore.getState().setGitlabHost(invalidHost),
      ).toThrow(/Invalid GitLab host/);
      expect(useSettingsStore.getState().gitlabHost).toBe(
        "gitlab.corp.internal:8443",
      );
    }

    // Explicit empty string or plain spaces/tabs clear gitlabHost cleanly.
    useSettingsStore.getState().setGitlabHost("  \t ");
    expect(useSettingsStore.getState().gitlabHost).toBe("");

    // RFC 7617 forbids ':' and control characters in Basic Auth usernames without overwriting prior username.
    for (const invalidUsername of ["alice:evil", "\r\n", "\u0000", "alice\n"]) {
      expect(() =>
        useSettingsStore.getState().setGitlabUsername(invalidUsername),
      ).toThrow(/Invalid GitLab username/);
      expect(useSettingsStore.getState().gitlabUsername).toBe("alice");
    }
    useSettingsStore.getState().setGitlabUsername("   ");
    expect(useSettingsStore.getState().gitlabUsername).toBe("");
  });

  it("scrubs persisted gitlabToken during hydration and hydrates main-process GitLab fields on demand", async () => {
    Reflect.deleteProperty(window.api.settings, "rendererPersistence");
    localStorage.setItem(
      "prompthub-settings",
      JSON.stringify({
        state: {
          gitlabHost: "gitlab.corp.internal",
          gitlabUsername: "alice",
          gitlabToken: "glpat-LeakedInLocalStorage",
        },
        version: 20,
      }),
    );

    const snapshot = getSettingsStateSnapshot({
      excludeFields: SENSITIVE_SETTINGS_FIELDS,
    });
    expect(snapshot?.state).not.toHaveProperty("gitlabHost");
    expect(snapshot?.state).not.toHaveProperty("gitlabUsername");
    expect(snapshot?.state).not.toHaveProperty("gitlabToken");

    const { useSettingsStore, loadSettingsFromMainProcess, getSpy } =
      await importStoreWithSpy();
    expect(useSettingsStore.getState().gitlabToken).toBe("");
    expect(localStorage.getItem("prompthub-settings") ?? "").not.toContain(
      "glpat-LeakedInLocalStorage",
    );

    getSpy.mockResolvedValueOnce({
      gitlabHost: "gitlab.corp.internal:8443",
      gitlabUsername: "deploy-bot",
      gitlabToken: "glpat-HydratedFromMain",
    });
    await loadSettingsFromMainProcess();
    expect(useSettingsStore.getState().gitlabHost).toBe(
      "gitlab.corp.internal:8443",
    );
    expect(useSettingsStore.getState().gitlabUsername).toBe("deploy-bot");
    expect(useSettingsStore.getState().gitlabToken).toBe(
      "glpat-HydratedFromMain",
    );
  });

  it("atomically persists GitLab auth settings and preserves store state when main persistence rejects on save or clear", async () => {
    const { useSettingsStore, setSpy } = await importStoreWithSpy();

    // 1. 首次原子保存完整凭据
    await useSettingsStore.getState().saveGitlabAuthSettings({
      gitlabHost: "https://GitLab.Corp.Internal:8443/",
      gitlabUsername: "  deploy-bot  ",
      gitlabToken: "  glpat-AtomicSecret1  ",
    });

    expect(setSpy).toHaveBeenLastCalledWith({
      gitlabHost: "gitlab.corp.internal:8443",
      gitlabUsername: "deploy-bot",
      gitlabToken: "glpat-AtomicSecret1",
    });
    expect(useSettingsStore.getState().gitlabHost).toBe(
      "gitlab.corp.internal:8443",
    );
    expect(useSettingsStore.getState().gitlabUsername).toBe("deploy-bot");
    expect(useSettingsStore.getState().gitlabToken).toBe("glpat-AtomicSecret1");

    // 2. 缺省 gitlabToken 时仅提交 host/username，不覆盖已有令牌
    await useSettingsStore.getState().saveGitlabAuthSettings({
      gitlabHost: "gitlab.corp.internal:8443",
      gitlabUsername: "release-bot",
    });

    const partialPayload = setSpy.mock.calls[setSpy.mock.calls.length - 1]?.[0];
    expect(partialPayload).toEqual({
      gitlabHost: "gitlab.corp.internal:8443",
      gitlabUsername: "release-bot",
    });
    expect(partialPayload).not.toHaveProperty("gitlabToken");
    expect(useSettingsStore.getState().gitlabToken).toBe("glpat-AtomicSecret1");

    // 3. 故障注入：保存时主进程拒绝写入 -> 抛出异常且原 store 值保持不变
    setSpy.mockRejectedValueOnce(new Error("EACCES: vault locked"));
    await expect(
      useSettingsStore.getState().saveGitlabAuthSettings({
        gitlabHost: "git.other.internal",
        gitlabUsername: "other-bot",
        gitlabToken: "glpat-OtherSecret",
      }),
    ).rejects.toThrow("EACCES: vault locked");

    expect(useSettingsStore.getState().gitlabHost).toBe(
      "gitlab.corp.internal:8443",
    );
    expect(useSettingsStore.getState().gitlabUsername).toBe("release-bot");
    expect(useSettingsStore.getState().gitlabToken).toBe("glpat-AtomicSecret1");

    // 4. 故障注入：清除时主进程拒绝写入 -> 抛出异常且原 store 值保持不变
    setSpy.mockRejectedValueOnce(new Error("EIO: disk write failed"));
    await expect(
      useSettingsStore.getState().saveGitlabAuthSettings({
        gitlabHost: "",
        gitlabUsername: "",
        gitlabToken: "",
      }),
    ).rejects.toThrow("EIO: disk write failed");

    expect(useSettingsStore.getState().gitlabHost).toBe(
      "gitlab.corp.internal:8443",
    );
    expect(useSettingsStore.getState().gitlabUsername).toBe("release-bot");
    expect(useSettingsStore.getState().gitlabToken).toBe("glpat-AtomicSecret1");

    // 5. 严格校验拒绝非法输入且不触发主进程写入
    const callCountBeforeInvalid = setSpy.mock.calls.length;
    await expect(
      useSettingsStore.getState().saveGitlabAuthSettings({
        gitlabHost: "gitlab.corp.internal:8443",
        gitlabUsername: "alice:bad",
      }),
    ).rejects.toThrow(/Invalid GitLab username/);
    await expect(
      useSettingsStore.getState().saveGitlabAuthSettings({
        gitlabHost: "gitlab.corp.internal:8443",
        gitlabUsername: "release-bot",
        gitlabToken: "glpat-bad\ntoken",
      }),
    ).rejects.toThrow(/Invalid GitLab token/);
    expect(setSpy).toHaveBeenCalledTimes(callCountBeforeInvalid);
  });
});
