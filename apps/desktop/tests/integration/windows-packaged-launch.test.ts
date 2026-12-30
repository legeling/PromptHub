import { expect, it, vi } from "vitest";
import { IPC_CHANNELS } from "@prompthub/shared/constants";
import { createPackagedStartupSmokeController } from "../../src/main/testing/release-smoke-profile";
import {
  createSkillTestRuntime,
  invokeSkillIPC,
} from "./helpers/skill-runtime";
import { registerSettingsIPC } from "../../src/main/ipc/settings.ipc";
import { getDatabasePath } from "@prompthub/core/runtime-paths";
import { DatabaseAdapter, closeDatabase } from "@prompthub/db";
import { ensureCanonicalStorageAuthorityOnStartup } from "../../src/main/services/canonical-storage-startup";
import { checkUpgradeRows } from "../../scripts/smoke-windows-packaged-startup.mts";

it("reopens the installed upgrade fixture without recovery or a catalog rebuild", async () => {
  const runtime = await createSkillTestRuntime();
  try {
    const sourceDatabasePath = getDatabasePath();
    closeDatabase();
    const database = new DatabaseAdapter(sourceDatabasePath);
    try {
      checkUpgradeRows(database, runtime.profile, { seed: true });
    } finally {
      database.close();
    }
    const result = await ensureCanonicalStorageAuthorityOnStartup({
      activeRoot: runtime.profile,
      sourceDatabasePath,
    });
    expect(result).toEqual({ status: "already-canonical" });
    const reopened = new DatabaseAdapter(sourceDatabasePath);
    try {
      checkUpgradeRows(reopened, runtime.profile);
      const onExit = vi.fn();
      const logMigration = vi.fn();
      const controller = createPackagedStartupSmokeController({
        enabled: true,
        onExit,
        logMigration,
      });
      registerSettingsIPC(reopened, {
        onRendererPersistenceMigration:
          controller.onRendererPersistenceMigration,
        onRendererPersistenceRead: controller.onRendererPersistenceRead,
      });
      controller.onWindowReady();
      await invokeSkillIPC(
        IPC_CHANNELS.SETTINGS_RENDERER_PERSISTENCE_MIGRATE,
        {},
      );
      expect(logMigration).toHaveBeenCalledWith("already-complete");
      expect(onExit).not.toHaveBeenCalled();
      await expect(
        invokeSkillIPC(IPC_CHANNELS.SETTINGS_RENDERER_PERSISTENCE_GET),
      ).resolves.toMatchObject({ migrationComplete: true });
      expect(onExit).toHaveBeenCalledOnce();
    } finally {
      reopened.close();
    }
  } finally {
    runtime.dispose();
  }
});
