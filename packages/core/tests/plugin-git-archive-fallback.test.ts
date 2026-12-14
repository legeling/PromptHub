import fs from "node:fs";
import http from "node:http";
import { once } from "node:events";
import os from "node:os";
import path from "node:path";
import { zipSync } from "fflate";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  PluginMarketEntry,
  PluginMarketSource,
} from "@prompthub/shared/types/plugin";
import { closeDatabase } from "@prompthub/db";
import {
  configureRuntimePaths,
  getCacheDir,
  resetRuntimePaths,
} from "../src/runtime-paths";
import { initDatabase } from "../src/database";
import { CorePluginLibraryService } from "../src/plugin-library/service";
import {
  parseGitHubRepositoryRef,
  parseRawManifestRepositoryRef,
  resolveMarketPluginGitTarget,
} from "../src/plugin-library/marketplace";
import {
  CorePluginError,
  getManagedPluginsDir,
} from "../src/plugin-library/shared";
import {
  copyPluginPackageToManagedPath,
  materializeGitPackage,
  materializeGitSourcePackage,
  normalizePluginSourceImportRequest,
  sanitizePluginSourceDiagnostic,
} from "../src/plugin-library/package-materialization";
import {
  MAX_PLUGIN_GIT_ARCHIVE_BYTES,
  MAX_PLUGIN_GIT_ARCHIVE_FILE_BYTES,
  MAX_PLUGIN_GIT_ARCHIVE_FILES,
  MAX_PLUGIN_GIT_ARCHIVE_TOTAL_BYTES,
  extractPluginGitArchiveToRepoDir,
  fetchPublicPluginGitArchive,
  resolvePublicPluginGitArchiveUrl,
} from "../src/plugin-library/git-archive-fallback";
import {
  fetchRemoteBytes,
  resolveRedirectFetchOptions,
} from "../src/skills/remote-fetch";

let root: string;
const servers: http.Server[] = [];

const manifest = JSON.stringify({ name: "review", version: "1.0.0" });
const samplePackageFiles = {
  ".claude-plugin/plugin.json": Buffer.from(manifest),
  "commands/review.md": Buffer.from("Review files"),
  "assets/nested/data.bin": Buffer.from([0, 255, 42, 128]),
  ".templates/prompt.md": Buffer.from("Hidden template"),
};

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "prompthub-plugin-fallback-"));
  configureRuntimePaths({ userDataPath: path.join(root, "profile") });
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  resetRuntimePaths();
  fs.rmSync(root, { recursive: true, force: true });
});

function createEnoentError(): NodeJS.ErrnoException {
  const err = new Error("spawn git ENOENT") as NodeJS.ErrnoException;
  err.code = "ENOENT";
  return err;
}

function buildRepoZip(
  rootFolder: string,
  entries: Record<string, Buffer | Uint8Array>,
): Uint8Array {
  const files: Record<string, Uint8Array> = {};
  for (const [relativePath, content] of Object.entries(entries)) {
    const key = rootFolder ? `${rootFolder}/${relativePath}` : relativePath;
    files[key] = new Uint8Array(content);
  }
  return zipSync(files, { level: 1 });
}

function patchZipEntryUnixMode(
  zipBytes: Uint8Array,
  targetEntryName: string,
  unixMode: number,
): Uint8Array {
  const patched = new Uint8Array(zipBytes);
  const view = new DataView(
    patched.buffer,
    patched.byteOffset,
    patched.byteLength,
  );
  // Locate EOCD
  let eocd = -1;
  for (let pos = patched.length - 22; pos >= 0; pos -= 1) {
    if (view.getUint32(pos, true) === 0x06054b50) {
      eocd = pos;
      break;
    }
  }
  if (eocd < 0) throw new Error("EOCD not found");
  const cdSize = view.getUint32(eocd + 12, true);
  const cdOffset = view.getUint32(eocd + 16, true);
  let offset = cdOffset;
  let found = false;
  while (offset < cdOffset + cdSize) {
    if (view.getUint32(offset, true) !== 0x02014b50) {
      throw new Error("Invalid central directory header");
    }
    const nameLen = view.getUint16(offset + 28, true);
    const extraLen = view.getUint16(offset + 30, true);
    const commentLen = view.getUint16(offset + 32, true);
    const name = Buffer.from(
      patched.subarray(offset + 46, offset + 46 + nameLen),
    ).toString("utf8");
    if (name === targetEntryName) {
      // version made by: Unix (3 << 8) | 30
      view.setUint16(offset + 4, 0x031e, true);
      // external file attributes: POSIX mode in upper 16 bits
      view.setUint32(offset + 38, (unixMode << 16) >>> 0, true);
      found = true;
    }
    offset += 46 + nameLen + extraLen + commentLen;
  }
  if (!found) {
    throw new Error(`Entry ${targetEntryName} not found in central directory`);
  }
  return patched;
}

function makeMarketEntry(
  repository: string,
  packagePath: string,
  options: { branch?: string; revision?: string } = {},
): PluginMarketEntry {
  return {
    id: "fixture:review",
    marketplaceId: "fixture",
    name: "review",
    displayName: "Review",
    trustLevel: "custom",
    source: {
      kind: "market",
      repository,
      packagePath,
      manifestPath:
        packagePath === "."
          ? ".claude-plugin/plugin.json"
          : path.posix.join(packagePath, ".claude-plugin/plugin.json"),
      branch: options.branch,
      revision: options.revision,
    },
  };
}

