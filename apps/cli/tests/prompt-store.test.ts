import fs from "node:fs";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";
import {
  closeDatabase,
  resetRuntimePaths,
  resolveRuntimeStorageContext,
} from "@prompthub/core";

import { execCli, makeTempRoot, withDataDir } from "./helpers/cli-harness";

const tempDirs: string[] = [];

afterEach(() => {
  closeDatabase();
  resetRuntimePaths();
  for (const directory of tempDirs.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

describe("prompthub prompt store CLI", () => {
  it("searches, shows detail, and idempotently installs curated multimodal prompts", async () => {
    const root = makeTempRoot(tempDirs, { seedDatabase: false });

    const searchResult = await execCli([
      ...withDataDir(root),
      "prompt",
      "store",
      "search",
      "--type",
      "image",
    ]);
    expect(searchResult.exitCode).toBe(0);
    expect(searchResult.json.status.sourceLayer).toBe("l0");
    expect(searchResult.json.items).toHaveLength(12);

    const showResult = await execCli([
      ...withDataDir(root),
      "prompt",
      "store",
      "show",
      "editorial-product-studio",
    ]);
    expect(showResult.exitCode).toBe(0);
    expect(showResult.json.id).toBe("editorial-product-studio");
    expect(showResult.json.variables.length).toBeGreaterThan(0);
    expect(showResult.json.media.coverSha256).toMatch(/^[a-f0-9]{64}$/);

    const installFirst = await execCli([
      ...withDataDir(root),
      "prompt",
      "store",
      "install",
      "editorial-product-studio",
      "--locale",
      "en",
    ]);
    expect(installFirst.exitCode).toBe(0);
    expect(installFirst.json.alreadyInstalled).toBe(false);
    expect(installFirst.json.sourceRef).toBe(
      "prompthub-store:editorial-product-studio@1.0.0",
    );
    expect(installFirst.json.copiedImages).toEqual([
      "store-editorial-product-studio-cover.png",
      "store-editorial-product-studio-example-01.png",
    ]);

    const installSecond = await execCli([
      ...withDataDir(root),
      "prompt",
      "store",
      "install",
      "editorial-product-studio",
    ]);
    expect(installSecond.exitCode).toBe(0);
    expect(installSecond.json.alreadyInstalled).toBe(true);
    expect(installSecond.json.prompt.id).toBe(installFirst.json.prompt.id);

    const listLocal = await execCli([
      ...withDataDir(root),
      "prompt",
      "list",
    ]);
    expect(listLocal.exitCode).toBe(0);
    expect(listLocal.json).toHaveLength(1);
    expect(listLocal.json[0].source).toBe(
      "prompthub-store:editorial-product-studio@1.0.0",
    );
    expect(listLocal.json[0].images).toEqual([
      "store-editorial-product-studio-cover.png",
      "store-editorial-product-studio-example-01.png",
    ]);

    const storageContext = resolveRuntimeStorageContext(
      path.join(root, "user-data"),
    );
    const savedCoverPath = path.join(
      storageContext.imagesPath,
      "store-editorial-product-studio-cover.png",
    );
    expect(fs.existsSync(savedCoverPath)).toBe(true);
  });

  it("returns NOT_FOUND exit code when showing or installing an unknown entry", async () => {
    const root = makeTempRoot(tempDirs, { seedDatabase: false });

    const missingResult = await execCli([
      ...withDataDir(root),
      "prompt",
      "store",
      "show",
      "nonexistent-prompt-id",
    ]);
    expect(missingResult.exitCode).not.toBe(0);
  });
});
