import { useCallback, useEffect, useRef, useState } from "react";
import type {
  CrossDeviceMigrationApi,
  CrossDeviceMigrationDiagnostic,
  CrossDeviceMigrationRepairErrorCode,
  CrossDeviceMigrationRepairResult,
} from "@prompthub/shared/types/cross-device-migration";

/** 跨机目录直搬界面状态机阶段。 */
export type CrossDeviceMigrationPhase =
  | "idle"
  | "checking"
  | "ready"
  | "repairing"
  | "repaired"
  | "restarting"
  | "error";

/** 跨机目录直搬恢复 Hook 入参。 */
export interface UseCrossDeviceMigrationRecoveryOptions {
  /** 可选注入的跨机迁移 API（默认读取桌面端 `window.api?.crossDeviceMigration`）。 */
  api?: CrossDeviceMigrationApi | null;
  /** 是否在挂载时自动触发一次只读诊断。 */
  autoRun: boolean;
}

/** 跨机目录直搬恢复 Hook 返回状态与操作。 */
export interface CrossDeviceMigrationRecoveryState {
  available: boolean;
  phase: CrossDeviceMigrationPhase;
  diagnostic: CrossDeviceMigrationDiagnostic | null;
  repairResult: CrossDeviceMigrationRepairResult | null;
  diagnoseFailed: boolean;
  repairErrorCode: CrossDeviceMigrationRepairErrorCode | null;
  restartFailed: boolean;
  isBusy: boolean;
  runDiagnose: () => Promise<void>;
  runRepair: () => Promise<void>;
  runRestart: () => Promise<void>;
}

/**
 * 安全解析当前运行环境是否提供跨机目录直搬 Preload API，兼容 Web 端与测试环境。
 *
 * @param overrideApi - 外部显式注入的 API 实例
 * @returns 可用 API 实例或 `null`
 * @throws {never} 本函数不主动抛出异常
 */
function resolveCrossDeviceMigrationApi(
  overrideApi?: CrossDeviceMigrationApi | null,
): CrossDeviceMigrationApi | null {
  if (overrideApi !== undefined) {
    return overrideApi;
  }

  if (typeof window === "undefined") {
    return null;
  }

  const candidate = window.api?.crossDeviceMigration;
  if (
    candidate &&
    typeof candidate.diagnose === "function" &&
    typeof candidate.repair === "function" &&
    typeof candidate.restart === "function"
  ) {
    return candidate;
  }

  return null;
}

/**
 * 判断重启调用是否显式返回了失败响应结构，避免静默忽略结构化失败结果。
 *
 * @param value - `api.restart()` 的返回值
 * @returns 若返回对象且 `success === false` 则返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
function isRestartFailurePayload(value: unknown): boolean {
  return (
    value !== null &&
    typeof value === "object" &&
    "success" in value &&
    value.success === false
  );
}

/**
 * 管理启动错误页跨机目录直搬的只读诊断、一键受控自愈与重启状态流转。
 * 内置请求序号防竞态、挂载态保护与防连点锁，确保不会并发触发多次修复或写入卸载组件。
 *
 * @param options - API 注入与自动诊断配置
 * @returns 供展示组件使用的状态与异步动作
 * @throws {never} 所有 IPC 异常均收敛至受控错误态，不向上抛未捕获异常
 */
