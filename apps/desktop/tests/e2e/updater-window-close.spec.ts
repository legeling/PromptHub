import fs from "node:fs";
import path from "node:path";
import { expect, test } from "@playwright/test";
import {
  captureAppPage,
  closePromptHub,
  launchPromptHub,
  sendAppCommand,
  setAppLanguage,
} from "./helpers/electron";

// Exercises the real app's window policy with Electron's update-quit event.
// The event is injected: signed payload download/replacement is a separate gate.
test("update quit closes the window even when ordinary close keeps the app in the tray", async () => {
  const { app, page, userDataDir } =
    await test.step("launch isolated app", () => launchPromptHub(null));
  try {
    await page.evaluate(() => {
      window.electron.setMinimizeToTray(true);
      window.electron.setCloseAction("minimize");
    });
    // A round trip on the same renderer confirms the settings messages arrived.
    await page.evaluate(() => window.electron.updater?.getVersion());

    const ordinaryClose =
      await test.step("ordinary close keeps window alive", () =>
        app.evaluate(({ BrowserWindow }) => {
          const win = BrowserWindow.getAllWindows()[0];
          if (!win) throw new Error("PromptHub window was not created");
          win.close();
          return { destroyed: win.isDestroyed(), visible: win.isVisible() };
        }));
    expect(ordinaryClose).toEqual({ destroyed: false, visible: false });

    await test.step("update quit releases the database before closing the real window", async () => {
      const lease = path.join(
        userDataDir,
        "data",
        "prompthub.db.clients",
        `${app.process().pid}.json`,
      );
      expect(fs.existsSync(lease)).toBe(true);
      const mainId = await app.evaluate(
        ({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].id,
      );
      expect(
        await page.evaluate(() => window.electron.quickPicker?.toggle()),
      ).toBe(true);
      await page.evaluate(() => window.electron.quickPicker?.hide());
      const cleanup = await app.evaluate(
        ({ autoUpdater, app, BrowserWindow, Tray }, id) => {
          const picker = BrowserWindow.getAllWindows().find(
            (win) => win.id !== id,
          );
          if (!picker) {
            throw new Error("Quick picker did not open");
          }
          const destroy = Tray.prototype.destroy;
          const logError = console.error;
          let calls = 0;
          let failures = 0;
          try {
            // 真实销毁托盘后注入单步故障，验证后续窗口和数据库释放未被打断。
            Tray.prototype.destroy = function () {
              calls += 1;
              destroy.call(this);
              throw new Error("injected tray failure");
            };
            console.error = (...args) => {
              if (args[0] === "[Quit] cleanup failed" && args[1] === "tray") {
                failures += 1;
              } else {
                logError(...args);
              }
            };
            autoUpdater.emit("before-quit-for-update");
            app.emit("before-quit");
            return {
              calls,
              failures,
              pickerDestroyed: picker.isDestroyed(),
            };
          } finally {
            Tray.prototype.destroy = destroy;
            console.error = logError;
          }
        },
        mainId,
      );
      expect(cleanup).toEqual({
        calls: 1,
        failures: 1,
        pickerDestroyed: true,
      });
      // 在主进程还活着时断言，防止进程 exit 钩子代为清理而假通过。
      expect(fs.existsSync(lease)).toBe(false);
      await app.evaluate(({ BrowserWindow }) => {
        const win = BrowserWindow.getAllWindows()[0];
        if (!win) {
          throw new Error("Ordinary close unexpectedly destroyed the window");
        }
        win.close();
      });
      await expect.poll(() => page.isClosed()).toBe(true);
    });
  } finally {
    await closePromptHub(app, userDataDir);
  }
});

test("an installation IPC failure remains visible after clicking Install Now", async ({}, testInfo) => {
  const { app, page, userDataDir } = await launchPromptHub(null);
  try {
    await setAppLanguage(page, "en");
    await sendAppCommand(app, { type: "updater:open" });
    await expect(page.getByRole("dialog")).toBeVisible();
    // Prepare downloaded metadata and a failed transport, not a fake installer.
    // The click, preload invocation, IPC rejection and error rendering are real.
    await app.evaluate(({ BrowserWindow, ipcMain }) => {
      ipcMain.removeHandler("updater:install");
      BrowserWindow.getAllWindows()[0].webContents.send("updater:status", {
        status: "downloaded",
        info: {
          version: "0.6.2",
          releaseNotes: "Installation regression fixture",
        },
      });
    });
    await page.getByRole("button", { name: "Install Now" }).click();
    await expect(
      page.getByText(/No handler registered for 'updater:install'/),
    ).toBeVisible();
    await captureAppPage(
      app,
      page,
      testInfo.outputPath("install-ipc-error.png"),
    );
  } finally {
    await closePromptHub(app, userDataDir);
  }
});
