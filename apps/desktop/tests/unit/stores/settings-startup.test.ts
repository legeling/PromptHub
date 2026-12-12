import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

// See issue #115 — when the user toggles "minimize on launch" in the UI,
// the setting was only persisted to localStorage (zustand persist). The main
// process — which reads from the SQLite settings table — never saw it.
// This suite guards that the store now also pushes the value to main via
// window.api.settings.set.

const changeLanguageMock = vi.fn();

vi.mock("../../../src/renderer/i18n", () => ({
  __esModule: true,
  default: { language: "en" },
  changeLanguage: changeLanguageMock,
}));

async function importStoreWithSpy() {
  vi.resetModules();
  localStorage.clear();
  const setSpy = vi.fn().mockResolvedValue(undefined);
  const getSpy = vi.fn().mockResolvedValue({});
  const setAutoLaunchSpy = vi.fn().mockResolvedValue({ applied: true });
  const setMinimizeToTraySpy = vi.fn();
  window.api.settings.set = setSpy;
  window.api.settings.get = getSpy;
  window.electron = {
    ...window.electron,
    setAutoLaunch: setAutoLaunchSpy,
    setMinimizeToTray: setMinimizeToTraySpy,
  };
  const mod = await import("../../../src/renderer/stores/settings.store");
  // Wait one microtask so any async rehydration callback can settle.
  await Promise.resolve();
  return {
    loadSettingsFromMainProcess: mod.loadSettingsFromMainProcess,
    useSettingsStore: mod.useSettingsStore,
    setSpy,
    getSpy,
    setAutoLaunchSpy,
    setMinimizeToTraySpy,
  };
}

function lastPayloadWithKey(
  spy: ReturnType<typeof vi.fn>,
  key: string,
): Record<string, unknown> | undefined {
  // Scan from the most recent call backwards so we pick up the latest write.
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

describe("settings startup behavior sync (issue #115)", () => {
  beforeEach(() => {
    changeLanguageMock.mockReset();
    localStorage.clear();
  });

  afterEach(() => {
    localStorage.clear();
  });

  it.each([
    { value: true, label: "true" },
    { value: false, label: "false" },
  ])(
    "syncs minimizeOnLaunch=$label to the main process when toggled",
    async ({ value }) => {
      const { useSettingsStore, setSpy } = await importStoreWithSpy();

      useSettingsStore.getState().setMinimizeOnLaunch(value);

      expect(useSettingsStore.getState().minimizeOnLaunch).toBe(value);
      expect(
        lastPayloadWithKey(setSpy, "minimizeOnLaunch")?.minimizeOnLaunch,
      ).toBe(value);
    },
  );

  it.each([
    { value: true, label: "true" },
    { value: false, label: "false" },
  ])(
    "syncs launchAtStartup=$label to the main process when toggled",
    async ({ value }) => {
      const { useSettingsStore, setSpy } = await importStoreWithSpy();

      useSettingsStore.getState().setLaunchAtStartup(value);

      expect(useSettingsStore.getState().launchAtStartup).toBe(value);
      expect(
        lastPayloadWithKey(setSpy, "launchAtStartup")?.launchAtStartup,
      ).toBe(value);
    },
  );

  it("does not redundantly call setAutoLaunch on hydration or applyTheme while keeping tray state synced", async () => {
    const {
      loadSettingsFromMainProcess,
      useSettingsStore,
      getSpy,
      setAutoLaunchSpy,
      setMinimizeToTraySpy,
    } = await importStoreWithSpy();
    getSpy.mockResolvedValueOnce({
      launchAtStartup: true,
      minimizeOnLaunch: true,
    });

    await loadSettingsFromMainProcess();
    expect(setAutoLaunchSpy).not.toHaveBeenCalled();
    expect(setMinimizeToTraySpy).toHaveBeenCalledWith(true);

    setMinimizeToTraySpy.mockClear();
    useSettingsStore.getState().applyTheme();
    expect(setAutoLaunchSpy).not.toHaveBeenCalled();
    expect(setMinimizeToTraySpy).toHaveBeenCalledWith(true);
  });

  it("falls back to false for malformed non-boolean startup values without writing true back to main", async () => {
    const {
      loadSettingsFromMainProcess,
      useSettingsStore,
      getSpy,
      setSpy,
      setAutoLaunchSpy,
      setMinimizeToTraySpy,
    } = await importStoreWithSpy();
    getSpy.mockResolvedValueOnce({
      launchAtStartup: "yes",
      minimizeOnLaunch: "no",
    });

    await loadSettingsFromMainProcess();

    expect(useSettingsStore.getState().launchAtStartup).toBe(false);
    expect(useSettingsStore.getState().minimizeOnLaunch).toBe(false);
    expect(lastPayloadWithKey(setSpy, "launchAtStartup")).toBeUndefined();
    expect(lastPayloadWithKey(setSpy, "minimizeOnLaunch")).toBeUndefined();
    expect(setAutoLaunchSpy).not.toHaveBeenCalled();
    expect(setMinimizeToTraySpy).toHaveBeenCalledWith(false);
  });

  it("defaults missing minimizeOnLaunch to true while keeping launchAtStartup false on empty main settings", async () => {
    const { loadSettingsFromMainProcess, useSettingsStore, getSpy, setSpy } =
      await importStoreWithSpy();
    getSpy.mockResolvedValueOnce({});

    await loadSettingsFromMainProcess();

    expect(useSettingsStore.getState().launchAtStartup).toBe(false);
    expect(useSettingsStore.getState().minimizeOnLaunch).toBe(true);
    expect(lastPayloadWithKey(setSpy, "launchAtStartup")?.launchAtStartup).toBe(
      false,
    );
    expect(
      lastPayloadWithKey(setSpy, "minimizeOnLaunch")?.minimizeOnLaunch,
    ).toBe(true);
  });

  it("passes preserveDisabled when toggling minimizeOnLaunch in both directions and omits it on explicit launchAtStartup toggle", async () => {
    const { useSettingsStore, setAutoLaunchSpy } = await importStoreWithSpy();

    useSettingsStore.getState().setLaunchAtStartup(true);
    expect(setAutoLaunchSpy).toHaveBeenLastCalledWith(true, true);

    useSettingsStore.getState().setMinimizeOnLaunch(false);
    expect(setAutoLaunchSpy).toHaveBeenLastCalledWith(true, false, {
      preserveDisabled: true,
    });

    useSettingsStore.getState().setMinimizeOnLaunch(true);
    expect(setAutoLaunchSpy).toHaveBeenLastCalledWith(true, true, {
      preserveDisabled: true,
    });

    setAutoLaunchSpy.mockClear();
    useSettingsStore.getState().setLaunchAtStartup(false);
    expect(setAutoLaunchSpy).toHaveBeenLastCalledWith(false, true);

    setAutoLaunchSpy.mockClear();
    useSettingsStore.getState().setMinimizeOnLaunch(false);
    expect(setAutoLaunchSpy).not.toHaveBeenCalled();
  });
});
