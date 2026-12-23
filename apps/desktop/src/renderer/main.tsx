import React from "react";
import ReactDOM from "react-dom/client";
import { RendererErrorBoundary } from "./components/app/RendererErrorBoundary";
import {
  resolveStartupRecoveryMode,
  STARTUP_RECOVERY_MODE_CROSS_DEVICE,
  STARTUP_RECOVERY_MODE_PROMPT_WORKSPACE,
} from "./components/app/cross-device-migration-model";
import { ToastProvider } from "./components/ui/Toast";
import { isQuickPickerWindowSearch } from "./components/quick-picker/quick-picker-utils";
import "./styles/globals.css";
import { i18nReady } from "./i18n";

const App = React.lazy(() => import("./App"));
const QuickPickerApp = React.lazy(
  () => import("./components/quick-picker/QuickPickerApp"),
);
const PromptWorkspaceRecovery = React.lazy(
  () => import("./components/app/PromptWorkspaceRecovery"),
);
const CrossDeviceStartupRecovery = React.lazy(
  () => import("./components/app/CrossDeviceStartupRecovery"),
);

const isQuickPickerWindow = isQuickPickerWindowSearch(window.location.search);
const startupRecoveryMode = resolveStartupRecoveryMode(window.location.search);
const isStartupRecovery = !isQuickPickerWindow && startupRecoveryMode !== null;

if (isStartupRecovery) {
  document.documentElement.classList.toggle(
    "dark",
    window.matchMedia("(prefers-color-scheme: dark)").matches,
  );
}

const root = ReactDOM.createRoot(document.getElementById("root")!);

let e2eBackupReady: Promise<void> = Promise.resolve();
if (!isQuickPickerWindow && !isStartupRecovery && window.electron?.e2e) {
  e2eBackupReady = import("./services/database-backup").then(
    ({ exportDatabase, restoreFromBackup }) => {
      window.__PROMPTHUB_E2E_BACKUP__ = {
        exportDatabase,
        restoreFromBackup,
      };
    },
  );
}

/**
 * 渲染顶层错误边界包裹的根视图。
 *
 * @param children - 根内容节点
 * @throws {never} 本函数不主动抛出异常
 */
function renderRenderer(children: React.ReactNode): void {
  root.render(
    <React.StrictMode>
      <RendererErrorBoundary>{children}</RendererErrorBoundary>
    </React.StrictMode>,
  );
}

/**
 * 根据主进程传递的启动恢复模式决定渲染的顶层页面组件。
 *
 * @returns 启动恢复页或主应用入口
 * @throws {never} 本函数不主动抛出异常
 */
function resolveRootView(): React.ReactElement {
  if (isQuickPickerWindow) {
    return <QuickPickerApp />;
  }

  if (startupRecoveryMode === STARTUP_RECOVERY_MODE_PROMPT_WORKSPACE) {
    return <PromptWorkspaceRecovery />;
  }

  if (startupRecoveryMode === STARTUP_RECOVERY_MODE_CROSS_DEVICE) {
    return <CrossDeviceStartupRecovery />;
  }

  return <App />;
}

/**
 * 将渲染进程引导阶段的异常抛给顶层错误边界兜底展示。
 *
 * @param props - 启动失败异常对象
 * @throws {Error} 始终抛出标准化 Error 对象交由错误边界捕获
 */
function RendererBootstrapFailure({ error }: { error: unknown }): never {
  if (error instanceof Error) {
    throw error;
  }

  throw new Error(String(error));
}

void Promise.all([i18nReady, e2eBackupReady])
  .then(() => {
    renderRenderer(
      <ToastProvider>
        <React.Suspense
          fallback={<div className="h-screen bg-background" aria-busy="true" />}
        >
          {resolveRootView()}
        </React.Suspense>
      </ToastProvider>,
    );
  })
  .catch((error: unknown) => {
    renderRenderer(<RendererBootstrapFailure error={error} />);
  });