describe("Plugin Git archive URL resolution & fail-closed boundaries", () => {
  it("resolves GitHub, GitLab (nested group), and generic public HTTPS archive URLs", () => {
    expect(
      resolvePublicPluginGitArchiveUrl(
        "https://github.com/openai/plugins.git",
        "main",
      ),
    ).toBe("https://codeload.github.com/openai/plugins/zip/main");

    const sha = "a".repeat(40);
    expect(
      resolvePublicPluginGitArchiveUrl(
        "https://gitlab.com/org/sub-group/plugins",
        sha,
      ),
    ).toBe(
      `https://gitlab.com/org/sub-group/plugins/-/archive/${sha}/plugins-${sha}.zip`,
    );

    expect(
      resolvePublicPluginGitArchiveUrl("https://codeberg.org/team/plugins.git"),
    ).toBe("https://codeberg.org/team/plugins/archive/HEAD.zip");
  });

  it.each([
    "git@github.com:openai/plugins.git",
    "ssh://git@github.com/openai/plugins.git",
    "http://github.com/openai/plugins",
    "file:///tmp/local-repo",
    "/tmp/local-repo",
    "https://127.0.0.1/org/repo",
    "https://10.0.0.1/org/repo",
    "https://172.16.0.5/org/repo",
    "https://192.168.1.10/org/repo",
    "https://169.254.169.254/latest/meta-data",
    "https://[::1]/org/repo",
    "https://localhost/org/repo",
    "https://metadata.google.internal/org/repo",
    "https://alice:secret@github.com/openai/plugins",
    "https://github.com/openai/plugins?token=secret",
  ])("returns null fail-closed for non-public or unsafe URL: %s", (url) => {
    expect(resolvePublicPluginGitArchiveUrl(url, "main")).toBeNull();
  });
});

