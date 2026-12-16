import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  KNOWN_BINARY_EXTENSIONS,
  MAX_FILE_SIZE_BYTES,
  MAX_PREVIEW_FILE_SIZE_BYTES,
  PREVIEW_MIME_TYPES,
  TEXT_BASENAMES,
  TEXT_EXTENSIONS,
  TEXT_SNIFF_MAX_BYTES,
  decodeUtf8TextBytes,
  readSkillRepoFileContent,
  trimTruncatedUtf8Tail,
} from "../src/skills/repo-file-content";
import {
  readFileContent as cliReadFileContent,
  TEXT_EXTENSIONS as cliTextExtensions,
  PREVIEW_MIME_TYPES as cliPreviewMimeTypes,
} from "../src/cli/skill/paths";

describe("readSkillRepoFileContent (4-layer Skill repo file classifier)", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "prompthub-repo-file-"));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("re-exports unified constants and reader through CLI paths module", () => {
    expect(cliTextExtensions).toBe(TEXT_EXTENSIONS);
    expect(cliPreviewMimeTypes).toBe(PREVIEW_MIME_TYPES);
    expect(TEXT_EXTENSIONS.has(".csv")).toBe(true);
    expect(TEXT_BASENAMES.has("makefile")).toBe(true);
    expect(KNOWN_BINARY_EXTENSIONS.has(".zip")).toBe(true);
  });

  it("Layer 1: keeps preview resource contract for .svg, image, audio, video, and .pdf", async () => {
    const cases = [
      { name: "icon.svg", mimeType: "image/svg+xml", previewKind: "image", body: "<svg/>" },
      { name: "shot.png", mimeType: "image/png", previewKind: "image", body: Buffer.from([1, 2, 3, 4]) },
      { name: "voice.mp3", mimeType: "audio/mpeg", previewKind: "audio", body: Buffer.from([5, 6, 7, 8]) },
      { name: "clip.mp4", mimeType: "video/mp4", previewKind: "video", body: Buffer.from([9, 10, 11]) },
      { name: "doc.pdf", mimeType: "application/pdf", previewKind: "pdf", body: Buffer.from("%PDF-1.7") },
    ] as const;

    for (const item of cases) {
      const fullPath = path.join(tmpDir, item.name);
      await fs.writeFile(fullPath, item.body);

      const single = await readSkillRepoFileContent(fullPath, item.name, {
        includePreviewData: true,
      });
      expect(single.encoding).toBe("data-url");
      expect(single.mimeType).toBe(item.mimeType);
      expect(single.previewKind).toBe(item.previewKind);
      expect(single.content).toMatch(
        new RegExp(`^data:${item.mimeType.replace("+", "\\+")};base64,`),
      );

      // Bulk read (includePreviewData omitted / false) stays binary placeholder
      const bulk = await readSkillRepoFileContent(fullPath, item.name);
      expect(bulk).toEqual({ content: "[binary file]", encoding: "placeholder" });
    }

    const hugePng = path.join(tmpDir, "huge.png");
    await fs.writeFile(hugePng, Buffer.alloc(MAX_PREVIEW_FILE_SIZE_BYTES + 1));
    const hugeRes = await readSkillRepoFileContent(hugePng, "huge.png", {
      includePreviewData: true,
    });
    expect(hugeRes).toEqual({
      content: "[file too large]",
      encoding: "placeholder",
      mimeType: "image/png",
      previewKind: "image",
    });
  });

  it("Layer 2: always classifies known binary extensions as [binary file] even for short ASCII bytes", async () => {
    for (const name of [
      "archive.zip",
      "pixel.bin",
      "module.wasm",
      "store.sqlite",
      "deck.pptx",
      "sheet.xlsx",
      "font.woff2",
      "installer.dmg",
    ]) {
      const fullPath = path.join(tmpDir, name);
      await fs.writeFile(fullPath, "short-ascii-text");
      const result = await readSkillRepoFileContent(fullPath, name, {
        includePreviewData: true,
      });
      expect(result, name).toEqual({
        content: "[binary file]",
        encoding: "placeholder",
      });
    }
  });

  it("Layer 3: reads expanded text extensions and extensionless/dotfile basenames as UTF-8 text", async () => {
    const samples: Array<[string, string]> = [
      ["records.csv", "id,name,score\n1,Alice,98\n2,中文,100\n"],
      ["DATA.CSV", "col_a,col_b\nx,y\n"],
      ["metrics.tsv", "key\tval\nlatency\t42\n"],
      ["Widget.tsx", "export const Widget = () => <div>Hi</div>;\n"],
      ["helper.jsx", "export const Helper = () => <span />;\n"],
      ["loader.mjs", "export const ok = true;\n"],
      ["config.cjs", "module.exports = { ok: true };\n"],
      ["guide.mdx", "# Guide\n\n<Callout />\n"],
      ["App.vue", "<template><div/></template>\n"],
      ["Card.svelte", "<script>let x = 1;</script>\n"],
      ["theme.scss", "$accent: #38bdf8;\n"],
      ["deploy.ps1", "Write-Host 'ready'\n"],
      ["build.bat", "@echo off\r\necho ready\r\n"],
      [".env", "API_BASE=https://example.test\n"],
      [".env.example", "API_BASE=\n"],
      [".gitignore", "node_modules/\n"],
      [".prompthubignore", "tmp/\n"],
      ["Makefile", "all:\n\techo build\n"],
      ["Dockerfile", "FROM node:24-alpine\n"],
      ["LICENSE", "MIT License\n"],
      ["README", "Plain README\n"],
      ["CHANGELOG", "## 0.7.1\n"],
    ];

    for (const [name, body] of samples) {
      const fullPath = path.join(tmpDir, name);
      await fs.writeFile(fullPath, body, "utf-8");
      const result = await cliReadFileContent(fullPath, name, {
        includePreviewData: true,
      });
      expect(result, name).toEqual({ content: body, encoding: "text" });
    }
  });

  it("Layer 3: accepts UTF-8 BOM CSV, rejects NUL/invalid UTF-8 safely, and marks >1 MiB as [file too large]", async () => {
    const bomCsv = path.join(tmpDir, "bom.csv");
    await fs.writeFile(
      bomCsv,
      Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("a,b\n1,中文\n")]),
    );
    expect(await readSkillRepoFileContent(bomCsv, "bom.csv")).toEqual({
      content: "a,b\n1,中文\n",
      encoding: "text",
    });

    const nulCsv = path.join(tmpDir, "nul.csv");
    await fs.writeFile(nulCsv, Buffer.from([0x61, 0x2c, 0x00, 0x62]));
    expect(await readSkillRepoFileContent(nulCsv, "nul.csv")).toEqual({
      content: "[binary file]",
      encoding: "placeholder",
    });

    const badUtf8Txt = path.join(tmpDir, "bad.txt");
    await fs.writeFile(badUtf8Txt, Buffer.from([0x68, 0x69, 0xff, 0xfe]));
    const badRes = await readSkillRepoFileContent(badUtf8Txt, "bad.txt");
    expect(badRes).toEqual({
      content: "[binary file]",
      encoding: "placeholder",
    });
    expect(badRes.content).not.toContain("\uFFFD");

    const hugeCsv = path.join(tmpDir, "huge.csv");
    await fs.writeFile(hugeCsv, "a,b\n".repeat(Math.ceil((MAX_FILE_SIZE_BYTES + 10) / 4)));
    expect(await readSkillRepoFileContent(hugeCsv, "huge.csv")).toEqual({
      content: "[file too large]",
      encoding: "placeholder",
    });
  });

  it("Layer 4: sniffs unknown extensions (<=1 MiB) for valid UTF-8 vs NUL/control/invalid bytes", async () => {
    const validCustom = path.join(tmpDir, "rules.customfmt");
    const validText = "header\tvalue\r\n中文内容\f\v🚀\n";
    await fs.writeFile(
      validCustom,
      Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(validText, "utf-8")]),
    );
    expect(await readSkillRepoFileContent(validCustom, "rules.customfmt")).toEqual({
      content: validText,
      encoding: "text",
    });

    // Empty unknown-extension file is valid UTF-8 text
    const emptyCustom = path.join(tmpDir, "empty.unknown");
    await fs.writeFile(emptyCustom, "");
    expect(await readSkillRepoFileContent(emptyCustom, "empty.unknown")).toEqual({
      content: "",
      encoding: "text",
    });

    // NUL byte -> binary
    const nulUnknown = path.join(tmpDir, "nul.unknown");
    await fs.writeFile(nulUnknown, Buffer.from([0x61, 0x00, 0x62]));
    expect(await readSkillRepoFileContent(nulUnknown, "nul.unknown")).toEqual({
      content: "[binary file]",
      encoding: "placeholder",
    });

    // Unprintable control byte (0x07 BEL, 0x1b ESC, 0x7f DEL) -> binary
    for (const badByte of [0x01, 0x07, 0x1b, 0x7f]) {
      const ctrlPath = path.join(tmpDir, `ctrl-${badByte}.unknown`);
      await fs.writeFile(ctrlPath, Buffer.from([0x61, 0x62, badByte, 0x63]));
      expect(
        await readSkillRepoFileContent(ctrlPath, `ctrl-${badByte}.unknown`),
        `byte 0x${badByte.toString(16)}`,
      ).toEqual({
        content: "[binary file]",
        encoding: "placeholder",
      });
    }

    // Invalid UTF-8 byte sequence -> binary
    const badUtf8Unknown = path.join(tmpDir, "invalid.unknown");
    await fs.writeFile(badUtf8Unknown, Buffer.from([0xc3, 0x28, 0x61]));
    expect(
      await readSkillRepoFileContent(badUtf8Unknown, "invalid.unknown"),
    ).toEqual({
      content: "[binary file]",
      encoding: "placeholder",
    });
  });

  it("Layer 4 (>1 MiB): sniffs bounded 8 KiB prefix and handles split multi-byte UTF-8 Chinese/emoji tails", async () => {
    // Construct >1 MiB Chinese text whose 8 KiB (8192) boundary splits a 3-byte char:
    // Case A: 8192 = 2730 * 3 + 2 (2 of 3 bytes before cut)
    const cjkTwoByteSplit = path.join(tmpDir, "cjk-split-2.unknown");
    const cjkRepeat = Math.ceil((MAX_FILE_SIZE_BYTES + 1024) / 3);
    await fs.writeFile(cjkTwoByteSplit, "汉".repeat(cjkRepeat), "utf-8");

    // Case B: 1 ASCII byte + "汉" repeated -> 8192 = 1 + 2730 * 3 + 1 (1 of 3 bytes before cut)
    const cjkOneByteSplit = path.join(tmpDir, "cjk-split-1.unknown");
    await fs.writeFile(cjkOneByteSplit, "a" + "汉".repeat(cjkRepeat), "utf-8");

    // Case C: 1 ASCII byte + 4-byte emoji repeated -> 8192 = 1 + 2047 * 4 + 3 (3 of 4 bytes before cut)
    const emojiSplit = path.join(tmpDir, "emoji-split-3.unknown");
    const emojiRepeat = Math.ceil((MAX_FILE_SIZE_BYTES + 1024) / 4);
    await fs.writeFile(emojiSplit, "a" + "🚀".repeat(emojiRepeat), "utf-8");

    // Case D: valid UTF-8 Chinese prefix (8 KiB) followed by NUL bytes past 8 KiB
    // proves the reader strictly sniffs only the bounded 8 KiB prefix without loading the whole file.
    const boundedPrefixOnly = path.join(tmpDir, "bounded-prefix.unknown");
    const validPrefixBuf = Buffer.from("汉".repeat(3000), "utf-8"); // 9000 bytes > 8192
    const tailWithNul = Buffer.alloc(MAX_FILE_SIZE_BYTES + 1024 - validPrefixBuf.length, 0x00);
    await fs.writeFile(boundedPrefixOnly, Buffer.concat([validPrefixBuf, tailWithNul]));

    for (const [filePath, name] of [
      [cjkTwoByteSplit, "cjk-split-2.unknown"],
      [cjkOneByteSplit, "cjk-split-1.unknown"],
      [emojiSplit, "emoji-split-3.unknown"],
      [boundedPrefixOnly, "bounded-prefix.unknown"],
    ]) {
      const res = await readSkillRepoFileContent(filePath, name);
      expect(res, name).toEqual({
        content: "[file too large]",
        encoding: "placeholder",
      });
    }

    // Oversized binary unknown-extension file (NUL in first 8 KiB) -> [binary file]
    const hugeBin = path.join(tmpDir, "huge-bin.unknown");
    const binBuf = Buffer.alloc(MAX_FILE_SIZE_BYTES + 1024, 0x61);
    binBuf[100] = 0x00;
    await fs.writeFile(hugeBin, binBuf);
    expect(await readSkillRepoFileContent(hugeBin, "huge-bin.unknown")).toEqual({
      content: "[binary file]",
      encoding: "placeholder",
    });

    // Oversized unknown file with invalid 0xFF at end of 8 KiB prefix -> [binary file]
    const hugeInvalidTail = path.join(tmpDir, "huge-bad-tail.unknown");
    const badTailBuf = Buffer.alloc(MAX_FILE_SIZE_BYTES + 1024, 0x61);
    badTailBuf[TEXT_SNIFF_MAX_BYTES - 1] = 0xff;
    await fs.writeFile(hugeInvalidTail, badTailBuf);
    expect(
      await readSkillRepoFileContent(hugeInvalidTail, "huge-bad-tail.unknown"),
    ).toEqual({
      content: "[binary file]",
      encoding: "placeholder",
    });
  });

  it("trimTruncatedUtf8Tail preserves complete chars and rejects genuinely invalid tails", () => {
    const cjk = Buffer.from("汉", "utf-8"); // E6 B1 89
    expect(Buffer.from(trimTruncatedUtf8Tail(cjk)).equals(cjk)).toBe(true);
    expect(trimTruncatedUtf8Tail(cjk.subarray(0, 1)).length).toBe(0);
    expect(trimTruncatedUtf8Tail(cjk.subarray(0, 2)).length).toBe(0);

    // Invalid overlong lead 0xE0 0x80 must NOT be trimmed away
    const overlong = Uint8Array.from([0x61, 0xe0, 0x80]);
    expect(decodeUtf8TextBytes(trimTruncatedUtf8Tail(overlong), { rejectControlBytes: true })).toBeNull();

    // Invalid surrogate lead 0xED 0xA0 must NOT be trimmed away
    const surrogate = Uint8Array.from([0x61, 0xed, 0xa0]);
    expect(decodeUtf8TextBytes(trimTruncatedUtf8Tail(surrogate), { rejectControlBytes: true })).toBeNull();

    // Lone continuation byte must NOT be trimmed away
    const loneCont = Uint8Array.from([0x61, 0x80]);
    expect(decodeUtf8TextBytes(trimTruncatedUtf8Tail(loneCont), { rejectControlBytes: true })).toBeNull();
  });
});
