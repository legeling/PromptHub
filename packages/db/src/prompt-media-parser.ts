/** 受管 Prompt 媒体资产分类。 */
export type PromptMediaKind = "images" | "videos";

/** 规范化后的 Prompt 本地媒体文件名集合（按分类去重，保留首次出现大小写）。 */
export interface PromptMediaFileSet {
  images: string[];
  videos: string[];
}

/** 全库仍被引用的本地媒体文件名集合（统一经 NFC 归一化并折叠小写，兼容 macOS/APFS/NTFS）。 */
export interface ReferencedPromptMediaSet {
  images: Set<string>;
  videos: Set<string>;
}

/** 含 `images` / `videos` 数组的 Prompt 或摘要对象形态。 */
export interface PromptMediaSourceLike {
  images?: readonly string[] | null;
  videos?: readonly string[] | null;
}

const MAX_MEDIA_FILE_NAME_BYTES = 240;
const CURRENT_DIR_SEGMENT = ".";
const PARENT_DIR_SEGMENT = "..";

export const LOCAL_IMAGE_PROTOCOL_PREFIX = "local-image://";
export const LOCAL_VIDEO_PROTOCOL_PREFIX = "local-video://";
export const WEB_IMAGE_API_PREFIX = "/api/media/images/";
export const WEB_VIDEO_API_PREFIX = "/api/media/videos/";
export const RELATIVE_ASSETS_IMAGES_PREFIX = "assets/images/";
export const RELATIVE_ASSETS_VIDEOS_PREFIX = "assets/videos/";

const CONTROL_CHAR_PATTERN = /[\u0000-\u001F\u007F]/u;
const EXTERNAL_OR_OTHER_SCHEME_PATTERN = /^[a-zA-Z][a-zA-Z0-9+.-]*:/u;
const EMBEDDED_IMAGE_PREFIX_PATTERN =
  /(?:local-image:\/\/|\/api\/media\/images\/|assets\/images\/)/giu;
const EMBEDDED_VIDEO_PREFIX_PATTERN =
  /(?:local-video:\/\/|\/api\/media\/videos\/|assets\/videos\/)/giu;
const EMBEDDED_IMAGE_LOWER_MARKERS = [
  LOCAL_IMAGE_PROTOCOL_PREFIX,
  WEB_IMAGE_API_PREFIX,
  RELATIVE_ASSETS_IMAGES_PREFIX,
] as const;
const EMBEDDED_VIDEO_LOWER_MARKERS = [
  LOCAL_VIDEO_PROTOCOL_PREFIX,
  WEB_VIDEO_API_PREFIX,
  RELATIVE_ASSETS_VIDEOS_PREFIX,
] as const;
const WHITESPACE_CHAR_PATTERN = /\s/u;
const HARD_LINK_STOP_CHARS = new Set([
  '"',
  "'",
  "`",
  "<",
  ">",
  "[",
  "]",
  "{",
  "}",
]);
const TRAILING_PUNCTUATION_CHARS = new Set([
  ".",
  ",",
  ";",
  ":",
  "!",
  "?",
  "。",
  "、",
  "，",
  "；",
  "：",
  "！",
  "？",
  "”",
  "’",
  "）",
  "】",
  "》",
  "」",
  "』",
  "〉",
  "〕",
  "〗",
  "〞",
  "＂",
  "＇",
]);
const INLINE_PROSE_DELIMITER_PATTERN = /[。,;，、；：！？“”‘’（）【】《》「」『』]/u;

/**
 * 创建空的本地媒体文件名集合。
 *
 * @returns 空的 `PromptMediaFileSet`
 * @throws {never} 本函数仅构造新对象，不抛出异常
 */
export function createEmptyPromptMediaFileSet(): PromptMediaFileSet {
  return {
    images: [],
    videos: [],
  };
}

/**
 * 判断候选媒体集合是否至少包含一个待评估的本地图片或视频文件名。
 *
 * @param candidates - 待检查的候选媒体集合
 * @returns 存在至少一个图片或视频候选时返回 `true`
 * @throws {never} 本函数仅做数组长度检查，不抛出异常
 */
export function hasPromptMediaCandidates(
  candidates: PromptMediaFileSet,
): boolean {
  return candidates.images.length > 0 || candidates.videos.length > 0;
}

/**
 * 去除本地媒体 URL 尾部的 `?query` 与 `#hash` 片段。
 *
 * @param rawTail - 已剥离受管前缀后的路径尾部
 * @returns 去除查询与锚点后的文件名片段
 * @throws {never} 本函数不抛出异常
 */
