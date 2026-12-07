import crypto from "node:crypto";

import type {
  CommunityShareClient,
  CommunityShareLocalStore,
  CoreMcpLibraryService,
} from "@prompthub/core";
import { isRuleFileId } from "@prompthub/shared";
import type {
  ImportCommunityShareMode,
  ImportCommunityShareRequest,
  ImportCommunityShareResult,
  McpServerDraft,
  RuleFileId,
  Variable,
} from "@prompthub/shared/types";
import { sanitizeMcpServerName } from "@prompthub/shared/utils/mcp-config";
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
  ) => Promise<{ name: string; content: string; exists?: boolean }>;
  saveRule: (ruleId: RuleFileId, content: string) => Promise<unknown>;
  createDistinctRule?: (preferredBaseName: string) => Promise<RuleFileId>;
  resolveImagesDir: () => string;
  resolveEdgeBaseUrl: () => string;
  fetchFn: typeof fetch;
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
      let existingContent: { name: string; content: string; exists?: boolean } | null = null;
      try {
        existingContent = await deps.readRule(explicitTarget);
      } catch (error) {
        let code = "";
        if (error instanceof Error && "code" in error) {
          code = String((error as NodeJS.ErrnoException).code);
        }
        if (code !== "ENOENT") {
          throw error;
        }
      }
      if (existingContent !== null) {
        const alreadyPopulated =
          existingContent.exists === true ||
          existingContent.content.trim().length > 0;
        if (alreadyPopulated) {
          throw new Error(
            `Refusing to overwrite existing rule '${explicitTarget}' in save-as-new mode; choose an empty target or omit ruleTargetId to create a new copy`,
          );
        }
      }
    }
    return explicitTarget;
  }

  if (mode === "update") {
    const updateTarget = explicitTarget ?? existingAssetId;
    if (!updateTarget || !isRuleFileId(updateTarget)) {
      throw new Error("Valid ruleTargetId is required when updating a rule");
    }
    return updateTarget;
  }

  if (explicitTarget !== undefined) {
    if (!isRuleFileId(explicitTarget)) {
      throw new Error(`Invalid ruleTargetId: ${explicitTarget}`);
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
  const preview = await deps.client.fetchSharePreview(
    request.kind,
    request.shareId,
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
    await deps.saveRule(targetRuleId, preview.payload.content);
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
      targetUpdateId = request.targetAssetId ?? preview.existingImport?.assetId;
      if (!targetUpdateId) {
        throw new Error("targetAssetId is required when updating an MCP server");
      }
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
