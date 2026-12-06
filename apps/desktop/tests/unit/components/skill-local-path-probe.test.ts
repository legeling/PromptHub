import { describe, expect, it, vi } from "vitest";
import type { SkillLocalPathStatus } from "@prompthub/shared/types";

import {
  buildSkillLocalPathGroupSignature,
  groupVisibleSkillsByLocalPath,
  probeSkillLocalPathGroups,
  type SkillLocalPathCacheEntry,
} from "../../../src/renderer/components/skill/skill-local-path-probe";

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

/**
 * 创建测试用可控延迟 Promise，用于精确验证限并发与取消竞态。
 *
 * @returns {Deferred<T>} 延迟 Promise 控制器
 * @throws {never} 不抛出异常
 */
function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return {
    promise,
    resolve,
    reject,
  };
}

describe("skill local path probe scheduler", () => {
  it("deduplicates visible skills sharing the same local_repo_path", async () => {
    const groups = groupVisibleSkillsByLocalPath([
      { id: "skill-1", local_repo_path: " /tmp/shared-skill " },
      { id: "skill-2", local_repo_path: "/tmp/shared-skill" },
      { id: "skill-3", local_repo_path: "" },
      { id: "skill-4", local_repo_path: undefined },
      { id: "skill-5", local_repo_path: "/tmp/other-skill" },
    ]);

    expect(groups).toEqual([
      {
        path: "/tmp/shared-skill",
        skillIds: ["skill-1", "skill-2"],
      },
      {
        path: "/tmp/other-skill",
        skillIds: ["skill-5"],
      },
    ]);

    const probePath = vi.fn(
      async (localPath: string): Promise<SkillLocalPathStatus> => {
        if (localPath === "/tmp/shared-skill") {
          return { exists: false };
        }
        return { exists: true, mode: "symlink" };
      },
    );
    const updates: Array<{ skillIds: readonly string[]; status: SkillLocalPathStatus }> = [];

    await probeSkillLocalPathGroups({
      groups,
      probePath,
      onPathStatus: (skillIds, status) => {
        updates.push({ skillIds, status });
      },
      isCancelled: () => false,
    });

    expect(probePath).toHaveBeenCalledTimes(2);
    expect(probePath).toHaveBeenCalledWith("/tmp/shared-skill");
    expect(probePath).toHaveBeenCalledWith("/tmp/other-skill");
    expect(updates).toEqual([
      {
        skillIds: ["skill-1", "skill-2"],
        status: { exists: false },
      },
      {
        skillIds: ["skill-5"],
        status: { exists: true, mode: "symlink" },
      },
    ]);
  });

  it("caps concurrent IPC probes and stops draining on cancellation", async () => {
    const groups = Array.from({ length: 8 }, (_, index) => ({
      path: `/tmp/skill-${index}`,
      skillIds: [`skill-${index}`],
    }));

    let inFlight = 0;
    let maxInFlight = 0;
    const deferredByPath = new Map<string, Deferred<SkillLocalPathStatus>>();
    const probePath = vi.fn((localPath: string) => {
      inFlight += 1;
      if (inFlight > maxInFlight) {
        maxInFlight = inFlight;
      }
      const gate = createDeferred<SkillLocalPathStatus>();
      deferredByPath.set(localPath, gate);
      return gate.promise.finally(() => {
        inFlight -= 1;
      });
    });

    let cancelled = false;
    const onPathStatus = vi.fn();
    const cache = new Map<string, SkillLocalPathCacheEntry>();

    const run = probeSkillLocalPathGroups({
      groups,
      probePath,
      onPathStatus,
      isCancelled: () => cancelled,
      cache,
      concurrency: 3,
    });

    expect(probePath).toHaveBeenCalledTimes(3);
    expect(maxInFlight).toBe(3);

    deferredByPath.get("/tmp/skill-0")?.resolve({ exists: true, mode: "copy" });
    await vi.waitFor(() => {
      expect(probePath).toHaveBeenCalledTimes(4);
    });
    expect(maxInFlight).toBe(3);
    expect(onPathStatus).toHaveBeenCalledTimes(1);

    cancelled = true;
    deferredByPath.get("/tmp/skill-1")?.resolve({ exists: false });
    deferredByPath.get("/tmp/skill-2")?.resolve({ exists: false });
    deferredByPath.get("/tmp/skill-3")?.resolve({ exists: false });
    await run;

    expect(probePath).toHaveBeenCalledTimes(4);
    expect(onPathStatus).toHaveBeenCalledTimes(1);
    expect(cache.size).toBe(1);
  });

  it("preserves permission errors without misclassifying them as dangling and reuses fresh cache entries", async () => {
    const groups = [
      { path: "/tmp/symlink-skill", skillIds: ["s-link"] },
      { path: "/tmp/eacces-skill", skillIds: ["s-perm"] },
      { path: "/tmp/missing-skill", skillIds: ["s-miss"] },
    ];
    const cache = new Map<string, SkillLocalPathCacheEntry>();
    let nowMs = 1_000;

    const probePath = vi.fn(
      async (localPath: string): Promise<SkillLocalPathStatus> => {
        if (localPath === "/tmp/symlink-skill") {
          return { exists: true, mode: "symlink" };
        }
        if (localPath === "/tmp/eacces-skill") {
          throw Object.assign(new Error("EACCES: permission denied"), {
            code: "EACCES",
          });
        }
        return { exists: false };
      },
    );
    const onPathStatus = vi.fn();

    await probeSkillLocalPathGroups({
      groups,
      probePath,
      onPathStatus,
      isCancelled: () => false,
      cache,
      cacheTtlMs: 5_000,
      now: () => nowMs,
    });

    expect(probePath).toHaveBeenCalledTimes(3);
    expect(onPathStatus).toHaveBeenCalledTimes(2);
    expect(onPathStatus).toHaveBeenCalledWith(["s-link"], {
      exists: true,
      mode: "symlink",
    });
    expect(onPathStatus).toHaveBeenCalledWith(["s-miss"], {
      exists: false,
    });
    expect(cache.has("/tmp/eacces-skill")).toBe(false);

    nowMs = 2_000;
    onPathStatus.mockClear();
    await probeSkillLocalPathGroups({
      groups,
      probePath,
      onPathStatus,
      isCancelled: () => false,
      cache,
      cacheTtlMs: 5_000,
      now: () => nowMs,
    });

    // 仅未缓存的权限异常路径再次尝试，已缓存路径不重复轰炸 IPC。
    expect(probePath).toHaveBeenCalledTimes(4);
    expect(onPathStatus).toHaveBeenCalledTimes(2);

    const signatureA = buildSkillLocalPathGroupSignature(groups);
    const signatureB = buildSkillLocalPathGroupSignature([...groups]);
    expect(signatureA).toBe(signatureB);
  });

  it("prevents an in-flight pre-refresh probe from repopulating cache after cacheEpoch increments", async () => {
    const groups = [{ path: "/tmp/refreshed-skill", skillIds: ["s-refresh"] }];
    const cache = new Map<string, SkillLocalPathCacheEntry>();
    const oldProbeGate = createDeferred<SkillLocalPathStatus>();
    let cacheEpoch = 1;

    const probePath = vi
      .fn()
      .mockReturnValueOnce(oldProbeGate.promise)
      .mockResolvedValueOnce({ exists: false });
    const onPathStatus = vi.fn();

    const oldRun = probeSkillLocalPathGroups({
      groups,
      probePath,
      onPathStatus,
      isCancelled: () => false,
      cache,
      getCacheEpoch: () => cacheEpoch,
    });

    // 显式刷新递增 cacheEpoch 并清空缓存，此时旧在途探测尚未返回。
    cacheEpoch += 1;
    cache.clear();

    oldProbeGate.resolve({ exists: true, mode: "copy" });
    await oldRun;

    expect(cache.size).toBe(0);
    expect(onPathStatus).not.toHaveBeenCalled();

    // 后续刷新轮次必须真实重新探测，而不是命中被旧请求污染的缓存。
    await probeSkillLocalPathGroups({
      groups,
      probePath,
      onPathStatus,
      isCancelled: () => false,
      cache,
      getCacheEpoch: () => cacheEpoch,
    });

    expect(probePath).toHaveBeenCalledTimes(2);
    expect(onPathStatus).toHaveBeenCalledWith(["s-refresh"], { exists: false });
    expect(cache.get("/tmp/refreshed-skill")?.status).toEqual({ exists: false });
  });
});
