import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { unzipSync, zipSync } from "fflate";
import { afterEach, describe, expect, it } from "vitest";

import {
  ZIP32_MAX_UINT16,
  ZIP32_MAX_UINT32_BIGINT,
  ZIP_CENTRAL_DIR_HEADER_SIZE,
  ZIP_COMPRESSION_DEFLATE,
  ZIP_COMPRESSION_STORE,
  ZIP_EOCD_SIZE,
  ZIP_FLAG_UTF8,
  ZIP_LOCAL_HEADER_SIZE,
  ZIP_SIG_CENTRAL_DIR_HEADER,
  ZIP_SIG_EOCD,
  ZIP_SIG_LOCAL_FILE_HEADER,
  ZIP_VERSION_STANDARD,
} from "../src/zip64-constants";
import {
  extractZip64Archive,
  extractZip64Sync,
  listZip64Entries,
} from "../src/zip64-reader";
import {
  extractZip64SourceFileStat,
  ZIP64_ERROR_SOURCE_MODIFIED,
  Zip64FileWriter,
  Zip64SourceModifiedError,
} from "../src/zip64-writer";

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
const CLASSIC_MAX_UINT16_ENTRIES = ZIP32_MAX_UINT16;
const SMALL_STREAM_CHUNK_BYTES = 8;

/**
 * 构造不含 ZIP64 Locator 的经典 32 位空文件 ZIP 归档（可用于精准验证 65,535 项边界与 cdSize 消费校验）。
 *
 * @param archivePath - 目标归档文件路径
 * @param actualEntryCount - 实际写入中央目录的条目数量
 * @param eocdReportedCount - EOCD 中声明的 16 位条目数（默认等于 actualEntryCount）
 * @param extraTrailingCdBytes - 故意附加到中央目录尾部的冗余字节数（用于验证 cdSize 精确消费）
 * @throws {Error} 当磁盘写入失败时抛出异常
 */
