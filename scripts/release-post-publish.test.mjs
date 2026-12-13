import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  dispatchWebsiteRebuild,
  evaluatePublishedRelease,
  normalizeLocalTarballArg,
  parseStableReleaseTag,
  preparePostReleaseDistribution,
  publishVerifiedCliTarball,
  queryNpmPackageVersionStatus,
  verifyCliTarballManifest,
} from "./release-post-publish.mjs";

const TEMP_DIR_PREFIX = "prompthub-post-publish-test-";
const TEST_REGISTRY_URL = "https://registry.npmjs.org";

/**
 * 在临时目录下构造一个合法或定制的 CLI tarball 文件，用于离线验证解包与 npm dry-run。
 *
 * @param {string} rootDir 临时测试根目录
 * @param {string} filename 输出 `.tgz` 文件名
 * @param {Record<string, unknown>} manifest 写入 `package/package.json` 的内容
 * @returns {string} 生成的 `.tgz` 绝对路径
 * @throws {Error} 当打包命令失败时抛出异常
 */
function createSyntheticTarball(rootDir, filename, manifest) {
  const stageDir = path.join(rootDir, `stage-${filename}`);
  const packageDir = path.join(stageDir, "package");
  fs.mkdirSync(path.join(packageDir, "bin"), { recursive: true });
  fs.mkdirSync(path.join(packageDir, "out"), { recursive: true });
  fs.writeFileSync(
    path.join(packageDir, "package.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
    "utf8",
  );
  fs.writeFileSync(
    path.join(packageDir, "bin", "prompthub.cjs"),
    "#!/usr/bin/env node\nconsole.log('ok');\n",
    "utf8",
  );
  fs.writeFileSync(
    path.join(packageDir, "out", "prompthub.cjs"),
    "module.exports = {};\n",
    "utf8",
  );

  const outputPath = path.join(rootDir, filename);
  execFileSync("tar", ["-czf", outputPath, "-C", stageDir, "package"]);
  return outputPath;
}

test("accepts only plain stable semver tags and rejects prereleases and arbitrary tags", () => {
  assert.deepEqual(parseStableReleaseTag("v0.7.0"), {
    tag: "v0.7.0",
    version: "0.7.0",
  });
  assert.equal(parseStableReleaseTag("v0.7.0-beta.1"), null);
  assert.equal(parseStableReleaseTag("v0.7.0-alpha.1"), null);
  assert.equal(parseStableReleaseTag("v0.7.0-rc.1"), null);
  assert.equal(parseStableReleaseTag("vtest"), null);
  assert.equal(parseStableReleaseTag("0.7.0"), null);
  assert.equal(parseStableReleaseTag(""), null);
});

test("normalizes relative tarball paths with ./ prefix so npm never treats them as git repos", () => {
  assert.equal(
    normalizeLocalTarballArg("release_assets/prompthub-cli-0.6.9.tgz"),
    "./release_assets/prompthub-cli-0.6.9.tgz",
  );
  assert.equal(
    normalizeLocalTarballArg("./release_assets/prompthub-cli-0.6.9.tgz"),
    "./release_assets/prompthub-cli-0.6.9.tgz",
  );
  assert.equal(
    normalizeLocalTarballArg("../release_assets/prompthub-cli-0.6.9.tgz"),
    "../release_assets/prompthub-cli-0.6.9.tgz",
  );
  assert.equal(
    normalizeLocalTarballArg("/tmp/prompthub-cli-0.6.9.tgz"),
    "/tmp/prompthub-cli-0.6.9.tgz",
  );
});

test("evaluates draft, prerelease, mismatched tag, missing asset, and eligible published releases", () => {
  assert.equal(
    evaluatePublishedRelease("v0.7.0", {
      tagName: "v0.7.0",
      isDraft: true,
      isPrerelease: false,
      assets: [{ name: "prompthub-cli-0.7.0.tgz" }],
    }).eligible,
    false,
  );

  assert.equal(
    evaluatePublishedRelease("v0.7.0", {
      tagName: "v0.7.0",
      isDraft: false,
      isPrerelease: true,
      assets: [{ name: "prompthub-cli-0.7.0.tgz" }],
    }).eligible,
    false,
  );

  assert.throws(() => {
    evaluatePublishedRelease("v0.7.0", {
      tagName: "v0.6.9",
      isDraft: false,
      isPrerelease: false,
      assets: [{ name: "prompthub-cli-0.7.0.tgz" }],
    });
  }, /tagName mismatch/);

  assert.throws(() => {
    evaluatePublishedRelease("v0.7.0", {
      tagName: "v0.7.0",
      isDraft: false,
      isPrerelease: false,
      assets: [{ name: "prompthub-cli-0.6.9.tgz" }],
    });
  }, /missing required CLI asset prompthub-cli-0\.7\.0\.tgz/);

  assert.deepEqual(
    evaluatePublishedRelease("v0.7.0", {
      tagName: "v0.7.0",
      isDraft: false,
      isPrerelease: false,
      assets: [{ name: "prompthub-cli-0.7.0.tgz" }],
    }),
    {
      eligible: true,
      skipReason: "",
      tag: "v0.7.0",
      version: "0.7.0",
      cliAssetName: "prompthub-cli-0.7.0.tgz",
    },
  );
});

test("prepare rejects mismatched tarball version inside a published release and writes exact ./ path when valid", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), TEMP_DIR_PREFIX));
  try {
    const mismatchAssetsDir = path.join(root, "mismatch-assets");
    const mismatchOutputFile = path.join(root, "mismatch-output.txt");
    const wrongTarball = createSyntheticTarball(
      root,
      "wrong-version-0.7.0.tgz",
      {
        name: "prompthub-cli",
        version: "0.6.9",
        publishConfig: { access: "public" },
        bin: { prompthub: "bin/prompthub.cjs" },
      },
    );

    assert.throws(() => {
      preparePostReleaseDistribution({
        tag: "v0.7.0",
        assetsDir: mismatchAssetsDir,
        githubOutput: mismatchOutputFile,
        runCommand: (_command, args) => {
          if (args[1] === "view") {
            return {
              status: 0,
              stdout: JSON.stringify({
                tagName: "v0.7.0",
                isDraft: false,
                isPrerelease: false,
                assets: [{ name: "prompthub-cli-0.7.0.tgz" }],
              }),
              stderr: "",
            };
          }
          fs.copyFileSync(
            wrongTarball,
            path.join(mismatchAssetsDir, "prompthub-cli-0.7.0.tgz"),
          );
          return { status: 0, stdout: "", stderr: "" };
        },
      });
    }, /CLI tarball version mismatch: expected 0\.7\.0, got 0\.6\.9/);

    const validTarball = createSyntheticTarball(
      root,
      "valid-0.7.0.tgz",
      {
        name: "prompthub-cli",
        version: "0.7.0",
        publishConfig: { access: "public" },
        bin: { prompthub: "bin/prompthub.cjs" },
      },
    );
    const validAssetsDir = path.join(root, "valid-assets");
    const validOutputFile = path.join(root, "valid-output.txt");
    const prepared = preparePostReleaseDistribution({
      tag: "v0.7.0",
      assetsDir: validAssetsDir,
      githubOutput: validOutputFile,
      runCommand: (_command, args) => {
        if (args[1] === "view") {
          return {
            status: 0,
            stdout: JSON.stringify({
              tagName: "v0.7.0",
              isDraft: false,
              isPrerelease: false,
              assets: [{ name: "prompthub-cli-0.7.0.tgz" }],
            }),
            stderr: "",
          };
        }
        fs.copyFileSync(
          validTarball,
          path.join(validAssetsDir, "prompthub-cli-0.7.0.tgz"),
        );
        return { status: 0, stdout: "", stderr: "" };
      },
    });

    assert.equal(prepared.eligible, true);
    assert.equal(prepared.tag, "v0.7.0");
    assert.equal(prepared.version, "0.7.0");
    assert.ok(fs.existsSync(prepared.cliTarball));
    const outputText = fs.readFileSync(validOutputFile, "utf8");
    assert.match(outputText, /^eligible=true$/m);
    assert.match(outputText, /^tag=v0\.7\.0$/m);
    assert.match(outputText, /^version=0\.7\.0$/m);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("queryNpmPackageVersionStatus distinguishes exists, E404 not_found, and transient registry failures including E503 mentioning 404", () => {
  assert.equal(
    queryNpmPackageVersionStatus("prompthub-cli", "0.7.0", {
      runCommand: () => ({ status: 0, stdout: '"0.7.0"\n', stderr: "" }),
    }),
    "exists",
  );

  assert.equal(
    queryNpmPackageVersionStatus("prompthub-cli", "0.7.0", {
      runCommand: () => ({
        status: 1,
        stdout: '{"error":{"code":"E404","summary":"Not Found"}}',
        stderr: "npm error code E404",
      }),
    }),
    "not_found",
  );

  assert.equal(
    queryNpmPackageVersionStatus("prompthub-cli", "0.7.0", {
      runCommand: () => ({
        status: 1,
        stdout: "",
        stderr: "npm error code E404\nnpm error 404 Not Found",
      }),
    }),
    "not_found",
  );

  assert.throws(() => {
    queryNpmPackageVersionStatus("prompthub-cli", "0.7.0", {
      runCommand: () => ({
        status: 1,
        stdout: JSON.stringify({
          error: {
            code: "E503",
            summary: "Upstream returned 404 Not Found",
            detail: "Upstream E404 while gateway was unavailable",
          },
        }),
        stderr: "npm error code E503\nnpm error 503 Upstream returned 404 Not Found",
      }),
    });
  }, /npm registry check failed.*E503/);

  assert.throws(() => {
    queryNpmPackageVersionStatus("prompthub-cli", "0.7.0", {
      runCommand: () => ({
        status: 1,
        stdout: "",
        stderr: "npm error code E503\nnpm error Upstream returned E404",
      }),
    });
  }, /npm registry check failed.*E503/);

  assert.throws(() => {
    queryNpmPackageVersionStatus("prompthub-cli", "0.7.0", {
      runCommand: () => ({
        status: 1,
        stdout: "",
        stderr: "npm error code E503\nnpm error code E404",
      }),
    });
  }, /npm registry check failed.*E503/);

  assert.throws(() => {
    queryNpmPackageVersionStatus("prompthub-cli", "0.7.0", {
      runCommand: () => ({
        status: 1,
        stdout: "",
        stderr: "npm error code ETIMEDOUT\nrequest to registry failed",
      }),
    });
  }, /npm registry check failed.*ETIMEDOUT/);

  assert.throws(() => {
    queryNpmPackageVersionStatus("prompthub-cli", "0.7.0", {
      runCommand: () => ({
        status: 1,
        stdout: "",
        stderr: "npm error code E503\nService Unavailable",
      }),
    });
  }, /npm registry check failed.*E503/);
});

test("publishVerifiedCliTarball runs real npm dry-run on relative ./release_assets path and skips already-published versions", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), TEMP_DIR_PREFIX));
  const previousCwd = process.cwd();
  try {
    const assetsDir = path.join(root, "release_assets");
    fs.mkdirSync(assetsDir, { recursive: true });
    createSyntheticTarball(assetsDir, "prompthub-cli-0.6.9.tgz", {
      name: "prompthub-cli",
      version: "0.6.9",
      license: "AGPL-3.0",
      publishConfig: { access: "public" },
      bin: { prompthub: "bin/prompthub.cjs" },
    });

    process.chdir(root);
    const relativeWorkflowPath = "./release_assets/prompthub-cli-0.6.9.tgz";
    verifyCliTarballManifest(relativeWorkflowPath, "0.6.9");

    // 真实调用宿主机 npm CLI 执行离线 --dry-run，验证相对路径 ./release_assets/... 不会被当成 Git 仓库。
    const isolatedNpmrc = path.join(root, ".npmrc");
    fs.writeFileSync(
      isolatedNpmrc,
      [
        "registry=http://127.0.0.1:1/",
        "//127.0.0.1:1/:_authToken=synthetic-token-placeholder",
        "fetch-retries=0",
        "update-notifier=false",
      ].join("\n") + "\n",
      "utf8",
    );
    const dryRunStdout = execFileSync(
      "npm",
      [
        "publish",
        relativeWorkflowPath,
        "--dry-run",
        "--access",
        "public",
        "--offline",
      ],
      {
        cwd: root,
        env: {
          ...process.env,
          NPM_CONFIG_USERCONFIG: isolatedNpmrc,
        },
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    assert.match(dryRunStdout, /\+ prompthub-cli@0\.6\.9/);

    // 已存在同版本时幂等跳过且绝不触发 npm publish。
    const invokedCommands = [];
    const skipped = publishVerifiedCliTarball({
      version: "0.6.9",
      tarballPath: "release_assets/prompthub-cli-0.6.9.tgz",
      registryUrl: TEST_REGISTRY_URL,
      env: { ...process.env, NODE_AUTH_TOKEN: "synthetic-token-placeholder" },
      runCommand: (command, args) => {
        invokedCommands.push([command, ...args]);
        return { status: 0, stdout: '"0.6.9"\n', stderr: "" };
      },
    });
    assert.equal(skipped.published, false);
    assert.equal(skipped.skippedAlreadyPublished, true);
    assert.equal(skipped.tarballArg, "./release_assets/prompthub-cli-0.6.9.tgz");
    assert.equal(invokedCommands.length, 1);

    // 未发布（E404）时使用规范化的 ./ 路径执行 --provenance --access public。
    const publishCalls = [];
    const published = publishVerifiedCliTarball({
      version: "0.6.9",
      tarballPath: "release_assets/prompthub-cli-0.6.9.tgz",
      registryUrl: TEST_REGISTRY_URL,
      env: { ...process.env, NODE_AUTH_TOKEN: "synthetic-token-placeholder" },
      runCommand: (command, args) => {
        publishCalls.push([command, ...args]);
        if (args[0] === "view") {
          return {
            status: 1,
            stdout: "",
            stderr: "npm error code E404",
          };
        }
        return { status: 0, stdout: "+ prompthub-cli@0.6.9\n", stderr: "" };
      },
    });
    assert.equal(published.published, true);
    assert.deepEqual(publishCalls[1], [
      "npm",
      "publish",
      "./release_assets/prompthub-cli-0.6.9.tgz",
      "--provenance",
      "--access",
      "public",
    ]);
  } finally {
    process.chdir(previousCwd);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("dispatchWebsiteRebuild enforces strict tag/version match and HTTP 204", async () => {
  const requests = [];
  const okResult = await dispatchWebsiteRebuild({
    repo: "example/site-repo",
    tag: "v0.7.0",
    version: "0.7.0",
    token: "synthetic-dispatch-token",
    fetchImpl: async (url, init) => {
      requests.push({ url, init });
      return new Response(null, { status: 204 });
    },
  });

  assert.equal(okResult.status, 204);
  assert.equal(requests.length, 1);
  assert.equal(
    requests[0].url,
    "https://api.github.com/repos/example/site-repo/dispatches",
  );
  assert.deepEqual(JSON.parse(requests[0].init.body), {
    event_type: "prompthub-release-published",
    client_payload: {
      tag: "v0.7.0",
      version: "0.7.0",
    },
  });

  await assert.rejects(async () => {
    await dispatchWebsiteRebuild({
      repo: "example/site-repo",
      tag: "v0.7.0",
      version: "0.6.9",
      token: "synthetic-dispatch-token",
      fetchImpl: async () => new Response(null, { status: 204 }),
    });
  }, /tag\/version mismatch/);

  await assert.rejects(async () => {
    await dispatchWebsiteRebuild({
      repo: "example/site-repo",
      tag: "v0.7.0-rc.1",
      version: "0.7.0-rc.1",
      token: "synthetic-dispatch-token",
      fetchImpl: async () => new Response(null, { status: 204 }),
    });
  }, /non-stable tag/);

  await assert.rejects(async () => {
    await dispatchWebsiteRebuild({
      repo: "example/site-repo",
      tag: "v0.7.0",
      version: "0.7.0",
      token: "synthetic-dispatch-token",
      fetchImpl: async () => new Response("Unauthorized", { status: 401 }),
    });
  }, /HTTP 401/);
});
