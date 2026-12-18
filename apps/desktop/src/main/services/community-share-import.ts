import crypto from "node:crypto";

import type {
  CommunityShareClient,
  CommunityShareLocalStore,
  CoreMcpLibraryService,
} from "@prompthub/core";
import { isRuleFileId } from "@prompthub/shared";
import type {
  CommunityShareRemotePreview,
  ImportCommunityShareMode,
  ImportCommunityShareRequest,
  ImportCommunityShareResult,
  McpServerDraft,
  RuleFileId,
  Variable,
} from "@prompthub/shared/types";
import { parsePromptStoreSourceRef } from "@prompthub/shared/utils/market-security";
import { sanitizeMcpServerName } from "@prompthub/shared/utils/mcp-config";
import {
  computeUnboundPromptMediaCandidates,
  extractPromptMediaReferences,
  hasPromptMediaCandidates,
  type PromptMediaFileSet,
} from "@prompthub/db";
import type { PromptDB } from "../database/prompt";
import {
  downloadVerifiedRemoteImages,
  fromShareMcpTransport,
} from "./community-share-helpers";

/** 社区分享导入执行依赖。 */
export interface ImportCommunityShareDeps {
  client: CommunityShareClient;
  localStore: CommunityShareLocalStore;
  promptDB: PromptDB;
  mcpLibrary: CoreMcpLibraryService;
  readRule?: (
    ruleId: RuleFileId,
  ) => Promise<{
    name: string;
    content: string;
    exists?: boolean;
    syncStatus?: string;
    targetContent?: string;
  }>;
  listRules?: () => Promise<Array<{ id: RuleFileId; exists?: boolean }>>;
  saveRule: (
    ruleId: RuleFileId,
    content: string,
    options?: { rejectOutOfSync?: boolean },
  ) => Promise<unknown>;
  createDistinctRule?: (preferredBaseName: string) => Promise<RuleFileId>;
  resolveImagesDir: () => string;
  resolveEdgeBaseUrl: () => string;
  fetchFn: typeof fetch;
  reclaimPromptMedia?: (candidates: PromptMediaFileSet) => Promise<void>;
}

