/** 单张原图导出请求参数（供 Electron 主进程 IPC 与 Web 端兜底下载共享）。 */
export interface ExportImageRequest {
  /** 图片来源：支持 `local-image://`、本地文件名、`local-generation-image://`、`http(s)://` 或 `data:image/*;base64,...`。 */
  source: string;
  /** 可选建议文件名（如 Prompt 标题与图片序号）；导出前会净化非法字符并按真实图片格式补齐扩展名。 */
  suggestedName?: string;
}

/** 单张原图导出结果契约：用户取消系统保存对话框时返回 `{ canceled: true }` 而非抛错。 */
export interface ExportImageResult {
  /** 用户是否在另存为对话框中取消了保存。 */
  canceled: boolean;
  /** 导出成功后的落盘路径（桌面端为绝对路径，Web 端为触发下载的文件名）。 */
  filePath?: string;
  /** 导出失败时的脱敏错误原因。 */
  error?: string;
}
