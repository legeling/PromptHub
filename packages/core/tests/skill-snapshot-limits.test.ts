import fs from "node:fs/promises";
import type { Dirent, Stats } from "node:fs";
import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Exercise the real traversal and reads at small injectable capacity boundaries.
vi.mock("@prompthub/shared/constants/skill-package", async (original) => ({
  ...(await original<
    typeof import("@prompthub/shared/constants/skill-package")
  >()),
  MAX_SKILL_PACKAGE_DEPTH: 2,
  MAX_SKILL_PACKAGE_ENTRIES: 6,
  MAX_SKILL_PACKAGE_FILES: 4,
  MAX_SKILL_PACKAGE_FILE_BYTES: 8,
  MAX_SKILL_PACKAGE_TOTAL_BYTES: 12,
}));
import {
  readSkillFileSnapshots,
  replaceSkillFileSnapshots,
} from "../src/skills/file-snapshot";

describe("Skill snapshot capacity and IO failures", () => {
  let root: string;
  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "skill-limits-"));
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(root, { recursive: true, force: true });
  });

  it("rejects non-directory roots and unreadable ignore files", async () => {
    await fs.writeFile(path.join(root, "plain"), "x");
    await expect(
      readSkillFileSnapshots(path.join(root, "plain")),
    ).rejects.toThrow(/not a directory/);

    const ignorePath = path.join(root, ".prompthubignore");
    await fs.mkdir(ignorePath);
    await expect(readSkillFileSnapshots(root)).rejects.toThrow(/unsafe file/);
    await fs.rm(ignorePath, { recursive: true, force: true });

    let symlinkCreated = false;
    try {
      await fs.symlink(path.join(root, "plain"), ignorePath);
      symlinkCreated = true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (process.platform !== "win32" || code !== "EPERM") {
        throw error;
      }
    }

    if (!symlinkCreated) {
      const realIgnorePath = path.join(
        await fs.realpath(root),
        ".prompthubignore",
      );
      const actualLstat = fs.lstat.bind(fs);
      vi.spyOn(fs, "lstat").mockImplementation(async (...args) => {
        if (path.resolve(String(args[0])) === path.resolve(realIgnorePath)) {
          return {
            isSymbolicLink: () => true,
            isFile: () => false,
            isDirectory: () => false,
          } as unknown as Stats;
        }
        return actualLstat(...args);
      });
    }

    await expect(readSkillFileSnapshots(root)).rejects.toThrow();
  });
  it("honors explicit ignores and does not snapshot the derived bundle marker", async () => {
    await fs.writeFile(path.join(root, ".prompthubignore"), "drop\n");
    await fs.writeFile(path.join(root, "drop"), "omitted");
    await fs.writeFile(path.join(root, "keep"), "keep");
    await fs.writeFile(path.join(root, ".canonical-bundle-hash"), "hash");
    const files = await readSkillFileSnapshots(root);
    expect(
      files.some((file) =>
        ["drop", ".canonical-bundle-hash"].includes(file.relativePath),
      ),
    ).toBe(false);
    expect(files).toContainEqual({ relativePath: "keep", content: "keep" });
  });
  it("bounds directory count, nesting and total bytes", async () => {
    for (let i = 0; i < 7; i++) await fs.mkdir(path.join(root, `dir-${i}`));
    await expect(readSkillFileSnapshots(root)).rejects.toThrow(/entry limit/);
    for (let i = 0; i < 7; i++) await fs.rmdir(path.join(root, `dir-${i}`));
    await fs.mkdir(path.join(root, "a/b/c"), { recursive: true });
    await expect(readSkillFileSnapshots(root)).rejects.toThrow(/depth limit/);
    await fs.rm(path.join(root, "a"), { recursive: true });
    await fs.writeFile(path.join(root, "one"), "12345678");
    await fs.writeFile(path.join(root, "two"), "12345678");
    await expect(readSkillFileSnapshots(root)).rejects.toThrow(
      /total byte limit/,
    );
  });
  it("rejects non-regular directory entries across all platforms without opening them", async () => {
    const fakeEntry = {
      name: "device-pipe",
      isFile: () => false,
      isDirectory: () => false,
      isSymbolicLink: () => false,
      isFIFO: () => true,
      isSocket: () => false,
      isCharacterDevice: () => false,
      isBlockDevice: () => false,
    } as unknown as Dirent;
    const realRoot = await fs.realpath(root);
    const actualReaddir = fs.readdir.bind(fs);
    const openSpy = vi.spyOn(fs, "open");
    vi.spyOn(fs, "readdir").mockImplementation(
      (async (...args: Parameters<typeof fs.readdir>) => {
        if (path.resolve(String(args[0])) === path.resolve(realRoot)) {
          return [fakeEntry];
        }
        return actualReaddir(...args);
      }) as typeof fs.readdir,
    );

    await expect(readSkillFileSnapshots(root)).rejects.toThrow(/unsafe file/);
    const openedPipe = openSpy.mock.calls.some(
      (call) => path.basename(String(call[0])) === "device-pipe",
    );
    expect(openedPipe).toBe(false);
  });

  it.skipIf(process.platform === "win32")(
    "rejects a real POSIX FIFO without opening it",
    async () => {
      const openSpy = vi.spyOn(fs, "open");
      execFileSync("mkfifo", [path.join(root, "fifo")], { timeout: 5_000 });
      await expect(readSkillFileSnapshots(root)).rejects.toThrow(/unsafe file/);
      const openedFifo = openSpy.mock.calls.some(
        (call) => path.basename(String(call[0])) === "fifo",
      );
      expect(openedFifo).toBe(false);
    },
  );
  it("stops a file that grows beyond the initial stat and still closes it", async () => {
    const target = path.join(root, "growing");
    await fs.writeFile(target, "");
    const open = fs.open.bind(fs);
    const close = vi.fn();
    vi.spyOn(fs, "open").mockImplementation(async (...args) => {
      const handle = await open(...args);
      if (path.basename(String(args[0])) === "growing") {
        const stat = handle.stat.bind(handle);
        vi.spyOn(handle, "stat").mockImplementation(async () => {
          const initial = await stat();
          await fs.writeFile(target, "123456789");
          return initial;
        });
        const actualClose = handle.close.bind(handle);
        vi.spyOn(handle, "close").mockImplementation(async () => {
          close();
          await actualClose();
        });
      }
      return handle;
    });
    await expect(readSkillFileSnapshots(root)).rejects.toThrow(/file limit/);
    expect(close).toHaveBeenCalledOnce();
  });
  it("does not replace a live package when the first rename is denied", async () => {
    const target = path.join(root, "live");
    await fs.mkdir(target);
    await fs.writeFile(path.join(target, "old"), "old");
    vi.spyOn(fs, "rename").mockRejectedValue(new Error("permission denied"));
    await expect(
      replaceSkillFileSnapshots(target, [
        { relativePath: "new", content: "new" },
      ]),
    ).rejects.toThrow("permission denied");
    expect(await fs.readFile(path.join(target, "old"), "utf8")).toBe("old");
    expect(await fs.readdir(root)).toEqual(["live"]);
  });
});
