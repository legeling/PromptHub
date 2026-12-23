import { execFileSync } from "child_process";
import fs from "fs";
import path from "path";
import { PassThrough } from "stream";

import { afterEach, beforeAll, describe, expect, it } from "vitest";

import { closeDatabase, resetRuntimePaths } from "@prompthub/core";

import { execCli, makeTempRoot, withDataDir } from "./helpers/cli-harness";

const REPO_ROOT = path.resolve(__dirname, "../../..");
const BUILT_CLI_ENTRY = path.resolve(__dirname, "../out/prompthub.cjs");

function ensureBuiltCli(): void {
  if (fs.existsSync(BUILT_CLI_ENTRY)) {
    return;
  }
  const pnpmBin = process.platform === "win32" ? "pnpm.cmd" : "pnpm";
  execFileSync(pnpmBin, ["--filter", "prompthub-cli", "build"], {
    cwd: REPO_ROOT,
    stdio: "pipe",
    timeout: 60_000,
  });
}

describe("CLI prompt copy unified variable engine, --raw, --clipboard, and stdin pipe (VAR-ENGINE-072)", () => {
  const tempDirs: string[] = [];

  beforeAll(() => {
    ensureBuiltCli();
  }, 60_000);

  afterEach(() => {
    closeDatabase();
    resetRuntimePaths();
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("renders defaults, inline options, system variables, and --clipboard consistently in JSON and --raw modes", async () => {
    const root = makeTempRoot(tempDirs);
    const baseArgs = [...withDataDir(root), "prompt"];

    const createRes = await execCli([
      ...baseArgs,
      "create",
      "--title",
      "Release Reviewer",
      "--user-prompt",
      "Year={{CURRENT_YEAR}} Tone={{tone|正式|轻松|技术}} Topic={{topic:发布说明}} Clip={{CLIPBOARD}}",
    ]);
    expect(createRes.exitCode).toBe(0);
    const promptId = createRes.json.id as string;
    const expectedYear = String(new Date().getFullYear());

    // 未传 --var 与 --clipboard 时：默认值、首选项、系统日期生效，CLIPBOARD 安全回退为空串
    const defaultCopyRes = await execCli([...baseArgs, "copy", promptId]);
    expect(defaultCopyRes.exitCode).toBe(0);
    expect(defaultCopyRes.json.promptId).toBe(promptId);
    expect(defaultCopyRes.json.usageCount).toBe(1);
    expect(defaultCopyRes.json.content).toBe(
      `Year=${expectedYear} Tone=正式 Topic=发布说明 Clip=`,
    );

    // 传入 --clipboard 与 --var 覆写选项及默认值，并支持 --raw 纯文本直出 stdout
    const rawCopyRes = await execCli([
      ...baseArgs,
      "copy",
      "Release Reviewer",
      "--var",
      "tone=技术",
      "--var",
      "topic=架构评审",
      "--clipboard",
      "剪贴板片段",
      "--raw",
    ]);
    expect(rawCopyRes.exitCode).toBe(0);
    expect(rawCopyRes.json).toBeUndefined();
    expect(rawCopyRes.joinedStdout).toBe(
      `Year=${expectedYear} Tone=技术 Topic=架构评审 Clip=剪贴板片段`,
    );

    // --raw 模式下仍正确累加使用次数
    const getRes = await execCli([...baseArgs, "get", promptId]);
    expect(getRes.exitCode).toBe(0);
    expect(getRes.json.usageCount).toBe(2);

    // --raw 在 --quiet 模式下保持静默
    const quietRawRes = await execCli([
      ...withDataDir(root),
      "--quiet",
      "prompt",
      "copy",
      promptId,
      "--raw",
    ]);
    expect(quietRawRes.exitCode).toBe(0);
    expect(quietRawRes.joinedStdout).toBe("");
  });

  it("reads multiline UTF-8 stdin via --var key=- with --raw and rejects multiple variables bound to -", async () => {
    const root = makeTempRoot(tempDirs);
    const baseArgs = [...withDataDir(root), "prompt"];

    const createRes = await execCli([
      ...baseArgs,
      "create",
      "--title",
      "Code Review",
      "--user-prompt",
      "Tone: {{tone|严格|温和}}\nDiff:\n{{diff}}",
    ]);
    expect(createRes.exitCode).toBe(0);

    const diffPayload = "diff --git a/a.ts b/a.ts\n+const ok = true;\n";
    const stdin = new PassThrough();
    stdin.end(diffPayload);

    const pipeRes = await execCli(
      [...baseArgs, "copy", "Code Review", "--var", "diff=-", "--raw"],
      undefined,
      { stdin, isInteractive: false },
    );
    expect(pipeRes.exitCode).toBe(0);
    expect(pipeRes.joinedStdout).toBe(`Tone: 严格\nDiff:\n${diffPayload}`);

    // 支持任意顺序传入 --raw 与标识符
    const secondStdin = new PassThrough();
    secondStdin.end("patch-v2");
    const reorderedRes = await execCli(
      [
        ...baseArgs,
        "copy",
        "--raw",
        "--var",
        "tone=温和",
        "--var",
        "diff=-",
        "Code Review",
      ],
      undefined,
      { stdin: secondStdin, isInteractive: false },
    );
    expect(reorderedRes.exitCode).toBe(0);
    expect(reorderedRes.joinedStdout).toBe("Tone: 温和\nDiff:\npatch-v2");

    // 多个变量同时指向 - 必须返回明确错误
    const conflictRes = await execCli([
      ...baseArgs,
      "copy",
      "Code Review",
      "--var",
      "diff=-",
      "--var",
      "tone=-",
      "--raw",
    ]);
    expect(conflictRes.exitCode).toBe(2);
    expect(conflictRes.errorJson.error.code).toBe("USAGE_ERROR");
    expect(conflictRes.errorJson.error.message).toContain("diff");
    expect(conflictRes.errorJson.error.message).toContain("tone");
  });

  it("enforces required Variable definitions when no default or --var is provided", async () => {
    const root = makeTempRoot(tempDirs);
    const baseArgs = [...withDataDir(root), "prompt"];

    const createRes = await execCli([
      ...baseArgs,
      "create",
      "--title",
      "Required Check",
      "--user-prompt",
      "Target={{target}} Mode={{mode}}",
      "--variables",
      JSON.stringify([
        {
          name: "target",
          type: "text",
          required: true,
        },
        {
          name: "mode",
          type: "select",
          options: ["fast", "deep"],
          defaultValue: "fast",
          required: true,
        },
      ]),
    ]);
    expect(createRes.exitCode).toBe(0);
    const promptId = createRes.json.id as string;

    const missingRes = await execCli([...baseArgs, "copy", promptId]);
    expect(missingRes.exitCode).toBe(2);
    expect(missingRes.errorJson.error.code).toBe("USAGE_ERROR");
    expect(missingRes.errorJson.error.message).toContain("target");

    const okRes = await execCli([
      ...baseArgs,
      "copy",
      promptId,
      "--var",
      "target=API",
      "--raw",
    ]);
    expect(okRes.exitCode).toBe(0);
    expect(okRes.joinedStdout).toBe("Target=API Mode=fast");
  });

  it("matches desktop merged-variable defaults across select-only, duplicate placeholders, and structured default override", async () => {
    const root = makeTempRoot(tempDirs);
    const baseArgs = [...withDataDir(root), "prompt"];

    const selectOnly = await execCli([
      ...baseArgs,
      "create",
      "--title",
      "SelectOnly",
      "--user-prompt",
      "{{tone}}",
      "--variables",
      JSON.stringify([
        {
          name: "tone",
          type: "select",
          options: ["fast", "deep"],
          required: true,
        },
      ]),
    ]);
    expect(selectOnly.exitCode).toBe(0);
    const selectOnlyCopy = await execCli([
      ...baseArgs,
      "copy",
      selectOnly.json.id as string,
      "--raw",
    ]);
    expect(selectOnlyCopy.exitCode).toBe(0);
    expect(selectOnlyCopy.joinedStdout).toBe("fast");

    const repeatPrompt = await execCli([
      ...baseArgs,
      "create",
      "--title",
      "Repeat",
      "--user-prompt",
      "{{tone:fast}} + {{tone}}",
      "--variables",
      JSON.stringify([
        {
          name: "tone",
          type: "select",
          options: ["fast", "deep"],
          required: true,
        },
      ]),
    ]);
    expect(repeatPrompt.exitCode).toBe(0);
    const repeatCopy = await execCli([
      ...baseArgs,
      "copy",
      repeatPrompt.json.id as string,
      "--raw",
    ]);
    expect(repeatCopy.exitCode).toBe(0);
    expect(repeatCopy.joinedStdout).toBe("fast + fast");

    const dualPrompt = await execCli([
      ...baseArgs,
      "create",
      "--title",
      "Dual",
      "--user-prompt",
      "{{tone:fast}} + {{tone:deep}}",
      "--variables",
      JSON.stringify([
        {
          name: "tone",
          type: "select",
          options: ["fast", "deep"],
          required: true,
        },
      ]),
    ]);
    expect(dualPrompt.exitCode).toBe(0);
    const dualCopy = await execCli([
      ...baseArgs,
      "copy",
      dualPrompt.json.id as string,
      "--raw",
    ]);
    expect(dualCopy.exitCode).toBe(0);
    expect(dualCopy.joinedStdout).toBe("fast + fast");

    const mixPrompt = await execCli([
      ...baseArgs,
      "create",
      "--title",
      "Mix",
      "--user-prompt",
      "{{tone|fast|deep}}",
      "--variables",
      JSON.stringify([
        {
          name: "tone",
          type: "select",
          options: ["fast", "deep"],
          defaultValue: "deep",
          required: true,
        },
      ]),
    ]);
    expect(mixPrompt.exitCode).toBe(0);
    const mixCopy = await execCli([
      ...baseArgs,
      "copy",
      mixPrompt.json.id as string,
      "--raw",
    ]);
    expect(mixCopy.exitCode).toBe(0);
    expect(mixCopy.joinedStdout).toBe("deep");

    // 必填无默认值时拒绝执行且不得增加使用次数
    const missingRequired = await execCli([
      ...baseArgs,
      "create",
      "--title",
      "RequiredNoDefault",
      "--user-prompt",
      "Review {{module}}",
      "--variables",
      JSON.stringify([
        {
          name: "module",
          type: "text",
          required: true,
        },
      ]),
    ]);
    expect(missingRequired.exitCode).toBe(0);
    const blockedCopy = await execCli([
      ...baseArgs,
      "copy",
      missingRequired.json.id as string,
      "--raw",
    ]);
    expect(blockedCopy.exitCode).toBe(2);
    const afterBlocked = await execCli([
      ...baseArgs,
      "get",
      missingRequired.json.id as string,
    ]);
    expect(afterBlocked.json.usageCount).toBe(0);
  });

  it("writes byte-exact stdout with no extra trailing newline in built CLI --raw mode", async () => {
    const root = makeTempRoot(tempDirs);
    const dataDir = path.join(root, "user-data");
    const created = await execCli([
      ...withDataDir(root),
      "prompt",
      "create",
      "--title",
      "RawByteExact",
      "--user-prompt",
      "{{diff}}",
    ]);
    expect(created.exitCode).toBe(0);
    const promptId = created.json.id as string;

    const runBuiltRaw = (stdinText: string): Buffer => {
      return execFileSync(
        process.execPath,
        [
          BUILT_CLI_ENTRY,
          "--data-dir",
          dataDir,
          "prompt",
          "copy",
          promptId,
          "--var",
          "diff=-",
          "--raw",
        ],
        {
          input: stdinText,
          stdio: ["pipe", "pipe", "pipe"],
        },
      );
    };

    const threeBytes = runBuiltRaw("abc");
    expect(threeBytes.equals(Buffer.from("abc", "utf8"))).toBe(true);
    expect(threeBytes.length).toBe(3);

    const fourBytes = runBuiltRaw("abc\n");
    expect(fourBytes.equals(Buffer.from("abc\n", "utf8"))).toBe(true);
    expect(fourBytes.length).toBe(4);

    const zeroBytes = runBuiltRaw("");
    expect(zeroBytes.length).toBe(0);
  });
});
