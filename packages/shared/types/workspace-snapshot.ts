/** 有界传输分块大小（1 MiB），与用户工作区实际体量解耦。 */
export const WORKSPACE_SNAPSHOT_CHUNK_BYTES = 1024 * 1024;

/** 工作区快照导出的阶段枚举。 */
export type WorkspaceSnapshotProgressPhase =
  | "preflight"
  | "database"
  | "archiving"
  | "finalizing"
  | "completed"
  | "failed";

/** 工作区快照导出实时进度事件负载。 */
export interface WorkspaceSnapshotProgressEvent {
  operationId: string;
  action: "export" | "capture";
  phase: WorkspaceSnapshotProgressPhase;
  includeMedia: boolean;
  processedFiles: number;
  totalFiles: number;
  processedBytes: number;
  totalBytes: number;
  mediaFileCount: number;
  mediaBytes: number;
  currentFile?: string;
  error?: string;
  errorCode?: string;
}

/** 工作区快照 IPC 请求联合类型。 */
export type WorkspaceSnapshotRequest =
  | {
      action: "export";
      includeMedia?: boolean;
    }
  | {
      action: "capture";
      includeMedia?: boolean;
    }
  | {
      action: "read";
      sessionId: string;
      offset: number;
    }
  | {
      action: "begin-import";
      sizeBytes: number;
    }
  | {
      action: "append";
      sessionId: string;
      offset: number;
      data: string;
      sha256: string;
    }
  | {
      action: "restore";
      sessionId: string;
    }
  | {
      action: "dispose";
      sessionId: string;
    };

/** 工作区快照 IPC 响应结构（新增可选字段全部向下兼容既有调用方）。 */
export interface WorkspaceSnapshotResponse {
  success: boolean;
  error?: string;
  errorCode?: string;
  canceled?: boolean;
  filePath?: string;
  includeMedia?: boolean;
  operationId?: string;
  sessionId?: string;
  counts?: Record<string, number>;
  sizeBytes?: number;
  data?: string;
  sha256?: string;
  needsRestart?: boolean;
}
