import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { configureRuntimePaths, resetRuntimePaths } from "../src/runtime-paths";
import { afterEach, describe, expect, it } from "vitest";
import { validateRepoPackageInventory } from "../src/cli/skill/paths";
import {
  MAX_SKILL_PACKAGE_FILE_BYTES,
  MAX_SKILL_PACKAGE_TOTAL_BYTES,
} from "@prompthub/shared/constants/skill-package";
describe("package capacity independent of content scanning", () => {
  const roots: string[] = [];
  const makeRoot = async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "prompthub-inventory-"),
    );
    configureRuntimePaths({ userDataPath: path.join(root, "profile") });
    roots.push(root);
    return root;
  };
  const sparseFile = async (file: string, bytes: number) => {
    const handle = await fs.open(file, "w");
    try {
      await handle.truncate(bytes);
    } finally {
      await handle.close();
    }
  };
  afterEach(async () => {
    resetRuntimePaths();
    for (const root of roots.splice(0))
      await fs.rm(root, { recursive: true, force: true });
  });
  it("allows large local Skill asset inventories beyond retired 500-file / 20 MiB limits", async () => {
    const root = await makeRoot();
    await expect(validateRepoPackageInventory(root)).resolves.toBeUndefined();
    await fs.mkdir(path.join(root, "templates"), { recursive: true });
    await sparseFile(
      path.join(root, "templates", "deck-template.pptx"),
      25 * 1024 * 1024,
    );
    await fs.writeFile(
      path.join(root, "credentials.txt"),
      "password=correct-horse-battery-staple",
    );
    await Promise.all(
      Array.from({ length: 600 }, (_, index) =>
        fs.writeFile(path.join(root, "templates", `icon-${index}.svg`), "<svg/>"),
      ),
    );
    await expect(validateRepoPackageInventory(root)).resolves.toBeUndefined();
  });

  it("rejects extreme binary and total byte overflows using metadata only", async () => {
    const root = await makeRoot();
    const file = path.join(root, "large.bin");
    await sparseFile(file, MAX_SKILL_PACKAGE_FILE_BYTES + 1);
    await expect(validateRepoPackageInventory(root)).rejects.toThrow(
      "capacity",
    );
    await fs.unlink(file);
    for (
      let i = 0;
      i < Math.floor(MAX_SKILL_PACKAGE_TOTAL_BYTES / MAX_SKILL_PACKAGE_FILE_BYTES) + 1;
      i += 1
    ) {
      await sparseFile(
        path.join(root, `${i}.bin`),
        MAX_SKILL_PACKAGE_FILE_BYTES,
      );
    }
    await expect(validateRepoPackageInventory(root)).rejects.toThrow(
      "capacity",
    );
  });
});
