import fs from "node:fs";
import fsPromises from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DatabaseAdapter, SCHEMA } from "@prompthub/db";
import { computeSkillPackageFingerprintV1Sync } from "@prompthub/shared/utils/skill-source-update";
import {
  configureRuntimePaths,
  resetRuntimePaths,
} from "../src/runtime-paths";
import { SkillStorageDB } from "../src/skill-storage";
import {
  exportAgentAssetDirectorySnapshot,
  restoreAgentAssetDirectorySnapshot,
} from "../src/agent-asset-file-snapshot";
import { collectPluginPackageFiles } from "../src/canonical-plugin-library";
import { computePluginPackageFingerprint } from "../src/plugin-library/package-materialization";
import { validateRepoPackageInventory } from "../src/cli/skill/paths";
import { collectSkillPackageFiles } from "../src/skill-storage-files";
import {
  computeSkillDirectoryFingerprintStreaming,
  readSkillTextEntriesForSafetyScan,
} from "../src/skills/file-snapshot";
import { mutateSkillPackage } from "../src/skills/package-mutation";

const LARGE_SKILL_ASSET_COUNT = 2_505;
const LARGE_SKILL_BINARY_BYTES = 24 * 1024 * 1024;
const LARGE_PLUGIN_ASSET_COUNT = 2_505;
const LARGE_PLUGIN_BINARY_BYTES = 7 * 1024 * 1024;
const LARGE_ASSET_SNAPSHOT_BYTES = 6 * 1024 * 1024;
const WRITE_BATCH_SIZE = 250;

/**
 * 批量写入大量轻量素材文件，模拟包含数千图标与模板的真实本地 Skill/Plugin 目录。
 *
 * @param targetDir - 目标子目录绝对路径
 * @param count - 文件数量
 * @param prefix - 文件名前缀
 * @returns 无返回值
 * @throws {Error} 底层文件系统写入失败时抛出异常
 */
async function populateManyFiles(
  targetDir: string,
  count: number,
  prefix: string,
): Promise<void> {
  await fsPromises.mkdir(targetDir, { recursive: true });
  for (let start = 0; start < count; start += WRITE_BATCH_SIZE) {
    const end = Math.min(start + WRITE_BATCH_SIZE, count);
    await Promise.all(
      Array.from({ length: end - start }, (_, offset) => {
        const index = start + offset;
        return fsPromises.writeFile(
          path.join(
            targetDir,
            `${prefix}-${index.toString().padStart(4, "0")}.svg`,
          ),
          `<svg data-id="${index}"/>`,
          "utf8",
        );
      }),
    );
  }
}

/**
 * 写入指定字节数的二进制素材文件（前部带非文本头字节，其余以零字节填充），用于测试大素材流式处理。
 *
 * @param filePath - 目标文件绝对路径
 * @param sizeBytes - 目标文件字节数
 * @returns 无返回值
 * @throws {Error} 底层文件系统写入失败时抛出异常
 */
async function writeBinaryAsset(
  filePath: string,
  sizeBytes: number,
): Promise<void> {
  await fsPromises.mkdir(path.dirname(filePath), { recursive: true });
  const handle = await fsPromises.open(filePath, "w");
  try {
    await handle.write(Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x01]));
    await handle.truncate(sizeBytes);
  } finally {
    await handle.close();
  }
}

