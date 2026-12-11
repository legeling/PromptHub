import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { createCliSkillService, EXIT_CODES } from "@prompthub/core";
import { execCli, makeTempRoot, withDataDir } from "./helpers/cli-harness";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      fs.rmSync(dir, {
        recursive: true,
        force: true,
      });
    }
  }
});

async function seedLocalSkillDir(
  skillDir: string,
  name: string,
  description: string,
  extraBody = "Body",
): Promise<void> {
  await fsp.mkdir(skillDir, { recursive: true });
  await fsp.writeFile(
    path.join(skillDir, "SKILL.md"),
    [
      "---",
      `name: ${name}`,
      `description: ${description}`,
      "version: 1.0.0",
      "---",
      "",
      extraBody,
    ].join("\n"),
    "utf8",
  );
}

describe("CLI skill import-npx and export-npx commands", () => {
  it("supports --dry-run, managed import with strategies, --skills filtering, and reverse --out export roundtrip", async () => {
    const rootDir = makeTempRoot(tempDirs);
    const projectDir = path.join(rootDir, "project");
    await seedLocalSkillDir(
      path.join(projectDir, ".agents", "skills", "alpha-skill"),
      "alpha-skill",
      "Alpha v1",
    );
    await seedLocalSkillDir(
      path.join(projectDir, ".agents", "skills", "beta-skill"),
      "beta-skill",
      "Beta v1",
    );

    const lockPath = path.join(projectDir, "skills-lock.json");
    await fsp.writeFile(
      lockPath,
      JSON.stringify({
        version: 1,
        skills: {
          "alpha-skill": {
            source: "acme/alpha-repo",
            sourceType: "github",
          },
          "beta-skill": {
            source: "beta-skill",
            sourceType: "local",
          },
        },
      }),
      "utf8",
    );

    const skillService = createCliSkillService({
      npxEnv: {
        homeDir: path.join(rootDir, "isolated-home"),
        xdgStateHome: path.join(rootDir, "isolated-xdg"),
      },
    });

    // 1) dry-run 演练：不写库
    const dryRun = await execCli(
      [
        ...withDataDir(rootDir),
        "skill",
        "import-npx",
        "--lock",
        lockPath,
        "--dry-run",
        "--json",
      ],
      skillService,
    );
    expect(dryRun.exitCode).toBe(EXIT_CODES.OK);
    expect(dryRun.json?.dryRun).toBe(true);
    expect(dryRun.json?.summary?.imported).toBe(2);

    const listAfterDryRun = await execCli(
      [...withDataDir(rootDir), "skill", "list"],
      skillService,
    );
    expect(listAfterDryRun.exitCode).toBe(EXIT_CODES.OK);
    expect(listAfterDryRun.json).toEqual([]);

    // 2) 仅导入 --skills alpha-skill
    const partialImport = await execCli(
      [
        ...withDataDir(rootDir),
        "skill",
        "import-npx",
        "--lock",
        lockPath,
        "--skills",
        "alpha-skill",
        "--strategy",
        "skip",
        "--json",
      ],
      skillService,
    );
    expect(partialImport.exitCode).toBe(EXIT_CODES.OK);
    expect(partialImport.json?.summary?.imported).toBe(1);
    expect(partialImport.json?.items?.[0]?.name).toBe("alpha-skill");

    // 3) 导入全部（alpha-skill 走 rename，beta-skill 走 imported）
    const renameImport = await execCli(
      [
        ...withDataDir(rootDir),
        "skill",
        "import-npx",
        "--lock",
        lockPath,
        "--strategy",
        "rename",
        "--json",
      ],
      skillService,
    );
    expect(renameImport.exitCode).toBe(EXIT_CODES.OK);
    expect(renameImport.json?.summary?.renamed).toBe(1);
    expect(renameImport.json?.summary?.imported).toBe(1);

    // 4) 反向导出指定 Skill 为 skills-lock.json
    const exportedPath = path.join(rootDir, "exported-skills-lock.json");
    const exportResult = await execCli(
      [
        ...withDataDir(rootDir),
        "skill",
        "export-npx",
        "--skill",
        "alpha-skill,beta-skill",
        "--out",
        exportedPath,
        "--json",
      ],
      skillService,
    );
    expect(exportResult.exitCode).toBe(EXIT_CODES.OK);
    expect(exportResult.json?.exportedCount).toBe(2);
    expect(exportResult.json?.outputPath).toBe(exportedPath);
    expect(fs.existsSync(exportedPath)).toBe(true);

    // 未传 --overwrite 时重复写同一路径返回冲突退出码
    const conflictExport = await execCli(
      [
        ...withDataDir(rootDir),
        "skill",
        "export-npx",
        "--out",
        exportedPath,
        "--json",
      ],
      skillService,
    );
    expect(conflictExport.exitCode).toBe(EXIT_CODES.CONFLICT);
  });

  it("supports --include-remote with injected gitCloneImpl and rejects invalid CLI flags cleanly", async () => {
    const rootDir = makeTempRoot(tempDirs);
    const lockPath = path.join(rootDir, "remote-only-lock.json");
    await fsp.writeFile(
      lockPath,
      JSON.stringify({
        version: 2,
        skills: {
          "cloud-skill": {
            source: "acme/cloud-skills",
            sourceType: "github",
            sourceUrl: "https://github.com/acme/cloud-skills.git",
            skillPath: "skills/cloud-skill/SKILL.md",
          },
        },
      }),
      "utf8",
    );

    const skillService = createCliSkillService({
      npxEnv: {
        homeDir: path.join(rootDir, "isolated-home"),
        xdgStateHome: path.join(rootDir, "isolated-xdg"),
      },
      gitCloneImpl: async (_url, destination) => {
        await seedLocalSkillDir(
          path.join(destination, "skills", "cloud-skill"),
          "cloud-skill",
          "Remote cloud skill",
        );
      },
    });

    const invalidStrategy = await execCli(
      [
        ...withDataDir(rootDir),
        "skill",
        "import-npx",
        "--lock",
        lockPath,
        "--strategy",
        "invalid-mode",
      ],
      skillService,
    );
    expect(invalidStrategy.exitCode).toBe(EXIT_CODES.USAGE);

    const remoteImport = await execCli(
      [
        ...withDataDir(rootDir),
        "skill",
        "import-npx",
        "--lock",
        lockPath,
        "--include-remote",
        "--json",
      ],
      skillService,
    );
    expect(remoteImport.exitCode).toBe(EXIT_CODES.OK);
    expect(remoteImport.json?.summary?.imported).toBe(1);
    expect(remoteImport.json?.items?.[0]?.sourceUrl).toBe(
      "https://github.com/acme/cloud-skills.git",
    );

    const missingSkillExport = await execCli(
      [
        ...withDataDir(rootDir),
        "skill",
        "export-npx",
        "--skill",
        "non-existent-skill",
        "--json",
      ],
      skillService,
    );
    expect(missingSkillExport.exitCode).toBe(EXIT_CODES.NOT_FOUND);
  });
});
