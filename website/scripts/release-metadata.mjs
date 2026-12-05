const STABLE_SEMVER_PATTERN = /^\d+\.\d+\.\d+$/;
const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const EXPECTED_SCHEMA_VERSION = 1;

/**
 * 校验并解析根目录 `release-channels.json` 内容。
 *
 * @param {string | Record<string, unknown>} rawChannels JSON 字符串或已解析对象
 * @returns {Record<string, unknown>} 结构合法的发布渠道对象
 * @throws {Error} 当 JSON 非法或缺少必需字段时抛出异常
 */
export function parseReleaseChannels(rawChannels) {
  let parsed = rawChannels;
  if (typeof rawChannels === "string") {
    try {
      parsed = JSON.parse(rawChannels);
    } catch (error) {
      let reason = String(error);
      if (error instanceof Error) {
        reason = error.message;
      }

      throw new Error(`Invalid release-channels.json: ${reason}`);
    }
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("release-channels.json must be a JSON object");
  }

  if (parsed.schemaVersion !== EXPECTED_SCHEMA_VERSION) {
    throw new Error(
      `Unsupported release-channels.json schemaVersion: ${String(parsed.schemaVersion)}`,
    );
  }

  return parsed;
}

/**
 * 从 `release-channels.json` 与 `CHANGELOG.md` 解析显式已发布的最新稳定版元数据。
 *
 * 仅认可 `stable.published === true` 且版本号为纯 SemVer 的显式稳定版，
 * 避免将 `CHANGELOG.md` 中尚未发布的准备章节误当作官网公开版本。
 *
 * @param {string} changelog 根目录 `CHANGELOG.md` 原文
 * @param {string | Record<string, unknown>} rawChannels `release-channels.json` 内容或对象
 * @returns {{ version: string, date: string, tag: string }} 最新已发布稳定版信息
 * @throws {Error} 当未声明已发布稳定版、版本号不合规或与 CHANGELOG 日期不一致时抛出异常
 */
export function findLatestStableRelease(changelog, rawChannels) {
  const channels = parseReleaseChannels(rawChannels);
  const stable = channels.stable;

  if (typeof stable !== "object" || stable === null || Array.isArray(stable)) {
    throw new Error(
      "No published stable release found in release-channels.json",
    );
  }

  if (stable.published !== true) {
    throw new Error(
      "No published stable release found in release-channels.json",
    );
  }

  if (
    typeof stable.version !== "string" ||
    !STABLE_SEMVER_PATTERN.test(stable.version)
  ) {
    throw new Error(
      `Published stable version must be plain semver: ${String(stable.version)}`,
    );
  }

  const expectedTag = `v${stable.version}`;
  if (stable.tag !== expectedTag) {
    throw new Error(
      `Published stable tag must match ${expectedTag}: ${String(stable.tag)}`,
    );
  }

  if (
    typeof stable.releasedAt !== "string" ||
    !ISO_DATE_PATTERN.test(stable.releasedAt)
  ) {
    throw new Error(
      `Published stable releasedAt must be YYYY-MM-DD: ${String(stable.releasedAt)}`,
    );
  }

  const escapedVersion = stable.version.replaceAll(".", String.raw`\.`);
  const datedHeading = changelog.match(
    new RegExp(
      String.raw`^## \[${escapedVersion}\] - (\d{4}-\d{2}-\d{2})\s*$`,
      "m",
    ),
  );

  if (!datedHeading) {
    throw new Error(
      `No dated changelog entry found for published stable ${stable.version}`,
    );
  }

  const changelogDate = datedHeading[1];
  if (changelogDate !== stable.releasedAt) {
    throw new Error(
      `Changelog date ${changelogDate} does not match release-channels.json releasedAt ${stable.releasedAt} for ${stable.version}`,
    );
  }

  return {
    version: stable.version,
    date: changelogDate,
    tag: expectedTag,
  };
}