describe("Plugin Git fallback end-to-end materialization (offline)", () => {
  it("falls back to GitHub HTTPS ZIP archive on ENOENT for materializeGitPackage and validates manifest", async () => {
    const sha = "0123456789abcdef0123456789abcdef01234567";
    const zipBytes = buildRepoZip(`plugins-${sha}`, {
      "plugins/review/.claude-plugin/plugin.json":
        samplePackageFiles[".claude-plugin/plugin.json"],
      "plugins/review/commands/review.md":
        samplePackageFiles["commands/review.md"],
      "plugins/review/assets/nested/data.bin":
        samplePackageFiles["assets/nested/data.bin"],
      "plugins/review/.templates/prompt.md":
        samplePackageFiles[".templates/prompt.md"],
      "unrelated/giant.txt": Buffer.from("should-be-filtered-out"),
    });
    const fetchArchive = vi.fn(async () => zipBytes);
    const runGitCommand = vi.fn(async () => {
      throw createEnoentError();
    });

    const entry = makeMarketEntry(
      "https://github.com/openai/plugins.git",
      "plugins/review",
      { branch: "main", revision: sha },
    );
    const result = await materializeGitPackage(entry, "fixture-review", {
      fetchArchive,
      runGitCommand,
    });

    expect(fetchArchive).toHaveBeenCalledTimes(1);
    expect(fetchArchive).toHaveBeenCalledWith(
      `https://codeload.github.com/openai/plugins/zip/${sha}`,
    );
    for (const [file, expected] of Object.entries(samplePackageFiles)) {
      expect(fs.readFileSync(path.join(result.localPackagePath, file))).toEqual(
        expected,
      );
    }
    expect(
      fs.existsSync(
        path.join(result.localRepositoryPath, "unrelated/giant.txt"),
      ),
    ).toBe(false);
  });

  it("falls back to GitLab HTTPS ZIP archive on ENOENT for materializeGitSourcePackage with branch and packagePath", async () => {
    const zipBytes = buildRepoZip("plugins-release", {
      "packages/[writer] 中文/.claude-plugin/plugin.json":
        samplePackageFiles[".claude-plugin/plugin.json"],
      "packages/[writer] 中文/commands/review.md":
        samplePackageFiles["commands/review.md"],
      "README.md": Buffer.from("root readme"),
    });
    const fetchArchive = vi.fn(async () => zipBytes);
    const runGitCommand = vi.fn(async () => {
      throw createEnoentError();
    });

    const request = normalizePluginSourceImportRequest({
      url: "https://gitlab.com/team/sub/plugins",
      branch: "release",
      packagePath: "packages/[writer] 中文",
    });
    const materialized = await materializeGitSourcePackage(request, {
      fetchArchive,
      runGitCommand,
    });

    expect(fetchArchive).toHaveBeenCalledWith(
      "https://gitlab.com/team/sub/plugins/-/archive/release/plugins-release.zip",
    );
    expect(
      fs.readFileSync(
        path.join(materialized.sourcePath, "commands/review.md"),
        "utf8",
      ),
    ).toBe("Review files");
    expect(
      fs.existsSync(path.join(materialized.localRepositoryPath, "README.md")),
    ).toBe(false);
  });

  it("cleans partial repoDir from failed git transport before extracting HTTPS archive", async () => {
    const zipBytes = buildRepoZip("plugins-main", {
      ".claude-plugin/plugin.json":
        samplePackageFiles[".claude-plugin/plugin.json"],
      "commands/review.md": samplePackageFiles["commands/review.md"],
    });
    const fetchArchive = vi.fn(async () => zipBytes);
    const runGitCommand = vi.fn(async (args: string[]) => {
      const targetDir = args[args.length - 1];
      if (args[0] === "clone" && targetDir) {
        fs.mkdirSync(path.join(targetDir, ".git"), { recursive: true });
        fs.writeFileSync(path.join(targetDir, "stale-partial.txt"), "partial");
      }
      throw new CorePluginError(
        "GIT_FAILED",
        "Git 命令执行失败 (128): early EOF",
      );
    });

    const request = normalizePluginSourceImportRequest({
      url: "https://github.com/openai/plugins",
      branch: "main",
    });
    const materialized = await materializeGitSourcePackage(request, {
      fetchArchive,
      runGitCommand,
    });

    expect(
      fs.existsSync(
        path.join(materialized.localRepositoryPath, "stale-partial.txt"),
      ),
    ).toBe(false);
    expect(
      fs.readFileSync(
        path.join(materialized.sourcePath, "commands/review.md"),
        "utf8",
      ),
    ).toBe("Review files");
  });

  it.each([
    "git@github.com:openai/plugins.git",
    "ssh://git@example.com/org/plugins.git",
    "http://example.com/org/plugins.git",
    "https://127.0.0.1/org/plugins.git",
    "https://169.254.169.254/org/plugins.git",
    "https://alice:secret@github.com/openai/plugins.git",
  ])(
    "fails closed with GIT_UNAVAILABLE and never calls fetchArchive when git is missing for %s",
    async (url) => {
      const fetchArchive = vi.fn();
      const runGitCommand = vi.fn(async () => {
        throw createEnoentError();
      });

      const request = normalizePluginSourceImportRequest({ url });
      const error = await materializeGitSourcePackage(request, {
        fetchArchive,
        runGitCommand,
      }).catch((reason: unknown) => reason);

      expect(fetchArchive).not.toHaveBeenCalled();
      expect(error).toBeInstanceOf(CorePluginError);
      expect((error as CorePluginError).code).toBe("GIT_UNAVAILABLE");
      expect((error as Error).message).toContain("GIT_EXECUTABLE_UNAVAILABLE");
      expect((error as Error).message).not.toContain("secret");
      expect((error as Error).message).not.toContain("alice");
    },
  );

  it("handles real OS ENOENT when git is absent from PATH and falls back to public HTTPS archive", async () => {
    const emptyBinDir = path.join(root, "empty-path-bin");
    fs.mkdirSync(emptyBinDir, { recursive: true });
    vi.stubEnv("PATH", emptyBinDir);

    const zipBytes = buildRepoZip("plugins-main", {
      ".claude-plugin/plugin.json":
        samplePackageFiles[".claude-plugin/plugin.json"],
    });
    const fetchArchive = vi.fn(async () => zipBytes);

    try {
      const request = normalizePluginSourceImportRequest({
        url: "https://github.com/openai/plugins",
        branch: "main",
      });
      const result = await materializeGitSourcePackage(request, {
        fetchArchive,
      });

      expect(fetchArchive).toHaveBeenCalledWith(
        "https://codeload.github.com/openai/plugins/zip/main",
      );
      expect(
        fs.existsSync(
          path.join(result.sourcePath, ".claude-plugin/plugin.json"),
        ),
      ).toBe(true);

      // Non-public SSH source fails closed with GIT_UNAVAILABLE under real empty PATH
      const sshFetch = vi.fn();
      const sshErr = await materializeGitSourcePackage(
        normalizePluginSourceImportRequest({
          url: "git@github.com:openai/plugins.git",
        }),
        { fetchArchive: sshFetch },
      ).catch((reason: unknown) => reason);
      expect(sshFetch).not.toHaveBeenCalled();
      expect(sshErr).toBeInstanceOf(CorePluginError);
      expect((sshErr as CorePluginError).code).toBe("GIT_UNAVAILABLE");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("cleans temp directories completely and redacts credentials on dual-transport failure", async () => {
    const runGitCommand = vi.fn(async () => {
      throw new CorePluginError(
        "GIT_FAILED",
        "Git 命令执行失败 (128): fatal: https://bob:my-git-pass@github.com/openai/plugins.git?token=topsecret Authorization: Bearer ghp_1234567890abcdef",
      );
    });
    const fetchArchive = vi.fn(async () => {
      throw new Error(
        "HTTP 503 fetching remote content PRIVATE-TOKEN: glpat-abcdef1234567890",
      );
    });

    const request = normalizePluginSourceImportRequest({
      url: "https://github.com/openai/plugins",
    });
    const error = await materializeGitSourcePackage(request, {
      fetchArchive,
      runGitCommand,
    }).catch((reason: unknown) => reason);

    expect(error).toBeInstanceOf(CorePluginError);
    expect((error as CorePluginError).code).toBe("GIT_FAILED");
    const message = (error as Error).message;
    expect(message).toContain("HTTPS archive fallback failed");
    expect(message).toContain("Git transport failed");
    expect(message).not.toContain("my-git-pass");
    expect(message).not.toContain("topsecret");
    expect(message).not.toContain("ghp_1234567890abcdef");
    expect(message).not.toContain("glpat-abcdef1234567890");

    // Verify zero residual staging directories
    const managedDir = getManagedPluginsDir();
    if (fs.existsSync(managedDir)) {
      const leftovers = fs
        .readdirSync(managedDir)
        .filter((name) => name.includes(".tmp-"));
      expect(leftovers).toEqual([]);
    }
  });
});

describe("Plugin Git archive security boundaries (SSRF, redirects, ZIP validation)", () => {
  it("blocks SSRF, HTTP downgrade, private IPs, and redirect abuse without leaking auth headers", async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200);
      res.end("not-allowed");
    });
    servers.push(server);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;

    await expect(
      fetchPublicPluginGitArchive(`http://127.0.0.1:${port}/archive.zip`),
    ).rejects.toMatchObject({ code: "INVALID_SOURCE" });

    await expect(
      fetchPublicPluginGitArchive("https://169.254.169.254/latest/meta-data"),
    ).rejects.toMatchObject({ code: "INVALID_SOURCE" });

    await expect(
      fetchRemoteBytes(`http://127.0.0.1:${port}/archive.zip`, 0, {
        allowPrivateNetwork: false,
        allowInsecurePrivateNetworkHttp: false,
      }),
    ).rejects.toThrow(/internal network addresses/i);

    const fetchBytes = vi.fn(async (_url, _redirects, opts) => {
      expect(opts?.allowPrivateNetwork).toBe(false);
      expect(opts?.allowInsecurePrivateNetworkHttp).toBe(false);
      expect(opts?.githubToken).toBeUndefined();
      expect(opts?.gitlabAuth).toBeUndefined();
      throw new Error("Too many redirects while fetching remote content");
    });
    await expect(
      fetchPublicPluginGitArchive(
        "https://codeload.github.com/openai/plugins/zip/main",
        { fetchBytes },
      ),
    ).rejects.toMatchObject({ code: "INVALID_SOURCE" });

    // Cross-origin redirect strips sensitive headers and private privileges
    const redirectOpts = resolveRedirectFetchOptions(
      new URL("https://codeload.github.com/openai/plugins/zip/main"),
      "https://evil.example.net/payload.zip",
      {
        githubToken: "ghp_secret1234567890",
        gitlabAuth: {
          host: "gitlab.com",
          username: "oauth2",
          token: "glpat-secret1234567890",
          isCustomHost: false,
        },
        allowPrivateNetwork: true,
        allowInsecurePrivateNetworkHttp: true,
      },
    );
    expect(redirectOpts.githubToken).toBeUndefined();
    expect(redirectOpts.gitlabAuth).toBeUndefined();
    expect(redirectOpts.allowPrivateNetwork).toBe(false);
    expect(redirectOpts.allowInsecurePrivateNetworkHttp).toBe(false);
  });

  it("rejects Zip-Slip entries anywhere in the archive", () => {
    const repoDir = path.join(root, "zip-slip-out");
    const cases: Array<Record<string, Uint8Array>> = [
      { "../escape.txt": Buffer.from("pwn") },
      { "repo-main/../../escape.txt": Buffer.from("pwn") },
      { "/etc/passwd": Buffer.from("pwn") },
      { "C:/Windows/escape.txt": Buffer.from("pwn") },
      {
        "repo-main/plugins/ok/plugin.json": Buffer.from(manifest),
        "repo-main/unrelated/../../../escape.txt": Buffer.from("pwn"),
      },
    ];
    for (const entries of cases) {
      const bytes = zipSync(entries, { level: 0 });
      expect(() =>
        extractPluginGitArchiveToRepoDir(bytes, repoDir, {
          packagePath: "plugins/ok",
        }),
      ).toThrowError(CorePluginError);
      try {
        extractPluginGitArchiveToRepoDir(bytes, repoDir, {
          packagePath: "plugins/ok",
        });
      } catch (error) {
        expect((error as CorePluginError).code).toBe("INVALID_PATH");
      }
    }
  });

  it("rejects Unix symlink entries inside extracted package scope", () => {
    const repoDir = path.join(root, "symlink-out");
    const rawZip = buildRepoZip("repo-main", {
      "plugins/review/.claude-plugin/plugin.json": Buffer.from(manifest),
      "plugins/review/evil-link": Buffer.from("/etc/passwd"),
    });
    const symlinkZip = patchZipEntryUnixMode(
      rawZip,
      "repo-main/plugins/review/evil-link",
      0o120777,
    );

    expect(() =>
      extractPluginGitArchiveToRepoDir(symlinkZip, repoDir, {
        packagePath: "plugins/review",
      }),
    ).toThrow(/symbolic link/i);
  });

  it("rejects corrupted ZIPs, multi-root ZIPs, rootless ZIPs, duplicate paths, and oversized archives", async () => {
    const repoDir = path.join(root, "invalid-out");

    // Corrupted / non-ZIP
    expect(() =>
      extractPluginGitArchiveToRepoDir(Buffer.from("not-a-zip"), repoDir),
    ).toThrow(/not a valid ZIP/i);

    // Multi-root ZIP
    const multiRoot = zipSync({
      "repo-a/plugin.json": Buffer.from(manifest),
      "repo-b/plugin.json": Buffer.from(manifest),
    });
    expect(() =>
      extractPluginGitArchiveToRepoDir(multiRoot, repoDir),
    ).toThrow(/one repository root directory/i);

    // Rootless ZIP (bare file at top level)
    const rootless = zipSync({
      "plugin.json": Buffer.from(manifest),
    });
    expect(() =>
      extractPluginGitArchiveToRepoDir(rootless, repoDir),
    ).toThrow(/one repository root directory/i);

    // Case-insensitive duplicate path
    const duplicate = buildRepoZip("repo-main", {
      "Plugin.json": Buffer.from(manifest),
      "plugin.json": Buffer.from(manifest),
    });
    expect(() =>
      extractPluginGitArchiveToRepoDir(duplicate, repoDir),
    ).toThrow(/Duplicate Plugin archive path/i);

    // Oversized compressed archive (> 10 MiB)
    const oversizedCompressed = new Uint8Array(
      MAX_PLUGIN_GIT_ARCHIVE_BYTES + 1,
    );
    await expect(
      materializeGitSourcePackage(
        normalizePluginSourceImportRequest({
          url: "https://github.com/openai/plugins",
        }),
        {
          runGitCommand: async () => {
            throw createEnoentError();
          },
          fetchArchive: async () => oversizedCompressed,
        },
      ),
    ).rejects.toMatchObject({ code: "PACKAGE_TOO_LARGE" });

    // Oversized single file inside ZIP (> 5 MiB uncompressed, highly compressible)
    const hugeFileZip = buildRepoZip("repo-main", {
      "huge.bin": Buffer.alloc(MAX_PLUGIN_GIT_ARCHIVE_FILE_BYTES + 1024, 0x41),
    });
    expect(() =>
      extractPluginGitArchiveToRepoDir(hugeFileZip, repoDir),
    ).toThrow(/exceeds package limit/i);

    // Too many files (> MAX_PLUGIN_GIT_ARCHIVE_FILES)
    const manyEntries: Record<string, Uint8Array> = {};
    for (let i = 0; i <= MAX_PLUGIN_GIT_ARCHIVE_FILES; i += 1) {
      manyEntries[`repo-main/f-${i}.txt`] = Buffer.from("x");
    }
    const manyFilesZip = zipSync(manyEntries, { level: 1 });
    expect(() =>
      extractPluginGitArchiveToRepoDir(manyFilesZip, repoDir),
    ).toThrow(/exceeds package file count/i);

    // Total decompressed size > 25 MiB (each file < 5 MiB) preserves PACKAGE_TOO_LARGE (not INVALID_ARCHIVE)
    const chunkSize = 4 * 1024 * 1024 + 512 * 1024; // 4.5 MiB each (< 5 MiB file limit)
    const totalOverflowEntries: Record<string, Uint8Array> = {};
    let plannedBytes = 0;
    let fileIdx = 0;
    while (plannedBytes <= MAX_PLUGIN_GIT_ARCHIVE_TOTAL_BYTES) {
      const size =
        plannedBytes + chunkSize > MAX_PLUGIN_GIT_ARCHIVE_TOTAL_BYTES
          ? MAX_PLUGIN_GIT_ARCHIVE_TOTAL_BYTES - plannedBytes + 1
          : chunkSize;
      totalOverflowEntries[`repo-main/part-${fileIdx}.bin`] = Buffer.alloc(
        size,
        0x42,
      );
      plannedBytes += size;
      fileIdx += 1;
    }
    const totalOverflowZip = zipSync(totalOverflowEntries, { level: 9 });
    const overflowOutDir = path.join(root, "total-overflow-out");
    let overflowError: unknown;
    try {
      extractPluginGitArchiveToRepoDir(totalOverflowZip, overflowOutDir);
    } catch (error) {
      overflowError = error;
    }
    expect(overflowError).toBeInstanceOf(CorePluginError);
    expect((overflowError as CorePluginError).code).toBe("PACKAGE_TOO_LARGE");
    expect((overflowError as Error).message).toMatch(
      /total extracted size exceeds limit/i,
    );
  });

  it("redacts SSH, HTTP, header, and token secrets in sanitizePluginSourceDiagnostic", () => {
    const raw =
      "ssh://deploy:s3cr3t@git.example.com/r.git https://u:p@host/r?token=tok123 Authorization: Bearer ghp_abc1234567890xyz PRIVATE-TOKEN: glpat-xyz9876543210";
    const sanitized = sanitizePluginSourceDiagnostic(raw);
    expect(sanitized).not.toContain("s3cr3t");
    expect(sanitized).not.toContain("tok123");
    expect(sanitized).not.toContain("ghp_abc1234567890xyz");
    expect(sanitized).not.toContain("glpat-xyz9876543210");
  });
});