async function readExistingRuleState(
  readRule: NonNullable<ImportCommunityShareDeps["readRule"]>,
  ruleId: RuleFileId,
): Promise<{
  name: string;
  content: string;
  exists?: boolean;
  syncStatus?: string;
  targetContent?: string;
} | null> {
  try {
    return await readRule(ruleId);
  } catch (error) {
    let code = "";
    if (error instanceof Error && "code" in error) {
      code = String((error as NodeJS.ErrnoException).code);
    }
    if (code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

function isRuleStatePopulated(state: {
  content: string;
  exists?: boolean;
  targetContent?: string;
}): boolean {
  return (
    state.exists === true ||
    state.content.trim().length > 0 ||
    (typeof state.targetContent === "string" &&
      state.targetContent.trim().length > 0)
  );
}

/**
 * 解析并安全确定 Rules 导入目标 ID：
 * - `update` 模式允许更新显式指定或上次导入的 `RuleFileId`；
 * - `save-as-new` 模式**绝不**静默回退覆盖 `existingImport.assetId` 或已有非空规则：
 *   - 若未提供 `ruleTargetId`，自动创建不冲突的新名称副本规则（`-copy` / `-2`）；
 *   - 若显式提供的目标与原导入规则相同或已有非空内容，直接报错要求显式区分目标。
 *
 * @param deps - 导入依赖
 * @param request - 原始导入请求
 * @param mode - 导入模式
 * @param title - 分享标题（用于自动生成不冲突副本名称）
 * @param existingAssetId - 本地已记录的原导入规则 ID（如有）
 * @returns 安全可写入的 `RuleFileId`
 * @throws {Error} 当目标非法或 `save-as-new` 存在覆盖冲突时抛出异常
 */
async function resolveSafeRuleImportTarget(
  deps: ImportCommunityShareDeps,
  request: ImportCommunityShareRequest,
  mode: ImportCommunityShareMode,
  title: string,
  existingAssetId: string | undefined,
): Promise<RuleFileId> {
  const explicitTarget = request.ruleTargetId ?? request.targetAssetId;

  if (mode === "save-as-new") {
    if (explicitTarget === undefined) {
      if (deps.createDistinctRule !== undefined) {
        return deps.createDistinctRule(title);
      }
      throw new Error(
        "save-as-new requires a distinct ruleTargetId or automatic rule creation support",
      );
    }
    if (!isRuleFileId(explicitTarget)) {
      throw new Error(`Invalid ruleTargetId: ${explicitTarget}`);
    }
    if (existingAssetId !== undefined && explicitTarget === existingAssetId) {
      throw new Error(
        "Refusing to overwrite previously imported rule in save-as-new mode; omit ruleTargetId to create a copy or choose a different ruleTargetId",
      );
    }
    if (deps.readRule !== undefined) {
      const existingContent = await readExistingRuleState(
        deps.readRule,
        explicitTarget,
      );
      if (existingContent !== null && isRuleStatePopulated(existingContent)) {
        throw new Error(
          `Refusing to overwrite existing rule '${explicitTarget}' in save-as-new mode; choose an empty target or omit ruleTargetId to create a new copy`,
        );
      }
    }
    return explicitTarget;
  }

  if (mode === "update") {
    if (!existingAssetId || !isRuleFileId(existingAssetId)) {
      throw new Error(
        "Cannot update rule: no valid community import record exists for this share; import or save as new instead",
      );
    }
    const updateTarget = explicitTarget ?? existingAssetId;
    if (!isRuleFileId(updateTarget) || updateTarget !== existingAssetId) {
      throw new Error(
        `Refusing to update rule '${updateTarget}': target does not match previously imported rule '${existingAssetId}'`,
      );
    }
    if (deps.readRule !== undefined) {
      const existingContent = await readExistingRuleState(
        deps.readRule,
        updateTarget,
      );
      if (existingContent?.syncStatus === "out-of-sync") {
        throw new Error(
          `Refusing to overwrite rule '${updateTarget}': external file has unsynced local changes; resolve the conflict in Rules first or save as a new copy`,
        );
      }
    }
    if (request.confirmRuleOverwrite !== true) {
      throw new Error(
        `Refusing to update rule '${updateTarget}' without explicit overwrite confirmation; confirm overwrite or save as a new copy`,
      );
    }
    return updateTarget;
  }

  if (explicitTarget !== undefined) {
    if (!isRuleFileId(explicitTarget)) {
      throw new Error(`Invalid ruleTargetId: ${explicitTarget}`);
    }
    if (deps.readRule !== undefined) {
      const existingContent = await readExistingRuleState(
        deps.readRule,
        explicitTarget,
      );
      if (existingContent !== null) {
        if (existingContent.syncStatus === "out-of-sync") {
          throw new Error(
            `Refusing to overwrite rule '${explicitTarget}': external file has unsynced local changes; resolve the conflict in Rules first or create a new rule file`,
          );
        }
        if (
          isRuleStatePopulated(existingContent) &&
          request.confirmRuleOverwrite !== true
        ) {
          throw new Error(
            `Refusing to overwrite existing rule '${explicitTarget}' without explicit confirmation; confirm overwrite or omit ruleTargetId to create a new rule file`,
          );
        }
      }
    }
    return explicitTarget;
  }
  if (deps.createDistinctRule !== undefined) {
    return deps.createDistinctRule(title);
  }
  throw new Error("Valid ruleTargetId is required to import community Rules");
}

/**
 * 为社区分享导入的 MCP 服务分配不与现有本地服务冲突的 `name` 与 `displayName`。
 * 严格遵循 `sanitizeMcpServerName` 规范化规则，冲突时自动顺延 `<name>-copy`、`<name>-copy-2`...
 *
 * @param mcpLibrary - 本地 MCP 服务库实例
 * @param rawName - 远端载荷中的原始 MCP 名称
 * @param rawDisplayName - 远端分享标题
 * @param excludeServerId - 更新模式下需要排除的自身服务 ID
 * @returns 不冲突的 `{ name, displayName }`
 * @throws {Error} 当读取本地 MCP 列表失败时透传底层异常
 */
function resolveDistinctMcpImportIdentity(
  mcpLibrary: CoreMcpLibraryService,
  rawName: string,
  rawDisplayName: string,
  excludeServerId?: string,
): { name: string; displayName: string } {
  const existingServers = mcpLibrary.read().servers;
  const occupiedNames = new Set<string>();
  let currentServerName: string | null = null;
  let currentServerDisplayName: string | null = null;

  for (const server of existingServers) {
    if (excludeServerId !== undefined && server.id === excludeServerId) {
      currentServerName = server.name;
      currentServerDisplayName = server.displayName;
      continue;
    }
    const lowerName = server.name.trim().toLowerCase();
    if (lowerName.length > 0) {
      occupiedNames.add(lowerName);
    }
    occupiedNames.add(sanitizeMcpServerName(server.name));
  }

  const baseName = sanitizeMcpServerName(rawName || rawDisplayName || "mcp-server");
  const trimmedDisplay = rawDisplayName.trim();
  let baseDisplayName = baseName;
  if (trimmedDisplay.length > 0) {
    baseDisplayName = trimmedDisplay;
  }

  if (!occupiedNames.has(baseName)) {
    return {
      name: baseName,
      displayName: baseDisplayName,
    };
  }

  if (
    excludeServerId !== undefined &&
    currentServerName !== null &&
    !occupiedNames.has(sanitizeMcpServerName(currentServerName))
  ) {
    let preservedDisplay = baseDisplayName;
    if (
      typeof currentServerDisplayName === "string" &&
      currentServerDisplayName.trim().length > 0
    ) {
      preservedDisplay = currentServerDisplayName.trim();
    }
    return {
      name: currentServerName,
      displayName: preservedDisplay,
    };
  }

  for (let attempt = 1; attempt <= 10_000; attempt += 1) {
    let candidateName = `${baseName}-copy`;
    let candidateDisplayName = `${baseDisplayName} (副本)`;
    if (attempt > 1) {
      candidateName = `${baseName}-copy-${attempt}`;
      candidateDisplayName = `${baseDisplayName} (副本 ${attempt})`;
    }
    if (!occupiedNames.has(candidateName)) {
      return {
        name: candidateName,
        displayName: candidateDisplayName,
      };
    }
  }

  const randomSuffix = crypto.randomUUID().slice(0, 8);
  return {
    name: `${baseName}-copy-${randomSuffix}`,
    displayName: `${baseDisplayName} (副本 ${randomSuffix})`,
  };
}

/**
 * 将远端预览中的 `existingImport` 与本地真实资产库对齐：
 * - MCP：仅当原导入记录对应的本地 ID 仍存在且 `source` 为该社区分享来源（`type === "market"` 且匹配 `community-share:<shareId>`）时才保留 `existingImport`，否则清空，避免误导更新或覆盖同名手动配置；
 * - Prompt：若本地导入记录已失效或缺失，额外兼容匹配从 Prompt 商店收藏写入的 `prompthub-store:community-<shareId>@<version>` 与 `community-share:prompt:<shareId>`，实现商店收藏与短链导入双向去重对称。
 *
 * @param preview - 远端预览快照
 * @param deps - 本地 PromptDB 与 MCP 资产库依赖
 * @returns 已与本地资产库状态核对一致的预览快照
 * @throws {Error} 本函数不主动抛出异常
 */
export function reconcilePreviewExistingImport(
  preview: CommunityShareRemotePreview,
  deps: Pick<ImportCommunityShareDeps, "promptDB" | "mcpLibrary">,
): CommunityShareRemotePreview {
  if (preview.kind === "mcp") {
    const existing = preview.existingImport;
    if (existing === undefined) {
      return preview;
    }
    const expectedSourceId = `community-share:${preview.shareId}`;
    const matchedServer = deps.mcpLibrary
      .read()
      .servers.find(
        (server) =>
          server.id === existing.assetId &&
          server.source.type === "market" &&
          server.source.id === expectedSourceId,
      );
    if (matchedServer !== undefined) {
      return preview;
    }
    return {
      ...preview,
      existingImport: undefined,
    };
  }

  if (preview.kind === "prompt") {
    const existing = preview.existingImport;
    if (
      existing !== undefined &&
      deps.promptDB.getById(existing.assetId) !== null
    ) {
      return preview;
    }

    const expectedStoreId = `community-${preview.shareId}`;
    const expectedDeepLinkSource = `community-share:prompt:${preview.shareId}`;
    for (const meta of deps.promptDB.getAllMeta()) {
      const parsedStoreRef = parsePromptStoreSourceRef(meta.source);
      if (parsedStoreRef !== null && parsedStoreRef.id === expectedStoreId) {
        const parsedVersion = Number.parseInt(parsedStoreRef.version, 10);
        const importedVersion =
          Number.isInteger(parsedVersion) && parsedVersion >= 1
            ? parsedVersion
            : 1;
        return {
          ...preview,
          existingImport: {
            assetId: meta.id,
            importedVersion,
            hasUpdate: preview.version > importedVersion,
          },
        };
      }
      if (meta.source === expectedDeepLinkSource) {
        const fallbackVersion = existing?.importedVersion ?? 1;
        return {
          ...preview,
          existingImport: {
            assetId: meta.id,
            importedVersion: fallbackVersion,
            hasUpdate: preview.version > fallbackVersion,
          },
        };
      }
    }

    if (existing !== undefined) {
      return {
        ...preview,
        existingImport: undefined,
      };
    }
  }

  return preview;
}

/**
 * 异步核对 `kind === "rule"` 的既有导入绑定：若原导入规则已从本地 Rules 工作区移除，则清空过期记录，避免误导更新。
 *
 * @param preview - 已同步核对的远端预览快照
 * @param listRules - 可选本地规则列表查询
 * @returns 核对后的预览快照
 * @throws {Error} 本函数不主动抛出异常
 */
export async function reconcileRulePreviewExistingImport(
  preview: CommunityShareRemotePreview,
  listRules?: () => Promise<Array<{ id: RuleFileId; exists?: boolean }>>,
): Promise<CommunityShareRemotePreview> {
  if (
    preview.kind !== "rule" ||
    preview.existingImport === undefined ||
    listRules === undefined
  ) {
    return preview;
  }
  try {
    const localRules = await listRules();
    const matched = localRules.find(
      (entry) => entry.id === preview.existingImport?.assetId,
    );
    if (matched !== undefined) {
      return preview;
    }
    return {
      ...preview,
      existingImport: undefined,
    };
  } catch {
    return preview;
  }
}

/**
 * 在主进程写入 MCP 更新前执行强制身份与来源校验：
 * 1. 必须存在指向该社区分享的原导入记录；
 * 2. 若调用方显式指定了 `targetAssetId`，必须与原导入记录 ID 完全一致；
 * 3. 该本地 ID 必须在 `mcpLibrary` 中真实存在，且 `source` 为 `type === "market"` 且 `id === "community-share:<shareId>"`。
 * 任一条件不符即强制拒绝覆盖，保护同名手动配置或其他来源服务。
 *
 * @param deps - 导入依赖
 * @param preview - 经本地核对的远端预览
 * @param requestedTargetAssetId - 请求方传入的目标本地服务 ID（可选）
 * @returns 通过全部校验的可更新本地 MCP ID
 * @throws {Error} 当记录缺失、目标 ID 不匹配、本地服务已删除或来源不符时抛出明确错误
 */
function resolveVerifiedMcpUpdateTargetId(
  deps: ImportCommunityShareDeps,
  preview: CommunityShareRemotePreview,
  requestedTargetAssetId: string | undefined,
): string {
  const expectedSourceId = `community-share:${preview.shareId}`;
  const recordedImportAssetId = preview.existingImport?.assetId;
  if (!recordedImportAssetId) {
    throw new Error(
      "Cannot update MCP server: no valid community import record exists for this share; install or save as new instead",
    );
  }
  if (
    requestedTargetAssetId !== undefined &&
    requestedTargetAssetId !== recordedImportAssetId
  ) {
    throw new Error(
      `Refusing to update MCP server '${requestedTargetAssetId}': target ID does not match recorded community import '${recordedImportAssetId}'; install or save as new instead`,
    );
  }
  const existingServer = deps.mcpLibrary
    .read()
    .servers.find((server) => server.id === recordedImportAssetId);
  if (existingServer === undefined) {
    throw new Error(
      `Cannot update MCP server '${recordedImportAssetId}': previously imported server no longer exists locally; install or save as new instead`,
    );
  }
  if (
    existingServer.source.type !== "market" ||
    existingServer.source.id !== expectedSourceId
  ) {
    throw new Error(
      `Refusing to update MCP server '${recordedImportAssetId}': local server source does not match community share '${expectedSourceId}'; install or save as new instead`,
    );
  }
  return existingServer.id;
}

/**
 * 将经过安全预检的远端社区分享导入或更新到本地 Prompt / Rules / MCP 资产库。
 * 绝不静默覆盖重复条目：已导入同 `(kind, shareId)` 且未指定 `mode` 时明确抛错。
 *
 * @param deps - 本地数据库与远端客户端依赖
 * @param request - 导入模式、目标位置与 MCP 本机环境变量值
 * @returns 导入后的本地资产 ID、版本号与已保存媒体文件名
 * @throws {Error} 当远端内容未通过安全预检、缺少必填 MCP 凭据或重复导入未指明模式时抛出异常
 */
export async function executeImportCommunityShare(
  deps: ImportCommunityShareDeps,
  request: ImportCommunityShareRequest,
): Promise<ImportCommunityShareResult> {
  const rawPreview = await deps.client.fetchSharePreview(
    request.kind,
    request.shareId,
  );
  const preview = await reconcileRulePreviewExistingImport(
    reconcilePreviewExistingImport(rawPreview, deps),
    deps.listRules,
  );
  if (preview.blocked) {
    throw new Error("Remote share failed local security checks");
  }

  let mode: ImportCommunityShareMode = "create";
  if (request.mode !== undefined) {
    mode = request.mode;
  } else if (preview.existingImport !== undefined) {
    throw new Error(
      "This share is already imported; choose 'update' or 'save-as-new' explicitly",
    );
  }

  let savedMediaFiles: string[] = [];
  let importedAssetId = "";

  if (preview.payload.kind === "prompt") {
    savedMediaFiles = await downloadVerifiedRemoteImages(
      preview,
      deps.resolveImagesDir(),
      deps.fetchFn,
      deps.resolveEdgeBaseUrl(),
    );
    let optionalImages: string[] | undefined;
    if (savedMediaFiles.length > 0) {
      optionalImages = savedMediaFiles;
    }
    const mappedVars: Variable[] = (preview.payload.variables ?? []).map(
      (item) => ({
        name: item.name,
        type: item.type ?? "text",
        label: item.description,
        defaultValue: item.defaultValue,
        options: item.options,
        required: item.required === true,
      }),
    );
    if (mode === "update") {
      const targetId = request.targetAssetId ?? preview.existingImport?.assetId;
      if (!targetId) {
        throw new Error("targetAssetId is required when updating a prompt");
      }

      let beforeMedia: PromptMediaFileSet | null = null;
      if (
        optionalImages !== undefined &&
        typeof deps.promptDB.getById === "function"
      ) {
        beforeMedia = extractPromptMediaReferences(
          deps.promptDB.getById(targetId),
        );
      }

      const updated = deps.promptDB.update(targetId, {
        title: preview.title,
        description: preview.description,
        promptType: preview.payload.promptType,
        systemPrompt: preview.payload.systemPrompt ?? null,
        userPrompt: preview.payload.content,
        variables: mappedVars,
        tags: preview.payload.tags,
        images: optionalImages,
      });
      if (updated === null) {
        throw new Error(`Target prompt not found: ${targetId}`);
      }

      if (beforeMedia !== null && deps.reclaimPromptMedia) {
        const candidates = computeUnboundPromptMediaCandidates(
          beforeMedia,
          extractPromptMediaReferences(updated),
        );
        if (hasPromptMediaCandidates(candidates)) {
          await deps.reclaimPromptMedia(candidates);
        }
      }

      importedAssetId = updated.id;
    } else {
      const created = deps.promptDB.create({
        title: preview.title,
        description: preview.description,
        promptType: preview.payload.promptType,
        systemPrompt: preview.payload.systemPrompt ?? undefined,
        userPrompt: preview.payload.content,
        variables: mappedVars,
        tags: preview.payload.tags,
        folderId: request.folderId ?? null,
        images: optionalImages,
        source: `community-share:prompt:${preview.shareId}`,
      });
      importedAssetId = created.id;
    }
  } else if (preview.payload.kind === "rule") {
    const targetRuleId = await resolveSafeRuleImportTarget(
      deps,
      request,
      mode,
      preview.title,
      preview.existingImport?.assetId,
    );
    await deps.saveRule(targetRuleId, preview.payload.content, {
      rejectOutOfSync: true,
    });
    importedAssetId = targetRuleId;
  } else {
    const envValues: Record<string, string> = {};
    const headerValues: Record<string, string> = {};
    for (const spec of preview.payload.inputSpecs) {
      if (spec.target === "env") {
        const supplied = request.mcpEnvValues?.[spec.key];
        if (spec.required && (!supplied || supplied.trim().length === 0)) {
          throw new Error(`Missing required MCP env value: ${spec.key}`);
        }
        if (supplied !== undefined && supplied.length > 0) {
          envValues[spec.key] = supplied;
        }
      } else {
        const supplied = request.mcpHeaderValues?.[spec.key];
        if (spec.required && (!supplied || supplied.trim().length === 0)) {
          throw new Error(`Missing required MCP header value: ${spec.key}`);
        }
        if (supplied !== undefined && supplied.length > 0) {
          headerValues[spec.key] = supplied;
        }
      }
    }
    let targetUpdateId: string | undefined;
    if (mode === "update") {
      targetUpdateId = resolveVerifiedMcpUpdateTargetId(
        deps,
        preview,
        request.targetAssetId,
      );
    }
    const distinctIdentity = resolveDistinctMcpImportIdentity(
      deps.mcpLibrary,
      preview.payload.name,
      preview.title,
      targetUpdateId,
    );
    const draft: McpServerDraft = {
      name: distinctIdentity.name,
      displayName: distinctIdentity.displayName,
      description: preview.description,
      transport: fromShareMcpTransport(preview.payload.transport),
      command: preview.payload.command,
      args: preview.payload.args,
      url: preview.payload.url,
      tags: preview.payload.tags,
      enabled: true,
      source: {
        type: "market",
        id: `community-share:${preview.shareId}`,
        label: "Community Share",
        url: preview.shareUrl,
      },
    };
    if (Object.keys(envValues).length > 0) {
      draft.env = envValues;
    }
    if (Object.keys(headerValues).length > 0) {
      draft.headers = headerValues;
    }
    if (mode === "update" && targetUpdateId !== undefined) {
      const updated = deps.mcpLibrary.updateServer(targetUpdateId, draft);
      importedAssetId = updated.id;
    } else {
      const created = deps.mcpLibrary.createServer(draft);
      importedAssetId = created.id;
    }
  }

  deps.localStore.upsertImportedSource({
    shareId: preview.shareId,
    kind: preview.kind,
    assetId: importedAssetId,
    importedVersion: preview.version,
    importedAt: new Date().toISOString(),
  });

  return {
    kind: preview.kind,
    shareId: preview.shareId,
    assetId: importedAssetId,
    version: preview.version,
    mode,
    savedMediaFiles,
  };
}
