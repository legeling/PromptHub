import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { unzipSync, zipSync } from "fflate";
import { afterEach, describe, expect, it } from "vitest";

import {
  ZIP32_MAX_UINT32_BIGINT,
  ZIP_COMPRESSION_DEFLATE,
  ZIP_COMPRESSION_STORE,
} from "../src/zip64-constants";
import {
  extractZip64Archive,
  extractZip64Sync,
  listZip64Entries,
} from "../src/zip64-reader";
import { Zip64FileWriter } from "../src/zip64-writer";

const DEFAULT_TEST_LIMITS = {
  maxEntries: 1000,
  maxBytes: 10 * 1024 * 1024 * 1024,
  maxFileBytes: 5 * 1024 * 1024 * 1024,
  maxDepth: 16,
};

const SPARSE_OFFSET_OVER_4GIB = 0x100001000n;
const LARGE_ENTRY_UNCOMPRESSED_BYTES = 4n * 1024n * 1024n * 1024n + 1024n * 1024n;
const LARGE_ENTRY_CHUNK_BYTES = 4 * 1024 * 1024;
const PYTHON_VERIFY_TIMEOUT_MS = 15_000;

/**
 * 检测当前测试环境是否可用 python3，用于第三方标准库 zipfile 互操作验证。
 *
 * @returns python3 是否可执行
 * @throws {Error} 本函数不主动抛出异常
 */
function hasPython3(): boolean {
  try {
    execFileSync("python3", ["-c", "import zipfile"], {
      stdio: "ignore",
      timeout: PYTHON_VERIFY_TIMEOUT_MS,
    });
    return true;
  } catch {
    return false;
  }
}

