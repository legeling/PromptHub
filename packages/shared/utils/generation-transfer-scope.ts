import { sha256HexSync } from "./mcp-entry-sha256";
import { normalizePromptHubWebBaseUrl } from "./self-hosted-url";

export type GenerationTransferProvider = "webdav" | "s3" | "self-hosted";
export type GenerationTransferApprovals = Partial<
  Record<GenerationTransferProvider, string>
>;

interface DestinationSettings {
  webdavUrl?: unknown;
  webdavUsername?: unknown;
  selfHostedSyncUrl?: unknown;
  selfHostedSyncUsername?: unknown;
  s3Endpoint?: unknown;
  s3Bucket?: unknown;
  s3Region?: unknown;
  s3BackupPrefix?: unknown;
  s3AccessKeyId?: unknown;
  generationTransferApprovals?: unknown;
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export function generationTransferTarget(
  provider: GenerationTransferProvider,
  settings: DestinationSettings,
) {
  const raw =
    provider === "webdav"
      ? settings.webdavUrl
      : provider === "s3"
        ? settings.s3Endpoint
        : settings.selfHostedSyncUrl;
  let url: URL;
  try {
    url = new URL(text(raw));
  } catch {
    return null;
  }
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    (provider !== "self-hosted" && (url.search || url.hash))
  )
    return null;

  const endpoint =
    provider === "self-hosted"
      ? normalizePromptHubWebBaseUrl(url.toString())
      : url.toString().replace(/\/+$/u, "");
  const identity = ["generation-originals-v1", provider, endpoint];
  let label = endpoint;
  if (provider === "s3") {
    const region = text(settings.s3Region);
    const bucket = text(settings.s3Bucket);
    const accessKeyId = text(settings.s3AccessKeyId);
    if (!region.trim() || !bucket.trim() || !accessKeyId.trim()) return null;
    const prefix = text(settings.s3BackupPrefix)
      .trim()
      .replace(/^\/+|\/+$/gu, "");
    identity.push(region, bucket, prefix, accessKeyId);
    label = [endpoint, bucket, prefix].filter(Boolean).join("/");
  } else {
    const username = text(
      provider === "webdav"
        ? settings.webdavUsername
        : settings.selfHostedSyncUsername,
    );
    if (provider === "self-hosted" && !username.trim()) return null;
    identity.push(username);
    if (username) label = `${endpoint} (${username})`;
  }
  return { label, token: sha256HexSync(JSON.stringify(identity)) };
}

export function generationTransferApproved(
  provider: GenerationTransferProvider,
  settings: DestinationSettings,
): boolean {
  const target = generationTransferTarget(provider, settings);
  const approvals = settings.generationTransferApprovals;
  return (
    target !== null &&
    approvals !== null &&
    typeof approvals === "object" &&
    Object.hasOwn(approvals, provider) &&
    Reflect.get(approvals, provider) === target.token
  );
}
