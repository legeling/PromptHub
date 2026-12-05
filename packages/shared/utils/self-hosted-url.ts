const API_PATH_SUFFIX_PATTERN = /^(.*)\/api(?:\/.*)?$/;

export function normalizePromptHubWebBaseUrl(url: string): string {
  const trimmed = url.trim().replace(/\/+$/, "");
  if (!trimmed) {
    return trimmed;
  }

  try {
    const parsed = new URL(trimmed);
    parsed.hash = "";
    parsed.search = "";

    const pathname = parsed.pathname.replace(/\/+$/, "");
    const apiPathMatch = pathname.match(API_PATH_SUFFIX_PATTERN);
    parsed.pathname = apiPathMatch ? apiPathMatch[1] || "/" : pathname || "/";

    return parsed.toString().replace(/\/+$/, "");
  } catch {
    return trimmed.replace(/\/api(?:\/.*)?$/, "");
  }
}