describe("ZIP64 streaming writer and reader", () => {
  const roots: string[] = [];

  afterEach(() => {
    for (const root of roots.splice(0)) {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("writes standard <4 GiB archives with Store for media, Deflate for text, and full fflate compatibility", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ph-zip64-classic-"));
    roots.push(root);

    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02, 0x03]);
    const jsonBytes = Buffer.from(JSON.stringify({ message: "你好 PromptHub", repeat: "a".repeat(2048) }), "utf8");
    const emptyBytes = Buffer.alloc(0);

    const pngPath = path.join(root, "sample.png");
    const jsonPath = path.join(root, "config.json");
    const emptyPath = path.join(root, "empty.txt");
    fs.writeFileSync(pngPath, pngBytes);
    fs.writeFileSync(jsonPath, jsonBytes);
    fs.writeFileSync(emptyPath, emptyBytes);

    const archivePath = path.join(root, "classic.zip");
    const writer = await Zip64FileWriter.open(archivePath);
    const pngSummary = await writer.addFile("data/assets/images/图片.png", pngPath);
    const jsonSummary = await writer.addFile("data/config.json", jsonPath);
    const emptySummary = await writer.addFile("data/empty.txt", emptyPath);
    const finalized = await writer.finalize();

    expect(finalized.usedZip64).toBe(false);
    expect(pngSummary.compressionMethod).toBe(ZIP_COMPRESSION_STORE);
    expect(jsonSummary.compressionMethod).toBe(ZIP_COMPRESSION_DEFLATE);
    expect(emptySummary.compressionMethod).toBe(ZIP_COMPRESSION_STORE);
    expect(pngSummary.sha256).toBe(
      crypto.createHash("sha256").update(pngBytes).digest("hex"),
    );

    // 验证旧版 fflate.unzipSync 可无损读取 <4 GiB 归档
    const fflateDecoded = unzipSync(fs.readFileSync(archivePath));
    expect(Buffer.from(fflateDecoded["data/assets/images/图片.png"])).toEqual(pngBytes);
    expect(Buffer.from(fflateDecoded["data/config.json"])).toEqual(jsonBytes);
    expect(Buffer.from(fflateDecoded["data/empty.txt"])).toEqual(emptyBytes);

    // 验证同步与异步 ZIP64 读取器均完整无损解压
    const syncOut = path.join(root, "out-sync");
    extractZip64Sync(archivePath, syncOut, DEFAULT_TEST_LIMITS);
    expect(fs.readFileSync(path.join(syncOut, "data/assets/images/图片.png"))).toEqual(pngBytes);
    expect(fs.readFileSync(path.join(syncOut, "data/config.json"))).toEqual(jsonBytes);
    expect(fs.readFileSync(path.join(syncOut, "data/empty.txt"))).toEqual(emptyBytes);

    const asyncOut = path.join(root, "out-async");
    await extractZip64Archive(archivePath, asyncOut, DEFAULT_TEST_LIMITS);
    expect(fs.readFileSync(path.join(asyncOut, "data/assets/images/图片.png"))).toEqual(pngBytes);
    expect(fs.readFileSync(path.join(asyncOut, "data/config.json"))).toEqual(jsonBytes);
  });

  it("extracts legacy v0.6.4 fflate-created ZIP archives identically", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ph-zip64-legacy-"));
    roots.push(root);

    const legacyArchive = path.join(root, "legacy-v064.zip");
    const textPayload = Buffer.from("legacy-prompthub-backup-payload", "utf8");
    const binaryPayload = Buffer.from([0, 1, 2, 250, 254, 255]);
    fs.writeFileSync(
      legacyArchive,
      zipSync({
        "data/prompts/中文.json": textPayload,
        "data/assets/images/old.png": [binaryPayload, { level: 0 }],
      }),
    );

    const outSync = path.join(root, "sync");
    const outAsync = path.join(root, "async");
    const syncListing = extractZip64Sync(legacyArchive, outSync, DEFAULT_TEST_LIMITS);
    const asyncListing = await extractZip64Archive(
      legacyArchive,
      outAsync,
      DEFAULT_TEST_LIMITS,
    );

    expect(syncListing.usedZip64).toBe(false);
    expect(asyncListing.usedZip64).toBe(false);
    expect(fs.readFileSync(path.join(outSync, "data/prompts/中文.json"))).toEqual(textPayload);
    expect(fs.readFileSync(path.join(outAsync, "data/assets/images/old.png"))).toEqual(binaryPayload);
  });

  it("round-trips a real >4 GiB ZIP64 archive offset boundary across sync, async, and Python zipfile", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ph-zip64-4gib-offset-"));
    roots.push(root);

    const archivePath = path.join(root, "over-4gib-offset.zip");
    const earlyPayload = Buffer.from(JSON.stringify({ stage: "before-4gib" }), "utf8");
    const lateImagePayload = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xde, 0xad, 0xbe, 0xef]);
    const lateJsonPayload = Buffer.from(JSON.stringify({ stage: "after-4gib", ok: true }), "utf8");

    const writer = await Zip64FileWriter.open(archivePath);
    await writer.addBuffer("data/early.json", earlyPayload);
    await writer.advanceOffsetForSparseTest(SPARSE_OFFSET_OVER_4GIB);
    const lateImageSummary = await writer.addBuffer(
      "data/assets/images/after-4gib.png",
      lateImagePayload,
    );
    const lateJsonSummary = await writer.addBuffer(
      "data/after-4gib.json",
      lateJsonPayload,
    );
    const finalized = await writer.finalize();

    expect(finalized.usedZip64).toBe(true);
    expect(finalized.centralDirOffset > ZIP32_MAX_UINT32_BIGINT).toBe(true);
    expect(lateImageSummary.localHeaderOffset >= SPARSE_OFFSET_OVER_4GIB).toBe(true);
    expect(lateImageSummary.usedZip64).toBe(true);
    expect(lateJsonSummary.localHeaderOffset > ZIP32_MAX_UINT32_BIGINT).toBe(true);

    const listing = await listZip64Entries(archivePath);
    expect(listing.usedZip64).toBe(true);
    expect(listing.entries).toHaveLength(3);
    expect(listing.entries[1]?.localHeaderOffset).toBe(SPARSE_OFFSET_OVER_4GIB);

    const outSync = path.join(root, "out-sync");
    extractZip64Sync(archivePath, outSync, DEFAULT_TEST_LIMITS);
    expect(fs.readFileSync(path.join(outSync, "data/early.json"))).toEqual(earlyPayload);
    expect(
      fs.readFileSync(path.join(outSync, "data/assets/images/after-4gib.png")),
    ).toEqual(lateImagePayload);
    expect(fs.readFileSync(path.join(outSync, "data/after-4gib.json"))).toEqual(lateJsonPayload);

    const outAsync = path.join(root, "out-async");
    await extractZip64Archive(archivePath, outAsync, DEFAULT_TEST_LIMITS);
    expect(
      fs.readFileSync(path.join(outAsync, "data/assets/images/after-4gib.png")),
    ).toEqual(lateImagePayload);
    expect(fs.readFileSync(path.join(outAsync, "data/after-4gib.json"))).toEqual(lateJsonPayload);

    if (hasPython3()) {
      const pyScript = [
        "import json, sys, zipfile",
        "with zipfile.ZipFile(sys.argv[1], 'r') as zf:",
        "    assert zf.testzip() is None",
        "    names = sorted(zf.namelist())",
        "    assert names == ['data/after-4gib.json', 'data/assets/images/after-4gib.png', 'data/early.json'], names",
        "    assert json.loads(zf.read('data/after-4gib.json'))['ok'] is True",
        "    assert zf.read('data/assets/images/after-4gib.png') == bytes([0x89, 0x50, 0x4e, 0x47, 0xde, 0xad, 0xbe, 0xef])",
      ].join("\n");
      execFileSync("python3", ["-c", pyScript, archivePath], {
        timeout: PYTHON_VERIFY_TIMEOUT_MS,
      });
    }
  });

  it("writes and validates a >4 GiB single-entry ZIP64 uncompressed stream without excessive disk or memory", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ph-zip64-4gib-entry-"));
    roots.push(root);

    const archivePath = path.join(root, "single-entry-over-4gib.zip");
    const zeroChunk = Buffer.alloc(LARGE_ENTRY_CHUNK_BYTES, 0);
    const totalChunks = Number(
      LARGE_ENTRY_UNCOMPRESSED_BYTES / BigInt(LARGE_ENTRY_CHUNK_BYTES),
    );
    const tailBytes = Number(
      LARGE_ENTRY_UNCOMPRESSED_BYTES % BigInt(LARGE_ENTRY_CHUNK_BYTES),
    );

    async function* generateOver4GiB(): AsyncIterable<Uint8Array> {
      for (let index = 0; index < totalChunks; index += 1) {
        yield zeroChunk;
      }
      if (tailBytes > 0) {
        yield Buffer.alloc(tailBytes, 0);
      }
    }

    const writer = await Zip64FileWriter.open(archivePath);
    const summary = await writer.addStream(
      "data/huge-zero.txt",
      generateOver4GiB(),
      {
        compressionMethod: ZIP_COMPRESSION_DEFLATE,
        expectedSizeBytes: LARGE_ENTRY_UNCOMPRESSED_BYTES,
      },
    );
    const finalized = await writer.finalize();

    expect(summary.uncompressedSize).toBe(LARGE_ENTRY_UNCOMPRESSED_BYTES);
    expect(summary.usedZip64).toBe(true);
    expect(finalized.usedZip64).toBe(true);

    const listing = await listZip64Entries(archivePath);
    expect(listing.usedZip64).toBe(true);
    expect(listing.entries).toHaveLength(1);
    expect(listing.entries[0]?.uncompressedSize).toBe(LARGE_ENTRY_UNCOMPRESSED_BYTES);

    if (hasPython3()) {
      const pyScript = [
        "import sys, zipfile",
        "with zipfile.ZipFile(sys.argv[1], 'r') as zf:",
        "    info = zf.getinfo('data/huge-zero.txt')",
        `    assert info.file_size == ${LARGE_ENTRY_UNCOMPRESSED_BYTES.toString()}, info.file_size`,
      ].join("\n");
      execFileSync("python3", ["-c", pyScript, archivePath], {
        timeout: PYTHON_VERIFY_TIMEOUT_MS,
      });
    }
  }, 30_000);

  it("rejects CRC-32 tampering and removes partial extraction directory", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ph-zip64-crc-"));
    roots.push(root);

    const archivePath = path.join(root, "tampered.zip");
    const writer = await Zip64FileWriter.open(archivePath, {
      forceZip64: true,
    });
    await writer.addBuffer("data/media.png", Buffer.from("0123456789abcdef", "utf8"));
    await writer.finalize();

    // 篡改载荷区间内的 1 个字节（Store 模式下载荷位于 30 + nameLen + 20 之后）
    const bytes = fs.readFileSync(archivePath);
    const payloadIndex = bytes.indexOf(Buffer.from("0123456789abcdef", "utf8"));
    expect(payloadIndex).toBeGreaterThan(0);
    bytes[payloadIndex] = bytes[payloadIndex] ^ 0xff;
    fs.writeFileSync(archivePath, bytes);

    const outSync = path.join(root, "out-sync");
    expect(() =>
      extractZip64Sync(archivePath, outSync, DEFAULT_TEST_LIMITS),
    ).toThrow(/CRC32/i);
    expect(fs.existsSync(outSync)).toBe(false);

    const outAsync = path.join(root, "out-async");
    await expect(
      extractZip64Archive(archivePath, outAsync, DEFAULT_TEST_LIMITS),
    ).rejects.toThrow(/CRC32/i);
    expect(fs.existsSync(outAsync)).toBe(false);
  });
});
