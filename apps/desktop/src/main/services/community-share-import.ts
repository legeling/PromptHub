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
    const draft: McpServerDraft = {
      name: preview.payload.name,
      displayName: preview.title,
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
    if (mode === "update") {
      const targetId = request.targetAssetId ?? preview.existingImport?.assetId;
      if (!targetId) {
        throw new Error("targetAssetId is required when updating an MCP server");
      }
      const updated = deps.mcpLibrary.updateServer(targetId, draft);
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