export function useCrossDeviceMigrationRecovery(
  options: UseCrossDeviceMigrationRecoveryOptions,
): CrossDeviceMigrationRecoveryState {
  const api = resolveCrossDeviceMigrationApi(options.api);
  const available = api !== null;

  const [phase, setPhase] = useState<CrossDeviceMigrationPhase>("idle");
  const [diagnostic, setDiagnostic] =
    useState<CrossDeviceMigrationDiagnostic | null>(null);
  const [repairResult, setRepairResult] =
    useState<CrossDeviceMigrationRepairResult | null>(null);
  const [diagnoseFailed, setDiagnoseFailed] = useState(false);
  const [repairErrorCode, setRepairErrorCode] =
    useState<CrossDeviceMigrationRepairErrorCode | null>(null);
  const [restartFailed, setRestartFailed] = useState(false);

  const mountedRef = useRef(true);
  const requestIdRef = useRef(0);
  const actionInFlightRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const runDiagnose = useCallback(async (): Promise<void> => {
    if (!api || actionInFlightRef.current) {
      return;
    }

    actionInFlightRef.current = true;
    requestIdRef.current += 1;
    const currentRequestId = requestIdRef.current;

    setPhase("checking");
    setDiagnoseFailed(false);
    setRepairErrorCode(null);
    setRestartFailed(false);

    try {
      const response = await api.diagnose();
      if (!mountedRef.current || requestIdRef.current !== currentRequestId) {
        return;
      }

      if (response.success) {
        setDiagnostic(response.diagnostic);
        setPhase("ready");
        return;
      }

      setDiagnostic(null);
      setDiagnoseFailed(true);
      setPhase("error");
    } catch {
      if (!mountedRef.current || requestIdRef.current !== currentRequestId) {
        return;
      }

      setDiagnostic(null);
      setDiagnoseFailed(true);
      setPhase("error");
    } finally {
      if (requestIdRef.current === currentRequestId) {
        actionInFlightRef.current = false;
      }
    }
  }, [api]);

  const runRepair = useCallback(async (): Promise<void> => {
    if (!api || actionInFlightRef.current) {
      return;
    }

    actionInFlightRef.current = true;
    setPhase("repairing");
    setRepairErrorCode(null);
    setRestartFailed(false);

    try {
      const result = await api.repair();
      if (!mountedRef.current) {
        return;
      }

      const repairedAndNeedsRestart = result.repaired && result.needsRestart;
      // 即使正常模式下修复后进程内重绑失败（success: false），只要数据已提交修复且要求重启，
      // 必须保留修复结果卡与「立即重启」入口，避免误丢结果并隐藏面板。
      if (result.success || repairedAndNeedsRestart) {
        setRepairResult(result);
        if (result.diagnosticAfter) {
          setDiagnostic(result.diagnosticAfter);
        }
        setPhase("repaired");
        return;
      }

      if (result.diagnosticAfter) {
        setDiagnostic(result.diagnosticAfter);
      }

      if (result.errorCode) {
        setRepairErrorCode(result.errorCode);
      } else {
        setRepairErrorCode("REPAIR_FAILED");
      }
      setPhase("ready");
    } catch {
      if (!mountedRef.current) {
        return;
      }

      setRepairErrorCode("REPAIR_FAILED");
      setPhase("ready");
    } finally {
      actionInFlightRef.current = false;
    }
  }, [api]);

  const runRestart = useCallback(async (): Promise<void> => {
    if (!api || actionInFlightRef.current) {
      return;
    }

    actionInFlightRef.current = true;
    setPhase("restarting");
    setRestartFailed(false);

    try {
      const restartResponse: unknown = await api.restart();
      if (!mountedRef.current) {
        return;
      }

      if (isRestartFailurePayload(restartResponse)) {
        setRestartFailed(true);
        if (repairResult) {
          setPhase("repaired");
        } else {
          setPhase("ready");
        }
      }
    } catch {
      if (!mountedRef.current) {
        return;
      }

      setRestartFailed(true);
      if (repairResult) {
        setPhase("repaired");
      } else {
        setPhase("ready");
      }
    } finally {
      actionInFlightRef.current = false;
    }
  }, [api, repairResult]);

  useEffect(() => {
    if (!options.autoRun || !api) {
      return;
    }

    void runDiagnose();
  }, [api, options.autoRun, runDiagnose]);

  const isBusy =
    phase === "checking" || phase === "repairing" || phase === "restarting";

  return {
    available,
    phase,
    diagnostic,
    repairResult,
    diagnoseFailed,
    repairErrorCode,
    restartFailed,
    isBusy,
    runDiagnose,
    runRepair,
    runRestart,
  };
}
