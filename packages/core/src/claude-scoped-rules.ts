import type { CustomRuleFileId, RuleRecord } from "@prompthub/shared/types";

import {
  CLAUDE_SCOPED_RULE_ID_PREFIX,
  discoverScopedRules,
  scopedRuleRelativePath,
  scopedRuleTarget,
  scopedRuleTemplate,
} from "./scoped-rules-registry";
import type {
  ExtraGlobalRuleTemplate,
  RulesWorkspaceServiceDeps,
} from "./rules-workspace-support";

/**
 * 提取 Claude 用户级作用域规则（`custom:claude-rule:<base64url>`）对应的相对路径。
 * 保留既有导出契约，内部委托给统一的多平台作用域规则注册表。
 *
 * @param id - 规则 ID
 * @returns POSIX 相对路径；非 Claude 作用域规则返回 `null`
 * @throws {Error} 当 ID 前缀匹配但编码或路径非法时抛出异常
 */
export function claudeScopedRuleRelativePath(id: string): string | null {
  if (!id.startsWith(CLAUDE_SCOPED_RULE_ID_PREFIX)) {
    return null;
  }
  return scopedRuleRelativePath(id);
}

/**
 * 解析并安全校验 Claude 用户级作用域规则的外部目标文件路径。
 *
 * @param id - 规则 ID
 * @param deps - 规则工作区依赖
 * @returns 目标文件绝对路径；非 Claude 作用域规则返回 `null`
 * @throws {Error} 当 ID 非法、平台缺失或路径经由符号链接逃逸目录时抛出异常
 */
export function claudeScopedRuleTarget(
  id: string,
  deps: RulesWorkspaceServiceDeps,
): string | null {
  if (!id.startsWith(CLAUDE_SCOPED_RULE_ID_PREFIX)) {
    return null;
  }
  return scopedRuleTarget(id, deps);
}

/**
 * 为 Claude 用户级作用域规则构造全局模板描述符。
 *
 * @param id - 自定义规则 ID
 * @returns 模板对象；非 Claude 作用域规则返回 `null`
 * @throws {Error} 当 ID 非法或平台缺失时抛出异常
 */
export function claudeScopedRuleTemplate(
  id: CustomRuleFileId,
): ExtraGlobalRuleTemplate | null {
  if (!id.startsWith(CLAUDE_SCOPED_RULE_ID_PREFIX)) {
    return null;
  }
  return scopedRuleTemplate(id);
}

/**
 * 只读发现 `~/.claude/rules/**\/*.md` 下的用户级作用域规则并合并保留已有数据库记录。
 *
 * @param deps - 规则工作区依赖
 * @param records - 当前数据库中的规则记录快照
 * @returns Claude 作用域规则模板列表
 * @throws {Error} 当既有数据库记录包含非法 Claude 作用域 ID 时抛出异常
 */
export function discoverClaudeScopedRules(
  deps: RulesWorkspaceServiceDeps,
  records: RuleRecord[],
): ExtraGlobalRuleTemplate[] {
  return discoverScopedRules(deps, records, "claude");
}