function buildSyntheticClassicZip(
  archivePath: string,
  actualEntryCount: number,
  eocdReportedCount: number = actualEntryCount,
  extraTrailingCdBytes: number = 0,
): void {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;

  for (let index = 0; index < actualEntryCount; index += 1) {
    const nameBuffer = Buffer.from(`e${index}`, "utf8");
    const lfh = Buffer.alloc(ZIP_LOCAL_HEADER_SIZE + nameBuffer.length);
    lfh.writeUInt32LE(ZIP_SIG_LOCAL_FILE_HEADER, 0);
    lfh.writeUInt16LE(ZIP_VERSION_STANDARD, 4);
    lfh.writeUInt16LE(ZIP_FLAG_UTF8, 6);
    lfh.writeUInt16LE(ZIP_COMPRESSION_STORE, 8);
    lfh.writeUInt16LE(nameBuffer.length, 26);
    nameBuffer.copy(lfh, ZIP_LOCAL_HEADER_SIZE);
    localParts.push(lfh);

    const cdh = Buffer.alloc(ZIP_CENTRAL_DIR_HEADER_SIZE + nameBuffer.length);
    cdh.writeUInt32LE(ZIP_SIG_CENTRAL_DIR_HEADER, 0);
    cdh.writeUInt16LE(ZIP_VERSION_STANDARD, 4);
    cdh.writeUInt16LE(ZIP_VERSION_STANDARD, 6);
    cdh.writeUInt16LE(ZIP_FLAG_UTF8, 8);
    cdh.writeUInt16LE(ZIP_COMPRESSION_STORE, 10);
    cdh.writeUInt16LE(nameBuffer.length, 28);
    cdh.writeUInt32LE(offset, 42);
    nameBuffer.copy(cdh, ZIP_CENTRAL_DIR_HEADER_SIZE);
    cdParts.push(cdh);

    offset += lfh.length;
  }

  const cdOffset = offset;
  let cdSize = 0;
  for (const part of cdParts) {
    cdSize += part.length;
  }
  if (extraTrailingCdBytes > 0) {
    cdParts.push(Buffer.alloc(extraTrailingCdBytes, 0xaa));
    cdSize += extraTrailingCdBytes;
  }

  const eocd = Buffer.alloc(ZIP_EOCD_SIZE);
  eocd.writeUInt32LE(ZIP_SIG_EOCD, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(eocdReportedCount, 8);
  eocd.writeUInt16LE(eocdReportedCount, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(cdOffset, 16);
  eocd.writeUInt16LE(0, 20);

  fs.writeFileSync(archivePath, Buffer.concat([...localParts, ...cdParts, eocd]));
}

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

  it("fails closed with SNAPSHOT_CONCURRENT_MODIFICATION when a planned source changes before or during streaming", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ph-zip64-concurrent-"));
    roots.push(root);

    const filePath = path.join(root, "photo.png");
    fs.writeFileSync(filePath, Buffer.from("initial-photo-bytes-0123456789", "utf8"));
    const frozenStat = extractZip64SourceFileStat(fs.lstatSync(filePath));

    // 1. 规划后、打开前被替换（inode 或内容变化）
    const replacedTmp = path.join(root, "photo-new.png");
    fs.writeFileSync(replacedTmp, Buffer.from("replaced-photo-bytes-987654321", "utf8"));
    fs.renameSync(replacedTmp, filePath);

    const writerBefore = await Zip64FileWriter.open(path.join(root, "before.zip"));
    try {
      await expect(
        writerBefore.addFile("data/assets/images/photo.png", filePath, {
          expectedSourceStat: frozenStat,
        }),
      ).rejects.toSatisfy((error: unknown) => {
        expect(error).toBeInstanceOf(Zip64SourceModifiedError);
        expect((error as Zip64SourceModifiedError).code).toBe(
          ZIP64_ERROR_SOURCE_MODIFIED,
        );
        return true;
      });
    } finally {
      await writerBefore.abort();
    }

    // 2. 流式读取中途被原地修改
    const midFilePath = path.join(root, "streamed.png");
    fs.writeFileSync(midFilePath, Buffer.from("0123456789abcdef0123456789abcdef", "utf8"));
    const midFrozenStat = extractZip64SourceFileStat(fs.lstatSync(midFilePath));
    let mutatedDuringRead = false;

    const writerMid = await Zip64FileWriter.open(path.join(root, "mid.zip"), {
      chunkBytes: SMALL_STREAM_CHUNK_BYTES,
    });
    try {
      await expect(
        writerMid.addFile("data/assets/images/streamed.png", midFilePath, {
          expectedSourceStat: midFrozenStat,
          onChunkRead: () => {
            if (!mutatedDuringRead) {
              mutatedDuringRead = true;
              fs.writeFileSync(
                midFilePath,
                Buffer.from("MUTATED-BYTES-DIFFERENT-LENGTH!!12345", "utf8"),
              );
            }
          },
        }),
      ).rejects.toSatisfy((error: unknown) => {
        expect(error).toBeInstanceOf(Zip64SourceModifiedError);
        expect((error as Zip64SourceModifiedError).code).toBe(
          ZIP64_ERROR_SOURCE_MODIFIED,
        );
        return true;
      });
    } finally {
      await writerMid.abort();
    }

    // 3. 规划后被删除
    const deletedPath = path.join(root, "deleted.png");
    fs.writeFileSync(deletedPath, Buffer.from("soon-gone", "utf8"));
    const deletedFrozenStat = extractZip64SourceFileStat(fs.lstatSync(deletedPath));
    fs.unlinkSync(deletedPath);

    const writerDeleted = await Zip64FileWriter.open(path.join(root, "deleted.zip"));
    try {
      await expect(
        writerDeleted.addFile("data/assets/images/deleted.png", deletedPath, {
          expectedSourceStat: deletedFrozenStat,
        }),
      ).rejects.toSatisfy((error: unknown) => {
        expect(error).toBeInstanceOf(Zip64SourceModifiedError);
        expect((error as Zip64SourceModifiedError).code).toBe(
          ZIP64_ERROR_SOURCE_MODIFIED,
        );
        return true;
      });
    } finally {
      await writerDeleted.abort();
    }
  });

  it("refuses extracting into an existing destination directory without deleting existing files", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ph-zip64-eexist-"));
    roots.push(root);

    const archivePath = path.join(root, "sample.zip");
    const writer = await Zip64FileWriter.open(archivePath);
    await writer.addBuffer("data/file.txt", Buffer.from("hello", "utf8"));
    await writer.finalize();

    const existingDir = path.join(root, "existing-user-dir");
    fs.mkdirSync(existingDir, { recursive: true });
    const sentinelFile = path.join(existingDir, "precious.txt");
    fs.writeFileSync(sentinelFile, "do-not-delete", "utf8");

    expect(() =>
      extractZip64Sync(archivePath, existingDir, DEFAULT_TEST_LIMITS),
    ).toThrow(/EEXIST/i);
    expect(fs.readFileSync(sentinelFile, "utf8")).toBe("do-not-delete");

    await expect(
      extractZip64Archive(archivePath, existingDir, DEFAULT_TEST_LIMITS),
    ).rejects.toThrow(/EEXIST/i);
    expect(fs.readFileSync(sentinelFile, "utf8")).toBe("do-not-delete");
  });

  it("accepts a classic ZIP with exactly 65535 entries and no ZIP64 locator, while rejecting mismatched cdSize", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ph-zip64-65535-"));
    roots.push(root);

    const exactArchive = path.join(root, "classic-65535.zip");
    buildSyntheticClassicZip(
      exactArchive,
      CLASSIC_MAX_UINT16_ENTRIES,
      CLASSIC_MAX_UINT16_ENTRIES,
    );

    const listing = await listZip64Entries(exactArchive, {
      maxEntries: CLASSIC_MAX_UINT16_ENTRIES,
    });
    expect(listing.usedZip64).toBe(false);
    expect(listing.entries).toHaveLength(CLASSIC_MAX_UINT16_ENTRIES);
    expect(listing.entries[0]?.name).toBe("e0");
    expect(listing.entries[CLASSIC_MAX_UINT16_ENTRIES - 1]?.name).toBe(
      `e${CLASSIC_MAX_UINT16_ENTRIES - 1}`,
    );

    // 若缺少 ZIP64 Locator 但中央目录尾部多出未声明字节（如实际 65536 项），必须被精确 cdSize 校验拦截。
    const overflowArchive = path.join(root, "classic-65535-overflow.zip");
    buildSyntheticClassicZip(
      overflowArchive,
      CLASSIC_MAX_UINT16_ENTRIES,
      CLASSIC_MAX_UINT16_ENTRIES,
      16,
    );
    await expect(
      listZip64Entries(overflowArchive, {
        maxEntries: CLASSIC_MAX_UINT16_ENTRIES,
      }),
    ).rejects.toThrow(/central directory size does not match parsed entries/i);
  });

  it("enforces maxEntries before parsing CD, counts directory entries, checks cdSize, and cross-checks LFH against CD", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ph-zip64-strict-"));
    roots.push(root);

    // 1. maxEntries 提前止损与目录项计入边界护栏
    const dirArchive = path.join(root, "with-dirs.zip");
    fs.writeFileSync(
      dirArchive,
      zipSync({
        "dir1/": new Uint8Array(0),
        "dir2/": new Uint8Array(0),
        "dir1/a.txt": Buffer.from("ok", "utf8"),
      }),
    );
    await expect(
      listZip64Entries(dirArchive, { maxEntries: 2 }),
    ).rejects.toThrow(/exceeds maxEntries/i);
    expect(() =>
      extractZip64Sync(dirArchive, path.join(root, "dir-sync"), {
        ...DEFAULT_TEST_LIMITS,
        maxEntries: 2,
      }),
    ).toThrow(/exceeds maxEntries/i);
    await expect(
      extractZip64Archive(dirArchive, path.join(root, "dir-async"), {
        ...DEFAULT_TEST_LIMITS,
        maxEntries: 2,
      }),
    ).rejects.toThrow(/exceeds maxEntries/i);

    // 2. 中央目录未精确消费 cdSize 校验
    const trailingCdArchive = path.join(root, "trailing-cd.zip");
    buildSyntheticClassicZip(trailingCdArchive, 2, 2, 4);
    await expect(listZip64Entries(trailingCdArchive)).rejects.toThrow(
      /central directory size does not match parsed entries/i,
    );

    // 3. LFH/CD 交叉校验：压缩方式、文件名、未压缩长度不一致均必须拦截
    const baseArchive = path.join(root, "base.zip");
    const writer = await Zip64FileWriter.open(baseArchive);
    await writer.addBuffer("data/a.png", Buffer.from("hello", "utf8"), {
      compressionMethod: ZIP_COMPRESSION_STORE,
    });
    await writer.finalize();
    const baseBytes = fs.readFileSync(baseArchive);

    // 3a. 篡改 LFH 压缩方式（偏移 8：Store 0 -> Deflate 8）
    const badMethodArchive = path.join(root, "bad-lfh-method.zip");
    const badMethodBytes = Buffer.from(baseBytes);
    badMethodBytes.writeUInt16LE(ZIP_COMPRESSION_DEFLATE, 8);
    fs.writeFileSync(badMethodArchive, badMethodBytes);
    expect(() =>
      extractZip64Sync(badMethodArchive, path.join(root, "m-sync"), DEFAULT_TEST_LIMITS),
    ).toThrow(/compression method mismatch/i);
    await expect(
      extractZip64Archive(badMethodArchive, path.join(root, "m-async"), DEFAULT_TEST_LIMITS),
    ).rejects.toThrow(/compression method mismatch/i);

    // 3b. 篡改 LFH 文件名（偏移 30 处的 "data/a.png" -> "data/b.png"）
    const badNameArchive = path.join(root, "bad-lfh-name.zip");
    const badNameBytes = Buffer.from(baseBytes);
    Buffer.from("data/b.png", "utf8").copy(badNameBytes, ZIP_LOCAL_HEADER_SIZE);
    fs.writeFileSync(badNameArchive, badNameBytes);
    expect(() =>
      extractZip64Sync(badNameArchive, path.join(root, "n-sync"), DEFAULT_TEST_LIMITS),
    ).toThrow(/file name mismatch/i);
    await expect(
      extractZip64Archive(badNameArchive, path.join(root, "n-async"), DEFAULT_TEST_LIMITS),
    ).rejects.toThrow(/file name mismatch/i);

    // 3c. 篡改 LFH 未压缩长度（偏移 22：5 -> 9）
    const badSizeArchive = path.join(root, "bad-lfh-size.zip");
    const badSizeBytes = Buffer.from(baseBytes);
    badSizeBytes.writeUInt32LE(9, 22);
    fs.writeFileSync(badSizeArchive, badSizeBytes);
    expect(() =>
      extractZip64Sync(badSizeArchive, path.join(root, "s-sync"), DEFAULT_TEST_LIMITS),
    ).toThrow(/uncompressed size mismatch/i);
    await expect(
      extractZip64Archive(badSizeArchive, path.join(root, "s-async"), DEFAULT_TEST_LIMITS),
    ).rejects.toThrow(/uncompressed size mismatch/i);
  });
});