describe("End-to-end marketplace preview + archive fallback install consistency (offline, empty PATH)", () => {
  function mockFetchJson(files: Record<string, unknown>) {
    return vi.fn(async (url: string) => ({
      ok: url in files,
      status: url in files ? 200 : 404,
      statusText: url in files ? "OK" : "Not Found",
      text: async () => JSON.stringify(files[url]),
    }));
  }

  function makeZipWithManifest(
    rootDir: string,
    packagePath: string,
    manifestData: Record<string, unknown>,
    commandContent = "Run command",
  ): Uint8Array {
    const prefix = packagePath === "." ? "" : `${packagePath}/`;
    return buildRepoZip(rootDir, {
      [`${prefix}.claude-plugin/plugin.json`]: Buffer.from(
        JSON.stringify(manifestData),
      ),
      [`${prefix}commands/run.md`]: Buffer.from(commandContent),
    });
  }

  async function withEmptyPathAndDb<T>(fn: () => Promise<T>): Promise<T> {
    const emptyBin = path.join(root, "empty-bin-market");
    fs.mkdirSync(emptyBin, { recursive: true });
    vi.stubEnv("PATH", emptyBin);
    initDatabase();
    try {
      return await fn();
    } finally {
      closeDatabase();
      vi.unstubAllEnvs();
    }
  }

  it("does not inherit catalog branch onto external GitHub repo and keeps DB & disk versions aligned", async () => {
    await withEmptyPathAndDb(async () => {
      const catalog: PluginMarketSource = {
        id: "gh-catalog",
        displayName: "GitHub Catalog",
        trustLevel: "custom",
        repository: "https://github.com/org/catalog",
        marketplaceFile: ".claude-plugin/marketplace.json",
        rawJsonUrl:
          "https://raw.githubusercontent.com/org/catalog/catalog-v2/.claude-plugin/marketplace.json",
      };
      const fetchFn = mockFetchJson({
        [catalog.rawJsonUrl]: {
          plugins: [
            {
              name: "ext-review",
              source: {
                source: "github",
                repo: "other/ext-plugin",
                path: "plugins/ext-review",
              },
            },
          ],
        },
        "https://raw.githubusercontent.com/other/ext-plugin/main/plugins/ext-review/.claude-plugin/plugin.json":
          { name: "ext-review", version: "1.0.0", commands: ["./commands/run.md"] },
      });
      const fetchArchiveFn = vi.fn(async (url: string) => {
        if (url === "https://codeload.github.com/other/ext-plugin/zip/main") {
          return makeZipWithManifest("ext-plugin-main", "plugins/ext-review", {
            name: "ext-review",
            version: "1.0.0",
            commands: ["./commands/run.md"],
          });
        }
        return makeZipWithManifest(
          "ext-plugin-catalog-v2",
          "plugins/ext-review",
          {
            name: "ext-review",
            version: "2.0.0",
            commands: ["./commands/run.md"],
          },
        );
      });

      const service = new CorePluginLibraryService({
        marketSources: [catalog],
        materializePackages: true,
        fetchFn,
        fetchArchiveFn,
      });
      await service.installMarketPlugin("gh-catalog:ext-review");
      expect(fetchArchiveFn).toHaveBeenCalledWith(
        "https://codeload.github.com/other/ext-plugin/zip/main",
      );

      closeDatabase();
      initDatabase();
      const installed = service.read().plugins[0];
      expect(installed.version).toBe("1.0.0");
      const diskManifest = JSON.parse(
        fs.readFileSync(
          path.join(installed.localPackagePath!, ".claude-plugin/plugin.json"),
          "utf8",
        ),
      ) as { version: string };
      expect(diskManifest.version).toBe("1.0.0");
    });
  });

  it("supports GitLab same-repo catalog branch and all 5 GitLab external/pinned marketplace entries", async () => {
    const sha = "b".repeat(40);
    await withEmptyPathAndDb(async () => {
      const glCatalog: PluginMarketSource = {
        id: "gl-catalog",
        displayName: "GitLab Catalog",
        trustLevel: "custom",
        repository: "https://gitlab.com/org/catalog",
        marketplaceFile: ".claude-plugin/marketplace.json",
        rawJsonUrl:
          "https://gitlab.com/org/catalog/-/raw/stable/.claude-plugin/marketplace.json",
      };
      const fetchFn = mockFetchJson({
        [glCatalog.rawJsonUrl]: {
          plugins: [
            { name: "same-rel", source: "./plugins/same-rel" },
            {
              name: "same-branch",
              source: {
                source: "local",
                path: "plugins/same-branch",
                ref: "release",
              },
            },
            {
              name: "same-sha",
              source: {
                source: "local",
                path: "plugins/same-sha",
                sha,
              },
            },
            {
              name: "ext-default",
              source: {
                source: "git-subdir",
                url: "https://gitlab.com/ext/group/plugs",
                path: "plugins/ext-default",
              },
            },
            {
              name: "ext-branch",
              source: {
                source: "git-subdir",
                url: "https://gitlab.com/ext/group/plugs",
                path: "plugins/ext-branch",
                ref: "release",
              },
            },
            {
              name: "ext-sha",
              source: {
                source: "git-subdir",
                url: "https://gitlab.com/ext/group/plugs",
                path: "plugins/ext-sha",
                sha,
              },
            },
          ],
        },
        "https://gitlab.com/org/catalog/-/raw/stable/plugins/same-rel/.claude-plugin/plugin.json":
          { name: "same-rel", version: "1.0.0", commands: ["./commands/run.md"] },
        "https://gitlab.com/org/catalog/-/raw/release/plugins/same-branch/.claude-plugin/plugin.json":
          { name: "same-branch", version: "1.1.0", commands: ["./commands/run.md"] },
        [`https://gitlab.com/org/catalog/-/raw/${sha}/plugins/same-sha/.claude-plugin/plugin.json`]:
          { name: "same-sha", version: "1.2.0", commands: ["./commands/run.md"] },
        "https://gitlab.com/ext/group/plugs/-/raw/main/plugins/ext-default/.claude-plugin/plugin.json":
          { name: "ext-default", version: "2.0.0", commands: ["./commands/run.md"] },
        "https://gitlab.com/ext/group/plugs/-/raw/release/plugins/ext-branch/.claude-plugin/plugin.json":
          { name: "ext-branch", version: "2.1.0", commands: ["./commands/run.md"] },
        [`https://gitlab.com/ext/group/plugs/-/raw/${sha}/plugins/ext-sha/.claude-plugin/plugin.json`]:
          { name: "ext-sha", version: "2.2.0", commands: ["./commands/run.md"] },
      });

      const archives: Record<string, Uint8Array> = {
        "https://gitlab.com/org/catalog/-/archive/stable/catalog-stable.zip":
          makeZipWithManifest("catalog-stable", "plugins/same-rel", {
            name: "same-rel",
            version: "1.0.0",
            commands: ["./commands/run.md"],
          }),
        "https://gitlab.com/org/catalog/-/archive/release/catalog-release.zip":
          makeZipWithManifest("catalog-release", "plugins/same-branch", {
            name: "same-branch",
            version: "1.1.0",
            commands: ["./commands/run.md"],
          }),
        [`https://gitlab.com/org/catalog/-/archive/${sha}/catalog-${sha}.zip`]:
          makeZipWithManifest(`catalog-${sha}`, "plugins/same-sha", {
            name: "same-sha",
            version: "1.2.0",
            commands: ["./commands/run.md"],
          }),
        "https://gitlab.com/ext/group/plugs/-/archive/main/plugs-main.zip":
          makeZipWithManifest("plugs-main", "plugins/ext-default", {
            name: "ext-default",
            version: "2.0.0",
            commands: ["./commands/run.md"],
          }),
        "https://gitlab.com/ext/group/plugs/-/archive/release/plugs-release.zip":
          makeZipWithManifest("plugs-release", "plugins/ext-branch", {
            name: "ext-branch",
            version: "2.1.0",
            commands: ["./commands/run.md"],
          }),
        [`https://gitlab.com/ext/group/plugs/-/archive/${sha}/plugs-${sha}.zip`]:
          makeZipWithManifest(`plugs-${sha}`, "plugins/ext-sha", {
            name: "ext-sha",
            version: "2.2.0",
            commands: ["./commands/run.md"],
          }),
      };
      const fetchArchiveFn = vi.fn(async (url: string) => {
        const bytes = archives[url];
        if (!bytes) throw new Error(`Unexpected archive URL: ${url}`);
        return bytes;
      });

      const service = new CorePluginLibraryService({
        marketSources: [glCatalog],
        materializePackages: true,
        fetchFn,
        fetchArchiveFn,
      });

      const cases: Array<[string, string]> = [
        ["gl-catalog:same-rel", "1.0.0"],
        ["gl-catalog:same-branch", "1.1.0"],
        ["gl-catalog:same-sha", "1.2.0"],
        ["gl-catalog:ext-default", "2.0.0"],
        ["gl-catalog:ext-branch", "2.1.0"],
        ["gl-catalog:ext-sha", "2.2.0"],
      ];
      for (const [id, expectedVersion] of cases) {
        await service.installMarketPlugin(id);
      }

      closeDatabase();
      initDatabase();
      const installedById = new Map(
        service.read().plugins.map((item) => [item.id, item]),
      );
      for (const [id, expectedVersion] of cases) {
        const plugin = installedById.get(id);
        expect(plugin?.version).toBe(expectedVersion);
        const disk = JSON.parse(
          fs.readFileSync(
            path.join(plugin!.localPackagePath!, ".claude-plugin/plugin.json"),
            "utf8",
          ),
        ) as { version: string };
        expect(disk.version).toBe(expectedVersion);
      }
    });
  });

  it("aborts and cleans materialized files when downloaded manifest version diverges from preview", async () => {
    await withEmptyPathAndDb(async () => {
      const catalog: PluginMarketSource = {
        id: "drift-market",
        displayName: "Drift Market",
        trustLevel: "custom",
        repository: "https://github.com/org/drift",
        marketplaceFile: ".claude-plugin/marketplace.json",
        rawJsonUrl:
          "https://raw.githubusercontent.com/org/drift/main/.claude-plugin/marketplace.json",
      };
      const fetchFn = mockFetchJson({
        [catalog.rawJsonUrl]: {
          plugins: [{ name: "drifter", source: "./plugins/drifter" }],
        },
        "https://raw.githubusercontent.com/org/drift/main/plugins/drifter/.claude-plugin/plugin.json":
          { name: "drifter", version: "1.0.0", commands: ["./commands/run.md"] },
      });
      const fetchArchiveFn = vi.fn(async () =>
        makeZipWithManifest("drift-main", "plugins/drifter", {
          name: "drifter",
          version: "2.0.0",
          commands: ["./commands/run.md"],
        }),
      );

      const service = new CorePluginLibraryService({
        marketSources: [catalog],
        materializePackages: true,
        fetchFn,
        fetchArchiveFn,
      });

      await expect(
        service.installMarketPlugin("drift-market:drifter"),
      ).rejects.toMatchObject({ code: "MANIFEST_MISMATCH" });

      closeDatabase();
      initDatabase();
      expect(service.read().plugins).toEqual([]);
      const matDir = path.join(getCacheDir(), "plugin-materializations");
      if (fs.existsSync(matDir)) {
        expect(fs.readdirSync(matDir)).toEqual([]);
      }
    });
  });

  it("parses slash-containing branches and refs/heads/ refs using marketplaceFile suffix across GitHub and GitLab", () => {
    expect(
      parseRawManifestRepositoryRef(
        "https://raw.githubusercontent.com/org/catalog/release/next/.claude-plugin/marketplace.json",
        ".claude-plugin/marketplace.json",
      ),
    ).toEqual({
      provider: "github",
      host: "github.com",
      owner: "org",
      repo: "catalog",
      branch: "release/next",
    });
    expect(
      parseRawManifestRepositoryRef(
        "https://gitlab.com/org/sub/catalog/-/raw/release/next/.claude-plugin/marketplace.json",
        ".claude-plugin/marketplace.json",
      ),
    ).toEqual({
      provider: "gitlab",
      host: "gitlab.com",
      owner: "org/sub",
      repo: "catalog",
      branch: "release/next",
    });
    expect(
      parseRawManifestRepositoryRef(
        "https://raw.githubusercontent.com/org/catalog/refs/heads/stable/.claude-plugin/marketplace.json",
        ".claude-plugin/marketplace.json",
      )?.branch,
    ).toBe("stable");
    expect(
      parseRawManifestRepositoryRef(
        "https://raw.githubusercontent.com/org/catalog/refs/heads/release/next/.claude-plugin/marketplace.json",
        ".claude-plugin/marketplace.json",
      )?.branch,
    ).toBe("release/next");
    expect(
      parseRawManifestRepositoryRef(
        "https://gitlab.com/org/catalog/-/raw/refs/tags/v1.0.0/catalog/v2/index.json",
        "catalog/v2/index.json",
      )?.branch,
    ).toBe("v1.0.0");
    expect(
      parseGitHubRepositoryRef(
        "https://github.com/org/catalog",
        "https://raw.githubusercontent.com/org/catalog/refs/heads/release/next/.claude-plugin/marketplace.json",
        ".claude-plugin/marketplace.json",
      ),
    ).toEqual({
      owner: "org",
      repo: "catalog",
      branch: "release/next",
    });
    expect(
      resolveMarketPluginGitTarget({
        ...makeMarketEntry("https://github.com/org/catalog", "plugins/sample", {
          branch: "refs/heads/stable",
        }),
      }).branch,
    ).toBe("stable");
  });

  it.each([
    {
      label: "GitHub same-repo slash branch",
      source: {
        id: "gh-slash",
        displayName: "GitHub Slash",
        trustLevel: "custom" as const,
        repository: "https://github.com/org/catalog",
        marketplaceFile: ".claude-plugin/marketplace.json",
        rawJsonUrl:
          "https://raw.githubusercontent.com/org/catalog/release/next/.claude-plugin/marketplace.json",
      },
      previewManifestUrl:
        "https://raw.githubusercontent.com/org/catalog/release/next/plugins/sample/.claude-plugin/plugin.json",
      expectedArchiveUrl:
        "https://codeload.github.com/org/catalog/zip/release%2Fnext",
      wrongArchiveUrl: "https://codeload.github.com/org/catalog/zip/release",
      expectedCommand: "package-from-release-next",
    },
    {
      label: "GitLab same-repo slash branch",
      source: {
        id: "gl-slash",
        displayName: "GitLab Slash",
        trustLevel: "custom" as const,
        repository: "https://gitlab.com/org/sub/catalog",
        marketplaceFile: ".claude-plugin/marketplace.json",
        rawJsonUrl:
          "https://gitlab.com/org/sub/catalog/-/raw/release/next/.claude-plugin/marketplace.json",
      },
      previewManifestUrl:
        "https://gitlab.com/org/sub/catalog/-/raw/release/next/plugins/sample/.claude-plugin/plugin.json",
      expectedArchiveUrl:
        "https://gitlab.com/org/sub/catalog/-/archive/release%2Fnext/catalog-release%2Fnext.zip",
      wrongArchiveUrl:
        "https://gitlab.com/org/sub/catalog/-/archive/release/catalog-release.zip",
      expectedCommand: "package-from-release-next",
    },
    {
      label: "GitHub same-repo refs/heads/stable",
      source: {
        id: "gh-refs-heads",
        displayName: "GitHub Refs Heads",
        trustLevel: "custom" as const,
        repository: "https://github.com/org/catalog",
        marketplaceFile: ".claude-plugin/marketplace.json",
        rawJsonUrl:
          "https://raw.githubusercontent.com/org/catalog/refs/heads/stable/.claude-plugin/marketplace.json",
      },
      previewManifestUrl:
        "https://raw.githubusercontent.com/org/catalog/refs/heads/stable/plugins/sample/.claude-plugin/plugin.json",
      expectedArchiveUrl: "https://codeload.github.com/org/catalog/zip/stable",
      wrongArchiveUrl: "https://codeload.github.com/org/catalog/zip/refs",
      expectedCommand: "package-from-stable",
    },
  ])(
    "aligns preview, install, and update check for $label with identical version but distinct files",
    async ({
      source,
      previewManifestUrl,
      expectedArchiveUrl,
      wrongArchiveUrl,
      expectedCommand,
    }) => {
      await withEmptyPathAndDb(async () => {
        let remoteCommand = expectedCommand;
        const fetchFn = mockFetchJson({
          [source.rawJsonUrl]: {
            plugins: [{ name: "sample", source: "./plugins/sample" }],
          },
          [previewManifestUrl]: {
            name: "sample",
            version: "1.0.0",
            commands: ["./commands/run.md"],
          },
        });
        const requestedArchiveUrls: string[] = [];
        const fetchArchiveFn = vi.fn(async (url: string) => {
          requestedArchiveUrls.push(url);
          if (url === expectedArchiveUrl) {
            return makeZipWithManifest(
              "catalog-target",
              "plugins/sample",
              {
                name: "sample",
                version: "1.0.0",
                commands: ["./commands/run.md"],
              },
              remoteCommand,
            );
          }
          if (url === wrongArchiveUrl) {
            return makeZipWithManifest(
              "catalog-wrong",
              "plugins/sample",
              {
                name: "sample",
                version: "1.0.0",
                commands: ["./commands/run.md"],
              },
              "package-from-truncated-branch",
            );
          }
          throw new Error(`Unexpected archive URL: ${url}`);
        });

        const service = new CorePluginLibraryService({
          marketSources: [source],
          materializePackages: true,
          fetchFn,
          fetchArchiveFn,
        });
        const entryId = `${source.id}:sample`;
        await service.installMarketPlugin(entryId);

        closeDatabase();
        initDatabase();
        const installed = service.read().plugins.find((p) => p.id === entryId);
        expect(installed?.version).toBe("1.0.0");
        expect(
          fs.readFileSync(
            path.join(installed!.localPackagePath!, "commands/run.md"),
            "utf8",
          ),
        ).toBe(expectedCommand);

        const upToDate = await service.getPluginSourceUpdateStatus(entryId);
        expect(upToDate.status).toBe("up-to-date");
        expect(upToDate.remoteChanged).toBe(false);

        remoteCommand = `${expectedCommand}-updated`;
        const changed = await service.getPluginSourceUpdateStatus(entryId);
        expect(changed.status).toBe("update-available");
        expect(changed.remoteChanged).toBe(true);

        expect(requestedArchiveUrls).not.toContain(wrongArchiveUrl);
        expect(requestedArchiveUrls.every((u) => u === expectedArchiveUrl)).toBe(
          true,
        );
      });
    },
  );

  it.each([
    ["missing-name", "enoent"],
    ["blank-name", "enoent"],
    ["missing-name", "git-exit-128"],
    ["blank-name", "git-exit-128"],
  ] as const)(
    "rejects downloaded manifest with %s via %s path and cleans staging with zero DB persistence",
    async (nameVariant, gitFailureMode) => {
      const binDir = path.join(root, `bin-${nameVariant}-${gitFailureMode}`);
      fs.mkdirSync(binDir, { recursive: true });
      if (gitFailureMode === "git-exit-128") {
        if (process.platform === "win32") {
          fs.writeFileSync(
            path.join(binDir, "git.cmd"),
            "@echo off\r\necho fatal: simulated transport error 1>&2\r\nexit /b 128\r\n",
          );
        } else {
          fs.writeFileSync(
            path.join(binDir, "git"),
            "#!/bin/sh\necho 'fatal: simulated transport error' >&2\nexit 128\n",
            { mode: 0o755 },
          );
        }
      }
      vi.stubEnv("PATH", binDir);
      initDatabase();
      try {
        const catalog: PluginMarketSource = {
          id: "name-check-market",
          displayName: "Name Check Market",
          trustLevel: "custom",
          repository: "https://github.com/org/name-check",
          marketplaceFile: ".claude-plugin/marketplace.json",
          rawJsonUrl:
            "https://raw.githubusercontent.com/org/name-check/main/.claude-plugin/marketplace.json",
        };
        const fetchFn = mockFetchJson({
          [catalog.rawJsonUrl]: {
            plugins: [{ name: "sample", source: "./plugins/sample" }],
          },
          "https://raw.githubusercontent.com/org/name-check/main/plugins/sample/.claude-plugin/plugin.json":
            { name: "sample", version: "1.0.0", commands: ["./commands/run.md"] },
        });
        const badManifest: Record<string, unknown> =
          nameVariant === "missing-name"
            ? { version: "1.0.0", commands: ["./commands/run.md"] }
            : { name: "   ", version: "1.0.0", commands: ["./commands/run.md"] };
        const fetchArchiveFn = vi.fn(async () =>
          makeZipWithManifest("name-check-main", "plugins/sample", badManifest),
        );

        const service = new CorePluginLibraryService({
          marketSources: [catalog],
          materializePackages: true,
          fetchFn,
          fetchArchiveFn,
        });

        await expect(
          service.installMarketPlugin("name-check-market:sample"),
        ).rejects.toMatchObject({ code: "MANIFEST_MISMATCH" });

        closeDatabase();
        initDatabase();
        expect(service.read().plugins).toEqual([]);
        const matDir = path.join(getCacheDir(), "plugin-materializations");
        if (fs.existsSync(matDir)) {
          expect(fs.readdirSync(matDir)).toEqual([]);
        }
      } finally {
        closeDatabase();
        vi.unstubAllEnvs();
      }
    },
  );

  it("rejects missing or blank disk manifest name in service-level guard even with custom materializer", async () => {
    await withEmptyPathAndDb(async () => {
      const catalog: PluginMarketSource = {
        id: "service-guard-market",
        displayName: "Service Guard Market",
        trustLevel: "custom",
        repository: "https://github.com/org/guard",
        marketplaceFile: ".claude-plugin/marketplace.json",
        rawJsonUrl:
          "https://raw.githubusercontent.com/org/guard/main/.claude-plugin/marketplace.json",
      };
      const fetchFn = mockFetchJson({
        [catalog.rawJsonUrl]: {
          plugins: [{ name: "sample", source: "./plugins/sample" }],
        },
        "https://raw.githubusercontent.com/org/guard/main/plugins/sample/.claude-plugin/plugin.json":
          { name: "sample", version: "1.0.0", commands: ["./commands/run.md"] },
      });
      const fakePkgDir = path.join(root, "fake-blank-name-pkg");
      fs.mkdirSync(path.join(fakePkgDir, ".claude-plugin"), {
        recursive: true,
      });
      fs.mkdirSync(path.join(fakePkgDir, "commands"), { recursive: true });
      fs.writeFileSync(
        path.join(fakePkgDir, ".claude-plugin/plugin.json"),
        JSON.stringify({ name: "  ", version: "1.0.0", commands: ["./commands/run.md"] }),
      );
      fs.writeFileSync(
        path.join(fakePkgDir, "commands/run.md"),
        "Run command",
      );

      const service = new CorePluginLibraryService({
        marketSources: [catalog],
        materializePackages: true,
        fetchFn,
        materializePackageFn: async (_entry, id) =>
          copyPluginPackageToManagedPath(fakePkgDir, id),
      });

      await expect(
        service.installMarketPlugin("service-guard-market:sample"),
      ).rejects.toMatchObject({ code: "MANIFEST_MISMATCH" });

      closeDatabase();
      initDatabase();
      expect(service.read().plugins).toEqual([]);
      const matDir = path.join(getCacheDir(), "plugin-materializations");
      if (fs.existsSync(matDir)) {
        expect(fs.readdirSync(matDir)).toEqual([]);
      }
    });
  });
});
