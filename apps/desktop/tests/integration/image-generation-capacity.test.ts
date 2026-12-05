import fs from "node:fs";
import files from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DatabaseAdapter, SCHEMA } from "@prompthub/db";
import type { GenerationBatchManifest } from "@prompthub/shared/types";
import { GenerationScheduler } from "@prompthub/core/generation-scheduler";
import { writeRuntimeLayoutState } from "@prompthub/core";
import {
  configureRuntimePaths,
  getGeneratedImagesDir,
  resetRuntimePaths,
} from "@prompthub/core/runtime-paths";
import { GenerationLibrary } from "../../src/main/services/generation-library";

// One valid 1×1 PNG. Historical rows exercise metadata only.
const png =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGOY6GoMAAJ0AQr4ZBCfAAAAAElFTkSuQmCC";
const model = { id: "local", provider: "openai", model: "fixture" };
let root: string;
let db: DatabaseAdapter.Database;
let library: GenerationLibrary;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "prompthub-igw-capacity-"));
  writeRuntimeLayoutState(root);
  configureRuntimePaths({ userDataPath: root });
  fs.mkdirSync(path.join(root, "data"), { recursive: true });
  db = new DatabaseAdapter(path.join(root, "data", "prompthub.db"));
  db.exec(SCHEMA);
  library = new GenerationLibrary(db);
});

afterEach(() => {
  vi.restoreAllMocks();
  db.close();
  resetRuntimePaths();
  fs.rmSync(root, { recursive: true, force: true });
});

async function seedHistory() {
  const seed = await library.createBatch({
    prompt: "History fixture",
    model,
    targetCount: 2,
  });
  for (const slot of seed.slots) {
    await library.commitOutput({
      batchId: seed.id,
      slotIndex: slot.index,
      base64: png,
    });
  }
  // Copy the validated two-output shape into 4,999 metadata-only historical batches.
  db.run(
    `WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<4999)
    INSERT INTO generation_batches
      (id, request_json, status, title, provider, model, requested_count, succeeded_count, created_at, updated_at, completed_at)
    SELECT printf('00000000-0000-4000-8000-%012x',i), request_json, status, title, provider, model, 2, 2, created_at, updated_at, completed_at
    FROM generation_batches, n WHERE id=?`,
    seed.id,
  );
  db.run(
    `INSERT INTO generation_outputs
      (id, batch_id, slot_index, status, file_name, mime_type, byte_size, sha256, favorite, created_at)
    SELECT b.id || ':' || s.slot_index, b.id, s.slot_index, s.status, s.file_name, s.mime_type, s.byte_size, s.sha256, s.favorite, s.created_at
    FROM generation_batches b JOIN generation_outputs s ON s.batch_id=?
    WHERE b.id!=?`,
    [seed.id, seed.id],
  );
}

async function finishBatch(batch: GenerationBatchManifest) {
  const queue = new GenerationScheduler();
  let running = 0;
  let peak = 0;
  await Promise.all(
    batch.slots.map((slot) =>
      queue.schedule("fixture", batch.id, async () => {
        running++;
        peak = Math.max(peak, running);
        try {
          if (slot.status === "pending")
            await library.markSlotRunning(batch.id, slot.index);
          await library.commitOutput({
            batchId: batch.id,
            slotIndex: slot.index,
            base64: png,
          });
        } finally {
          running--;
        }
      }),
    ),
  );
  return peak;
}

it("lists 10,000 historical outputs alongside 100 active slots and reads only a requested original", async () => {
  await seedHistory();
  const batch = await library.createBatch({
    prompt: "Capacity",
    model,
    targetCount: 100,
  });
  const running = await library.markSlotRunning(batch.id, 0);
  const assetRoot = getGeneratedImagesDir() + path.sep;
  const asyncReads = vi.spyOn(files, "readFile");
  const syncReads = vi.spyOn(fs, "readFileSync");
  const assetReads = () =>
    [...asyncReads.mock.calls, ...syncReads.mock.calls]
      .map(([file]) => String(file))
      .filter((file) => file.startsWith(assetRoot));
  const started = performance.now();
  const batches = await library.listBatches();
  const listMs = performance.now() - started;
  expect(batches).toHaveLength(5001);
  expect(batches.find((item) => item.id === batch.id)?.counts).toMatchObject({
    running: 1,
    pending: 99,
  });
  expect(
    batches.flatMap((item) => item.slots).filter((slot) => slot.output),
  ).toHaveLength(10000);
  expect(assetReads()).toEqual([]);

  const runStart = performance.now();
  expect(await finishBatch(running)).toBe(4);
  const runMs = performance.now() - runStart;
  const final = await library.getBatch(batch.id);
  expect(final.counts.succeeded).toBe(100);
  expect(new Set(final.slots.map((slot) => slot.output?.id)).size).toBe(100);
  expect(fs.readdirSync(path.join(assetRoot, batch.id))).toHaveLength(100);
  expect(
    db.get(
      "SELECT count(*) AS n FROM generation_outputs WHERE status='succeeded'",
    ),
  ).toEqual({ n: 10100 });
  const selected = final.slots[76].output!;
  asyncReads.mockClear();
  syncReads.mockClear();
  const reference = await library.readOutputReference({
    batchId: batch.id,
    outputId: selected.id,
  });
  expect(reference.base64).toBe(png);
  expect(assetReads()).toEqual([
    path.join(assetRoot, batch.id, selected.fileName),
  ]);
  console.info("IGW-011", {
    listMs,
    runMs,
    batches: batches.length,
    peak: 4,
    outputFiles: 100,
  });
}, 60_000);
