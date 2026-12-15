export type CliInstallMethod = "pnpm" | "npm";

export type CliInstallSourceOrigin =
  | "r2-mirror"
  | "github-latest-redirect"
  | "github-releases-api"
  | "bundled-fallback";

export type CliReleaseLookupWarningCode =
  | "rate-limited"
  | "timeout"
  | "network"
  | "unavailable";

export interface CliStatus {
  checkedAt?: number;
  fromCache?: boolean;
  installed: boolean;
  command: string;
  version: string | null;
  packageManager: CliInstallMethod | null;
  packageManagerVersion: string | null;
  packageManagerPath?: string | null;
  packageManagerPathSource?:
    | "app-env"
    | "login-shell"
    | "windows-where"
    | "npm-prefix"
    | null;
  releaseTag: string;
  installCommand: string | null;
  manualInstallCommands: Record<CliInstallMethod, string>;
  installSource: string;
  installSourceOrigin?: CliInstallSourceOrigin;
  releaseLookupFallback?: boolean;
  releaseLookupWarningCode?: CliReleaseLookupWarningCode;
  releaseLookupWarning?: string;
  legacyCommandPath?: string | null;
  globalBinDirectory?: string | null;
  error?: string;
}

export interface CliInstallResult {
  success: boolean;
  method: CliInstallMethod;
  command: string;
  stdout?: string;
  stderr?: string;
  removedLegacyCommand?: boolean;
  error?: string;
  errorCode?: "environment" | "permission" | "timeout" | "network" | "failed";
}
