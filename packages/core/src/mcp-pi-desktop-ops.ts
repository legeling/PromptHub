import type {
  McpApplyResult,
  McpApplyTarget,
  McpLibraryFile,
  McpRemoveResult,
  McpRemoveTargetNames,
  McpServerConfig,
  McpTargetBinding,
  McpTargetEntryDigest,
} from "@prompthub/shared/types/mcp";
import { McpConfigError } from "@prompthub/shared/utils/mcp-config";

import {
  applyPiDesktopMcpServersToDir,
  removePiDesktopMcpServersFromDir,
} from "./mcp-pi-desktop-dir";
import {
  consumeEncryptedPausedTargetExtras,
  loadEncryptedPausedTargetExtras,
} from "./mcp-pause";
import type { McpStorageOptions } from "./mcp-storage";
import {
  collectManagedServerIdsForTargetFile,
  pruneServersFromSharedTargetBindings,
  syncSiblingBindingEntryDigests,
} from "./mcp-target-sync-policy";

function translatePiDesktopError(
  error: unknown,
  createError: (code: string, message: string) => Error,
): Error {
  if (error instanceof McpConfigError) {
    return createError(error.code, error.message);
  }
  if (error instanceof Error) {
    return error;
  }
  return new Error(String(error));
}

/**
 * 协调 `CoreMcpLibraryService.apply` 对 PI-Desktop 目录型目标的分发与 SQLite 绑定持久化。
 *
 * @param params - 当前库、目标、服务列表与持久化回调
 * @returns 脱敏后的 `McpApplyResult`
 * @throws {Error} 冲突、非法配置、只读或软链时抛出规范错误
 */
export function runPiDesktopLibraryApply(params: {
  library: McpLibraryFile;
  target: McpApplyTarget;
  servers: McpServerConfig[];
  canonicalOptions: McpStorageOptions;
  bindingId: string;
  appliedEntryDigests: Record<string, McpTargetEntryDigest>;
  now: number;
  writeLibrary: (nextLibrary: McpLibraryFile) => void;
  createError: (code: string, message: string) => Error;
}): McpApplyResult {
  const {
    library,
    target,
    servers,
    canonicalOptions,
    bindingId,
    appliedEntryDigests,
    now,
    writeLibrary,
    createError,
  } = params;
  const existingBinding = library.bindings.find((item) => item.id === bindingId);
  const pausedExtras = loadEncryptedPausedTargetExtras(
    canonicalOptions,
    target.target,
    bindingId,
    servers,
  );
  const binding: McpTargetBinding = {
    id: bindingId,
    target: target.target,
    scope: target.scope,
    path: target.path,
    serverIds: Array.from(
      new Set([
        ...(existingBinding?.serverIds ?? []),
        ...servers.map((server) => server.id),
      ]),
    ),
    enabled: true,
    entryDigests: {
      ...(existingBinding?.entryDigests ?? {}),
      ...appliedEntryDigests,
    },
    lastAppliedAt: now,
    createdAt: existingBinding?.createdAt ?? now,
    updatedAt: now,
  };
  const nextLibrary: McpLibraryFile = {
    ...library,
    bindings: [
      binding,
      ...syncSiblingBindingEntryDigests(
        library.bindings,
        binding.id,
        target.path,
        appliedEntryDigests,
        now,
      ),
    ],
  };
  try {
    const result = applyPiDesktopMcpServersToDir({
      dirPath: target.path,
      servers,
      force: target.force,
      managedServerIds: collectManagedServerIdsForTargetFile(
        library.bindings,
        target.path,
      ),
      restoredExtraFieldsByServerName: pausedExtras.extraFieldsByServerName,
      persist: () => {
        writeLibrary(nextLibrary);
        consumeEncryptedPausedTargetExtras(
          canonicalOptions,
          pausedExtras.consumedRefs,
        );
      },
    });
    return {
      path: target.path,
      backupPath: undefined,
      target: target.target,
      appliedServerNames: result.appliedServerNames,
      overwrittenServerNames: result.overwrittenServerNames,
      content: result.redactedContent,
    };
  } catch (error) {
    throw translatePiDesktopError(error, createError);
  }
}

/**
 * 协调 `CoreMcpLibraryService.removeFromTarget` 对 PI-Desktop 目录型目标的移除。
 *
 * @param params - 当前库、目标、选中服务与持久化回调
 * @returns 脱敏后的 `McpRemoveResult`
 * @throws {Error} 目录缺失、只读、软链或损坏时抛出规范错误
 */
export function runPiDesktopLibraryRemove(params: {
  library: McpLibraryFile;
  target: McpApplyTarget;
  servers: McpServerConfig[];
  now: number;
  writeLibrary: (nextLibrary: McpLibraryFile) => void;
  createError: (code: string, message: string) => Error;
}): McpRemoveResult {
  const { library, target, servers, now, writeLibrary, createError } = params;
  const nextLibrary: McpLibraryFile = {
    ...library,
    bindings: pruneServersFromSharedTargetBindings(
      library.bindings,
      target.path,
      new Set(target.serverIds),
      now,
    ),
  };
  try {
    const result = removePiDesktopMcpServersFromDir({
      dirPath: target.path,
      serverNames: servers.map((server) => server.name),
      persist: () => writeLibrary(nextLibrary),
    });
    return {
      path: target.path,
      backupPath: undefined,
      target: target.target,
      removedServerNames: result.removedServerNames,
      content: result.redactedContent,
    };
  } catch (error) {
    throw translatePiDesktopError(error, createError);
  }
}

/**
 * 协调 `CoreMcpLibraryService.removeNamesFromTarget` 对 PI-Desktop 目录型目标的按名移除。
 *
 * @param params - 当前库、目标服务名与持久化回调
 * @returns 脱敏后的 `McpRemoveResult`
 * @throws {Error} 目录缺失、只读、软链或损坏时抛出规范错误
 */
export function runPiDesktopLibraryRemoveNames(params: {
  library: McpLibraryFile;
  target: McpRemoveTargetNames;
  now: number;
  writeLibrary: (nextLibrary: McpLibraryFile) => void;
  createError: (code: string, message: string) => Error;
}): McpRemoveResult {
  const { library, target, now, writeLibrary, createError } = params;
  const removedNames = new Set(target.serverNames);
  const removedLibraryIds = new Set(
    library.servers
      .filter((server) => removedNames.has(server.name))
      .map((server) => server.id),
  );
  const nextLibrary: McpLibraryFile = {
    ...library,
    bindings: pruneServersFromSharedTargetBindings(
      library.bindings,
      target.path,
      removedLibraryIds,
      now,
    ),
  };
  try {
    const result = removePiDesktopMcpServersFromDir({
      dirPath: target.path,
      serverNames: target.serverNames,
      persist: () => writeLibrary(nextLibrary),
    });
    return {
      path: target.path,
      backupPath: undefined,
      target: target.target,
      removedServerNames: result.removedServerNames,
      content: result.redactedContent,
    };
  } catch (error) {
    throw translatePiDesktopError(error, createError);
  }
}
