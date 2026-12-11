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
    useSettingsStore.getState().setGitlabUsername(" alice\r\n ");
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

    // Repository URL with non-root path must throw and MUST NOT silently clear host to "" (which would rebind token to gitlab.com).
    expect(() =>
      useSettingsStore
        .getState()
        .setGitlabHost("https://gitlab.corp.internal:8443/group/repo"),
    ).toThrow(/Invalid GitLab host/);
    expect(useSettingsStore.getState().gitlabHost).toBe(
      "gitlab.corp.internal:8443",
    );

    // Clearing gitlabHost explicitly with empty string is allowed.
    useSettingsStore.getState().setGitlabHost("");
    expect(useSettingsStore.getState().gitlabHost).toBe("");

    // RFC 7617 forbids ':' in Basic Auth usernames.
    expect(() =>
      useSettingsStore.getState().setGitlabUsername("alice:evil"),
    ).toThrow(/Invalid GitLab username/);
    expect(useSettingsStore.getState().gitlabUsername).toBe("alice");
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
});
