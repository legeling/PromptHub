import type { ManagedAgentSummary } from "@prompthub/shared/types";

/** 渲染层统一展示用的 Agent 安装状态。 */
export type AgentDisplayInstallState =
  | "installed"
  | "cli-only"
  | "configured"
  | "not-detected";

/**
 * 解析 Agent 在界面中展示的安装状态：
 * 优先尊重主进程分层探测的 `installState`，未传时回退兼容旧 `status` 字段。
 *
 * @param {ManagedAgentSummary} agent Agent 摘要信息
 * @returns {AgentDisplayInstallState} 用于徽章与侧栏状态点的展示状态
 * @throws {never} 纯函数不抛出异常
 */
export function resolveAgentInstallDisplayState(
  agent: ManagedAgentSummary,
): AgentDisplayInstallState {
  if (agent.installState === "cli-only") {
    return "cli-only";
  }
  if (agent.installState === "installed") {
    return "installed";
  }
  if (agent.installState === "not-installed") {
    if (agent.status === "configured") {
      return "configured";
    }
    return "not-detected";
  }
  return agent.status;
}

/**
 * 判断 Agent 本地配置根目录是否明确不存在（未传 `rootDirExists` 时按兼容策略视为存在）。
 *
 * @param {ManagedAgentSummary} agent Agent 摘要信息
 * @returns {boolean} 配置根目录是否尚未创建
 * @throws {never} 纯函数不抛出异常
 */
export function isAgentRootDirMissing(agent: ManagedAgentSummary): boolean {
  return agent.rootDirExists === false;
}