function stripUriQueryAndHash(rawTail: string): string {
  const queryIndex = rawTail.indexOf("?");
  const hashIndex = rawTail.indexOf("#");

  let cutIndex = rawTail.length;
  if (queryIndex >= 0 && queryIndex < cutIndex) {
    cutIndex = queryIndex;
  }
  if (hashIndex >= 0 && hashIndex < cutIndex) {
    cutIndex = hashIndex;
  }

  return rawTail.slice(0, cutIndex);
}

/**
 * 解码 URI 百分号转义；若存在畸形转义序列则保守返回原文交由白名单校验裁决。
 *
 * @param value - 原始文件名片段
 * @returns 解码后或原始字符串
 * @throws {never} 本函数捕获 `URIError` 不向外抛出
 */
function safeDecodeUriSegment(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * 校验并规范化单层受管基础文件名（拒绝目录穿越、路径分隔符、NTFS 流分隔符、控制字符与超长名称）。
 *
 * @param candidate - 剥离协议后的候选基础文件名
 * @returns 合法基础文件名；非法时返回 `null`
 * @throws {never} 本函数仅执行纯字符串与字节长度校验，不抛出异常
 */
export function validateSafeMediaBaseFileName(candidate: string): string | null {
  if (typeof candidate !== "string" || candidate.length === 0) {
    return null;
  }

  if (
    candidate === CURRENT_DIR_SEGMENT ||
    candidate === PARENT_DIR_SEGMENT ||
    candidate.includes(PARENT_DIR_SEGMENT)
  ) {
    return null;
  }

  if (
    candidate.includes("/") ||
    candidate.includes("\\") ||
    candidate.includes(":") ||
    CONTROL_CHAR_PATTERN.test(candidate)
  ) {
    return null;
  }

  if (Buffer.byteLength(candidate, "utf8") > MAX_MEDIA_FILE_NAME_BYTES) {
    return null;
  }

  return candidate;
}

/**
 * 将本地媒体文件名规范化为跨平台集合比对键（Unicode NFC 归一化 + 小写折叠）。
 *
 * 物理磁盘操作（`lstat`/`realpath`/`trashItem`/`unlink`）仍须保留原始文件名，
 * 仅在引用集合比对、去重与排除计算时使用本键，以兼容 macOS APFS/HFS+ 的 NFC/NFD 等价与大小写不敏感特性。
 *
 * @param fileName - 合法本地媒体基础文件名
 * @returns 归一化后的比对键
 * @throws {never} 本函数为纯字符串转换，不抛出异常
 */
export function normalizeMediaComparisonKey(fileName: string): string {
  return fileName.normalize("NFC").toLowerCase();
}

/**
 * 将原始媒体引用（裸文件名、`local-image://`、`local-video://` 或 `/api/media/{images,videos}/`）
 * 规范化为受管基础文件名；外部 URL 或不安全路径一律返回 `null`。
 *
 * 语义与 Desktop 渲染层（`resolveLocalImageSrc` / `resolveLocalVideoSrc`）及 Self-Hosted Web
 * 媒体校验（`normalizeMediaFileName`）保持严格一致：
 * - 裸数组值（如 `bare.png?v=1`、`plain%20space.png`）按字面基础文件名处理，不剥离 `?query`/`#hash`
 *   也不执行 `decodeURIComponent`，避免渲染层按 `encodeURIComponent(fileName)` 请求字面文件名时出现偏差；
 * - 仅命中受管协议或 API 前缀（`local-image://`、`local-video://`、`/api/media/{images,videos}/`）时，
 *   剥离 `?query`/`#hash` 并对路径段执行安全 URI 解码。
 *
 * @param rawValue - 原始媒体引用字符串
 * @param kind - 目标媒体类型（`images` 或 `videos`）
 * @returns 规范化后的安全基础文件名；非本地受管媒体或不安全时返回 `null`
 * @throws {never} 本函数为纯校验转换，不抛出异常
 */
export function normalizeLocalMediaFileName(
  rawValue: string,
  kind: PromptMediaKind,
): string | null {
  if (typeof rawValue !== "string") {
    return null;
  }

  const trimmed = rawValue.trim();
  if (trimmed.length === 0) {
    return null;
  }

  let protocolPrefix = LOCAL_IMAGE_PROTOCOL_PREFIX;
  let webApiPrefix = WEB_IMAGE_API_PREFIX;
  if (kind === "videos") {
    protocolPrefix = LOCAL_VIDEO_PROTOCOL_PREFIX;
    webApiPrefix = WEB_VIDEO_API_PREFIX;
  }

  const lowerTrimmed = trimmed.toLowerCase();
  if (lowerTrimmed.startsWith(protocolPrefix)) {
    const tail = stripUriQueryAndHash(trimmed.slice(protocolPrefix.length));
    return validateSafeMediaBaseFileName(safeDecodeUriSegment(tail));
  }

  if (lowerTrimmed.startsWith(webApiPrefix)) {
    const tail = stripUriQueryAndHash(trimmed.slice(webApiPrefix.length));
    return validateSafeMediaBaseFileName(safeDecodeUriSegment(tail));
  }

  if (EXTERNAL_OR_OTHER_SCHEME_PATTERN.test(trimmed)) {
    return null;
  }

  return validateSafeMediaBaseFileName(trimmed);
}

/**
 * 规范化并按排除集合过滤单类媒体文件名（统一使用 NFC + 小写键去重与排除，兼容 macOS 与 APFS/NTFS）。
 *
 * @param rawEntries - 原始文件名数组
 * @param kind - 媒体类型
 * @param excludedKeys - 需要排除的规范比对键集合
 * @returns 过滤并去重后的安全基础文件名数组
 * @throws {never} 本函数不抛出异常
 */
export function filterNormalizedMediaList(
  rawEntries: readonly string[] | null | undefined,
  kind: PromptMediaKind,
  excludedKeys: ReadonlySet<string>,
): string[] {
  if (!Array.isArray(rawEntries) || rawEntries.length === 0) {
    return [];
  }

  const seenKeys = new Set<string>();
  const result: string[] = [];

  for (const entry of rawEntries) {
    if (typeof entry !== "string") {
      continue;
    }

    const fileName = normalizeLocalMediaFileName(entry, kind);
    if (fileName === null) {
      continue;
    }

    const comparisonKey = normalizeMediaComparisonKey(fileName);
    if (excludedKeys.has(comparisonKey) || seenKeys.has(comparisonKey)) {
      continue;
    }

    seenKeys.add(comparisonKey);
    result.push(fileName);
  }

  return result;
}

/**
 * 从 Prompt 对象或投影中提取全部规范本地图片与视频文件名。
 *
 * @param source - 含 `images` / `videos` 字段的 Prompt 或摘要对象
 * @returns 去重后的本地媒体文件名集合
 * @throws {never} 本函数为纯提取逻辑，不抛出异常
 */
export function extractPromptMediaReferences(
  source: PromptMediaSourceLike | null | undefined,
): PromptMediaFileSet {
  if (!source) {
    return createEmptyPromptMediaFileSet();
  }

  const emptyExcluded = new Set<string>();
  return {
    images: filterNormalizedMediaList(source.images, "images", emptyExcluded),
    videos: filterNormalizedMediaList(source.videos, "videos", emptyExcluded),
  };
}

/**
 * 计算单次删除或编辑操作中被该 Prompt 解绑的本地媒体候选文件名。
 *
 * 删除操作省略 `after`（视为空集合），编辑操作传入更新后的媒体集合；
 * 成员比对采用 Unicode NFC 归一化与大小写不敏感匹配，避免仅调整大小写或 NFC/NFD 形态时误回收同一物理文件。
 *
 * @param before - 变更前该 Prompt 引用的规范本地媒体集合
 * @param after - 变更后该 Prompt 仍引用的规范本地媒体集合；删除时省略
 * @returns 仅包含本次被解绑文件名的候选集合
 * @throws {never} 本函数为纯集合差集计算，不抛出异常
 */
export function computeUnboundPromptMediaCandidates(
  before: PromptMediaFileSet,
  after?: PromptMediaFileSet,
): PromptMediaFileSet {
  const afterImageKeys = new Set<string>();
  const afterVideoKeys = new Set<string>();

  if (after) {
    for (const image of after.images) {
      afterImageKeys.add(normalizeMediaComparisonKey(image));
    }
    for (const video of after.videos) {
      afterVideoKeys.add(normalizeMediaComparisonKey(video));
    }
  }

  return {
    images: filterNormalizedMediaList(before.images, "images", afterImageKeys),
    videos: filterNormalizedMediaList(before.videos, "videos", afterVideoKeys),
  };
}

/**
 * 去除嵌入链接尾部可能粘连的中英文句末或闭合标点（如 `。`、`、`、`；`、`）`、`】`、`,`、`.`）。
 *
 * @param rawSegment - 从正文切出的链接尾部片段
 * @returns 剥离尾随标点后的片段
 * @throws {never} 本函数不抛出异常
 */
function stripTrailingLinkPunctuation(rawSegment: string): string {
  let end = rawSegment.length;
  while (end > 0 && TRAILING_PUNCTUATION_CHARS.has(rawSegment[end - 1])) {
    end -= 1;
  }

  return rawSegment.slice(0, end);
}

/**
 * 从文本中已定位的受管媒体前缀后方扫描目标路径尾部。
 *
 * 支持：
 * - Markdown 尖括号链接目标 `<local-image://my file (1).png>`；
 * - 引号包裹属性 `src="/api/media/images/a(b).png"`；
 * - Markdown 圆括号链接内含平衡括号的文件名 `![alt](/api/media/images/a(b).png)`；
 * - 中英文散文中紧随链接后的句末标点或无空格中文后续正文。
 *
 * @param text - 完整待扫描文本
 * @param matchStart - 前缀起始下标
 * @param tailStart - 前缀结束下标（文件名起始位置）
 * @returns 从该位置提取出的候选原始片段列表
 * @throws {never} 本函数不抛出异常
 */
function scanEmbeddedMediaTailCandidates(
  text: string,
  matchStart: number,
  tailStart: number,
): string[] {
  const rawSegments: string[] = [];
  let prevChar = "";
  if (matchStart > 0) {
    prevChar = text[matchStart - 1];
  }

  if (prevChar === "<") {
    let end = tailStart;
    while (
      end < text.length &&
      text[end] !== ">" &&
      text[end] !== "\r" &&
      text[end] !== "\n"
    ) {
      end += 1;
    }
    if (end > tailStart) {
      rawSegments.push(text.slice(tailStart, end));
    }
  }

  if (prevChar === '"' || prevChar === "'" || prevChar === "`") {
    let end = tailStart;
    while (
      end < text.length &&
      text[end] !== prevChar &&
      text[end] !== "\r" &&
      text[end] !== "\n"
    ) {
      end += 1;
    }
    if (end > tailStart) {
      rawSegments.push(text.slice(tailStart, end));
    }
  }

  let index = tailStart;
  let parenDepth = 0;
  while (index < text.length) {
    const ch = text[index];
    if (WHITESPACE_CHAR_PATTERN.test(ch) || HARD_LINK_STOP_CHARS.has(ch)) {
      break;
    }
    if (ch === "(") {
      parenDepth += 1;
      index += 1;
      continue;
    }
    if (ch === ")") {
      if (parenDepth > 0) {
        parenDepth -= 1;
        index += 1;
        continue;
      }
      break;
    }
    index += 1;
  }

  if (index > tailStart) {
    const balancedSegment = text.slice(tailStart, index);
    const strippedSegment = stripTrailingLinkPunctuation(balancedSegment);
    if (strippedSegment.length > 0) {
      rawSegments.push(strippedSegment);
    }

    const proseBreakMatch = INLINE_PROSE_DELIMITER_PATTERN.exec(balancedSegment);
    if (proseBreakMatch !== null && proseBreakMatch.index > 0) {
      const beforeProseDelimiter = stripTrailingLinkPunctuation(
        balancedSegment.slice(0, proseBreakMatch.index),
      );
      if (beforeProseDelimiter.length > 0) {
        rawSegments.push(beforeProseDelimiter);
      }
    }

    if (strippedSegment !== balancedSegment) {
      rawSegments.push(balancedSegment);
    }
  }

  return rawSegments;
}

/**
 * 从文本中按链接语法提取单类内嵌本地媒体基础文件名（保留首次出现原始大小写）。
 *
 * @param text - 待扫描文本
 * @param kind - 媒体类型（`images` 或 `videos`）
 * @returns 去重后的安全基础文件名列表
 * @throws {never} 本函数不抛出异常
 */
export function extractEmbeddedFileNamesFromText(
  text: string,
  kind: PromptMediaKind,
): string[] {
  if (typeof text !== "string" || text.length === 0) {
    return [];
  }

  let prefixPattern = EMBEDDED_IMAGE_PREFIX_PATTERN;
  if (kind === "videos") {
    prefixPattern = EMBEDDED_VIDEO_PREFIX_PATTERN;
  }

  prefixPattern.lastIndex = 0;
  const seenKeys = new Set<string>();
  const results: string[] = [];
  let match = prefixPattern.exec(text);
  while (match !== null) {
    const tailStart = match.index + match[0].length;
    const rawSegments = scanEmbeddedMediaTailCandidates(
      text,
      match.index,
      tailStart,
    );
    for (const rawSegment of rawSegments) {
      const withoutQuery = stripUriQueryAndHash(rawSegment);
      const normalized = validateSafeMediaBaseFileName(
        safeDecodeUriSegment(withoutQuery),
      );
      if (normalized !== null) {
        const key = normalizeMediaComparisonKey(normalized);
        if (!seenKeys.has(key)) {
          seenKeys.add(key);
          results.push(normalized);
        }
      }
    }
    match = prefixPattern.exec(text);
  }

  return results;
}

/**
 * 判断文本（已转小写）是否包含指定媒体分类的受管协议或路径前缀标记。
 *
 * @param lowerText - 已转小写的文本
 * @param kind - 媒体分类
 * @returns 命中任意本地媒体前缀时返回 `true`
 * @throws {never} 本函数不抛出异常
 */
function containsEmbeddedMediaPrefix(
  lowerText: string,
  kind: PromptMediaKind,
): boolean {
  const markers =
    kind === "videos" ? EMBEDDED_VIDEO_LOWER_MARKERS : EMBEDDED_IMAGE_LOWER_MARKERS;
  for (const marker of markers) {
    if (lowerText.includes(marker)) {
      return true;
    }
  }

  return false;
}

/**
 * 当数据库中某行 JSON 损坏无法解析，或正文包含复杂内嵌媒体前缀片段时，
 * 按保守子串匹配（同时覆盖 NFC 原文与 NFC/NFD 百分号编码形式）锁定所有出现在原文中的候选文件，
 * 宁可保守保留也绝不误删真实文件。
 *
 * @param rawText - 原始字符串
 * @param kind - 媒体类型
 * @param candidates - 当前待判定候选集合
 * @param targetSet - 汇总写入的目标规范比对键集合
 * @throws {never} 本函数不抛出异常
 */
export function protectCandidatesMentionedInRawText(
  rawText: string,
  kind: PromptMediaKind,
  candidates: PromptMediaFileSet | undefined,
  targetSet: Set<string>,
): void {
  if (!candidates || rawText.length === 0) {
    return;
  }

  let candidateList = candidates.images;
  if (kind === "videos") {
    candidateList = candidates.videos;
  }

  if (candidateList.length === 0) {
    return;
  }

  const normalizedRaw = rawText.normalize("NFC").toLowerCase();
  const hasPercentEncoding = normalizedRaw.includes("%");
  for (const fileName of candidateList) {
    const comparisonKey = normalizeMediaComparisonKey(fileName);
    if (normalizedRaw.includes(comparisonKey)) {
      targetSet.add(comparisonKey);
      continue;
    }

    if (hasPercentEncoding) {
      const encodedNfc = encodeURIComponent(fileName.normalize("NFC")).toLowerCase();
      if (normalizedRaw.includes(encodedNfc)) {
        targetSet.add(comparisonKey);
        continue;
      }

      const encodedNfd = encodeURIComponent(fileName.normalize("NFD")).toLowerCase();
      if (encodedNfd !== encodedNfc && normalizedRaw.includes(encodedNfd)) {
        targetSet.add(comparisonKey);
      }
    }
  }
}

/**
 * 从任意文本（如 Markdown 正文、版本快照、Skill 文档或测试历史）中提取内嵌本地媒体引用。
 *
 * 除按 Markdown/URL 语法提取平衡括号文件名并剥离中英文尾随标点外，当传入 `candidates` 且文本包含
 * 对应本地媒体前缀（`local-image://`、`local-video://`、`/api/media/*`、`assets/*`）时，还会结合
 * 候选集执行保守兜底保护，确保无法严格解析的复杂片段宁可保留绝不误删。
 *
 * @param text - 待扫描的文本内容
 * @param target - 汇总写入的目标引用集合（NFC + 小写比对键）
 * @param candidates - 可选本次待判定候选集合（用于复杂内嵌文本保守兜底）
 * @throws {never} 本函数不抛出异常
 */
export function extractEmbeddedMediaReferencesFromText(
  text: string,
  target: ReferencedPromptMediaSet,
  candidates?: PromptMediaFileSet,
): void {
  if (typeof text !== "string" || text.length === 0) {
    return;
  }

  for (const image of extractEmbeddedFileNamesFromText(text, "images")) {
    target.images.add(normalizeMediaComparisonKey(image));
  }
  for (const video of extractEmbeddedFileNamesFromText(text, "videos")) {
    target.videos.add(normalizeMediaComparisonKey(video));
  }

  if (candidates && hasPromptMediaCandidates(candidates)) {
    const lowerText = text.toLowerCase();
    if (
      candidates.images.length > 0 &&
      containsEmbeddedMediaPrefix(lowerText, "images")
    ) {
      protectCandidatesMentionedInRawText(text, "images", candidates, target.images);
    }
    if (
      candidates.videos.length > 0 &&
      containsEmbeddedMediaPrefix(lowerText, "videos")
    ) {
      protectCandidatesMentionedInRawText(text, "videos", candidates, target.videos);
    }
  }
}