describe("large local Skill and Plugin packages without artificial low caps", () => {
  let rootDir: string;

  beforeEach(async () => {
    rootDir = await fsPromises.mkdtemp(
      path.join(os.tmpdir(), "prompthub-large-local-assets-"),
    );
    configureRuntimePaths({
      userDataPath: path.join(rootDir, "user-data"),
    });
  });

  afterEach(async () => {
    resetRuntimePaths();
    await fsPromises.rm(rootDir, { recursive: true, force: true });
  });

  it(
    "imports, stores, fingerprints, scans, and edits a ppt-master style Skill (2,500+ files, >20 MiB asset)",
    async () => {
      const sourceDir = path.join(rootDir, "source-ppt-master");
      await fsPromises.mkdir(sourceDir, { recursive: true });
      await fsPromises.writeFile(
        path.join(sourceDir, "SKILL.md"),
        "---\nname: ppt-master\ndescription: Large slide deck kit\n---\n# PPT Master v1\n",
        "utf8",
      );
      await populateManyFiles(
        path.join(sourceDir, "assets", "icons"),
        LARGE_SKILL_ASSET_COUNT,
        "icon",
      );
      await writeBinaryAsset(
        path.join(sourceDir, "assets", "deck-template.pptx"),
        LARGE_SKILL_BINARY_BYTES,
      );

      const expectedFileCount = LARGE_SKILL_ASSET_COUNT + 2;

      await expect(
        validateRepoPackageInventory(sourceDir),
      ).resolves.toBeUndefined();

      const collected = collectSkillPackageFiles(sourceDir);
      expect(collected).toHaveLength(expectedFileCount);

      // 流式目录指纹可稳定计算，且静态安全预检跳过超大二进制素材不阻断导入。
      const beforeFingerprint =
        await computeSkillDirectoryFingerprintStreaming(sourceDir);
      expect(beforeFingerprint).toMatch(/^[a-f0-9]{64}$/u);

      const scanEntries = await readSkillTextEntriesForSafetyScan(sourceDir);
      expect(scanEntries).toHaveLength(expectedFileCount);
      const skillEntry = scanEntries.find((entry) => entry.path === "SKILL.md");
      expect(skillEntry?.content).toContain("# PPT Master v1");
      const binaryEntry = scanEntries.find(
        (entry) => entry.path === "assets/deck-template.pptx",
      );
      expect(binaryEntry?.content).toBe("[binary file]");

      // 通过 SkillStorageDB 完整托管发布（内部走 skillPackageEntry 流式复制落盘），并在大包上编辑 SKILL.md。
      const dataDir = path.join(rootDir, "user-data", "data");
      await fsPromises.mkdir(dataDir, { recursive: true });
      const database = new DatabaseAdapter(path.join(dataDir, "prompthub.db"));
      database.exec(SCHEMA);
      const db = new SkillStorageDB(database);
      try {
        const created = db.create({
          name: "ppt-master",
          description: "Large slide deck kit",
          protocol_type: "skill",
          is_favorite: false,
          content: "# PPT Master v1\n",
          instructions: "# PPT Master v1\n",
          local_repo_path: sourceDir,
          directory_fingerprint: beforeFingerprint,
        });

        expect(created.local_repo_path).toBeDefined();
        expect(collectSkillPackageFiles(created.local_repo_path!)).toHaveLength(
          expectedFileCount,
        );
        expect(
          fs.statSync(
            path.join(created.local_repo_path!, "assets", "deck-template.pptx"),
          ).size,
        ).toBe(LARGE_SKILL_BINARY_BYTES);

        const mutated = await mutateSkillPackage(db, created.id, {
          kind: "write",
          relativePath: "SKILL.md",
          content:
            "---\nname: ppt-master\ndescription: Large slide deck kit\n---\n# PPT Master v2\n",
        });
        expect(mutated).toBe(true);

        const updated = db.getById(created.id);
        expect(updated?.content).toContain("# PPT Master v2");
        expect(updated?.directory_fingerprint).not.toBe(beforeFingerprint);
        expect(
          fs.statSync(
            path.join(updated!.local_repo_path!, "assets", "deck-template.pptx"),
          ).size,
        ).toBe(LARGE_SKILL_BINARY_BYTES);
      } finally {
        database.close();
      }
    },
    60_000,
  );

  it("matches computeSkillPackageFingerprintV1Sync byte-for-byte with streaming fingerprint", async () => {
    const sampleDir = path.join(rootDir, "fingerprint-parity");
    await fsPromises.mkdir(path.join(sampleDir, "nested"), { recursive: true });
    const skillBytes = Buffer.from("# Parity\n", "utf8");
    const binBytes = Buffer.from([0x00, 0xff, 0x10, 0x20, 0x7f]);
    await fsPromises.writeFile(path.join(sampleDir, "SKILL.md"), skillBytes);
    await fsPromises.writeFile(
      path.join(sampleDir, "nested", "data.bin"),
      binBytes,
    );

    const streaming = await computeSkillDirectoryFingerprintStreaming(sampleDir);
    const inMemory = computeSkillPackageFingerprintV1Sync([
      {
        path: "SKILL.md",
        data: skillBytes,
      },
      {
        path: "nested/data.bin",
        data: binBytes,
      },
    ]).fingerprint;

    expect(streaming).toBe(inMemory);
  });

  it("keeps symlink and traversal security gates active for Skill packages", async () => {
    const unsafeDir = path.join(rootDir, "unsafe-skill");
    const outsideFile = path.join(rootDir, "outside-secret.txt");
    await fsPromises.mkdir(unsafeDir, { recursive: true });
    await fsPromises.writeFile(path.join(unsafeDir, "SKILL.md"), "# Unsafe\n");
    await fsPromises.writeFile(outsideFile, "secret\n");
    await fsPromises.symlink(outsideFile, path.join(unsafeDir, "escape.txt"));

    expect(() => collectSkillPackageFiles(unsafeDir)).toThrow(/symbolic link/);
    await expect(readSkillTextEntriesForSafetyScan(unsafeDir)).rejects.toThrow(
      /symbolic link/,
    );
  });

  it("collects, fingerprints, and snapshots large local Plugins (>5 MiB file, 2,500+ files) while rejecting symlinks", async () => {
    const pluginDir = path.join(rootDir, "large-plugin");
    await fsPromises.mkdir(path.join(pluginDir, ".claude-plugin"), {
      recursive: true,
    });
    await fsPromises.writeFile(
      path.join(pluginDir, ".claude-plugin", "plugin.json"),
      JSON.stringify({ name: "large-local-plugin", version: "1.0.0" }),
      "utf8",
    );
    await populateManyFiles(
      path.join(pluginDir, "assets", "templates"),
      LARGE_PLUGIN_ASSET_COUNT,
      "tpl",
    );
    await writeBinaryAsset(
      path.join(pluginDir, "assets", "font-pack.ttf"),
      LARGE_PLUGIN_BINARY_BYTES,
    );

    const collectedPluginFiles = collectPluginPackageFiles(pluginDir);
    expect(collectedPluginFiles).toHaveLength(LARGE_PLUGIN_ASSET_COUNT + 2);

    const pluginFingerprint = computePluginPackageFingerprint(pluginDir);
    expect(pluginFingerprint).toMatch(/^[a-f0-9]{64}$/u);

    // 验证 Agent 资产目录快照支持 >5 MiB 单文件无损导出与恢复。
    const assetDir = path.join(rootDir, "agent-assets");
    await writeBinaryAsset(
      path.join(assetDir, "themes", "bundle.bin"),
      LARGE_ASSET_SNAPSHOT_BYTES,
    );
    const exported = exportAgentAssetDirectorySnapshot(assetDir);
    expect(exported).toHaveLength(1);
    expect(exported[0]?.size).toBe(LARGE_ASSET_SNAPSHOT_BYTES);

    const restoredDir = path.join(rootDir, "agent-assets-restored");
    restoreAgentAssetDirectorySnapshot(restoredDir, exported);
    expect(
      fs.statSync(path.join(restoredDir, "themes", "bundle.bin")).size,
    ).toBe(LARGE_ASSET_SNAPSHOT_BYTES);

    // 确认 Plugin 软链安全拦截底线未被削弱。
    const outsidePath = path.join(rootDir, "plugin-outside.txt");
    await fsPromises.writeFile(outsidePath, "outside\n");
    await fsPromises.symlink(outsidePath, path.join(pluginDir, "escape.link"));
    expect(() => collectPluginPackageFiles(pluginDir)).toThrow(/symbolic link/);
  });
});
