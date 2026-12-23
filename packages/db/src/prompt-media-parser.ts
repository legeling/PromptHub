import { characterEntities } from "character-entities";
import { decodeNumericCharacterReference } from "micromark-util-decode-numeric-character-reference";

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

const MAX_RECLAIM_FILE_NAME_BYTES = 240;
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
const SCHEME_CHAR_PATTERN = /^[A-Za-z0-9+.-]$/u;
const EMBEDDED_IMAGE_PREFIX_PATTERN = /local-image:\/\//giu;
const EMBEDDED_VIDEO_PREFIX_PATTERN = /local-video:\/\//giu;
// GFM 脚注 [^注]: 后是正文，不能把其中的整段图片语法当成引用定义的地址。
// 只在完整目标的开头进入 URL 解析。匹配链接、定义、属性及普通文字中的独立地址。
const ROUTE_TARGET_START =
  /(?:(\](?:\(|:(?<!\[\^[^\s\]]+\]:))[ \t\r\n]*<?)|(?:[\s，。；：（【“‘《「『、]|^)(?:(?:src|href)[ \t]*=[ \t]*)?[<"'\x60]?)/giu;
// 每层引用前最多三格，标记后的一个空白不计入下一层。列表和脚注的续行另有父级缩进。
const MARKDOWN_QUOTE_PREFIX = /^(?: {0,3}>[ \t]?)+/u;
const MARKDOWN_INDENTED_PARENT = /^[ \t>]*(?:(?:[-+*]|[0-9]{1,9}[.)])(?=[ \t]|$)|\[\^[^\]\r\n]+\]:)/mu;
// 列表标记后必须有空白，有序列表最多九位。每轮至少消耗一个标记，不按嵌套深度反复扫描全文。
const MARKDOWN_CONTAINER_PREFIX = /^(?:[ \t]*(?:>|(?:[-+*]|[0-9]{1,9}[.)])(?=[ \t])))+/gmu;
const MARKDOWN_URL_SPACE = /[\t\n\r ]/gu;
const MARKDOWN_LINE_END = /[\r\n]/u;
const QUOTE_MARKER = ">";
const ROUTE_WORD_END = /[\s<>"'\x60，。；：（）【】“”‘’《》「」『』、]/u;
const BACKTICK = "`";
const AUTHORITY_START = /^[/\\]{2}/u;
const URL_IGNORED_WHITESPACE = /[\t\r\n]/gu;
const LEADING_URL_PADDING = /^[\u0000-\u0020]+/u;
const HTML_TAG_ATTRIBUTES = /^[A-Za-z][\w:-]*\s+[\w:-]+\s*=/u;
const MEDIA_ROUTE_PREFIXES = {
  images: [
    WEB_IMAGE_API_PREFIX,
    "/" + RELATIVE_ASSETS_IMAGES_PREFIX,
  ],
  videos: [
    WEB_VIDEO_API_PREFIX,
    "/" + RELATIVE_ASSETS_VIDEOS_PREFIX,
  ],
} as const;
const WHITESPACE_CHAR_PATTERN = /\s/u;
const SINGLE_MEDIA_SEGMENT = /^([^/\\]+)[/\\]*$/u;
const PERCENT_ENCODED_RUN = /(?:%[0-9a-f]{2})+/giu;
const WEB_PARSE_ORIGIN = "https://localhost";
const ENCODED_PERCENT = "%25";
const ESCAPED_PERCENT = "%2525";
// 外站目标内的括号、IPv6 方括号和查询串不能重新开启一个本地链接。
const EXTERNAL_TARGET_START =
  /(?:\][(:][ \t]*|(?:src|href)[ \t]*=[ \t]*|^|[\s(<>"'=])([<"']?)(?:https?:)?\/\//giu;
const RAW_LOCAL_TAIL = /^[^/\\:\r\n<>()[\]"']+/u;
const MARKDOWN_ESCAPE = "\\";
const CHARACTER_REFERENCE = "&";
// CommonMark 只允许转义四段连续的 ASCII 标点，字母、数字和非 ASCII 字符不能被吃掉。
const ESCAPABLE_PUNCTUATION = /[\x21-\x2f\x3a-\x40\x5b-\x60\x7b-\x7e]/u;
const DECIMAL_RADIX = 10;
const HEXADECIMAL_RADIX = 16;
// 必须带分号。十进制最多七位、十六进制最多六位，HTML 命名实体最长 31 个字符。
const MARKDOWN_TOKEN = new RegExp(
  [
    "\\\\(" + ESCAPABLE_PUNCTUATION.source + ")",
    "&#([0-9]{1,7});",
    "&#[xX]([0-9a-fA-F]{1,6});",
    "&([a-zA-Z][a-zA-Z0-9]{0,30});",
  ].join("|"),
  "gu",
);

/** 路由中间可以插入任意可折叠的目录。预筛只检查分隔符或可能解码成分隔符的符号。 */
export const EMBEDDED_MEDIA_MARKERS: readonly string[] = [
  "/",
  MARKDOWN_ESCAPE,
  CHARACTER_REFERENCE,
];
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
const CANDIDATE_PREFIX_BOUNDARY_CHARS = new Set([
  "/",
  "\\",
  '"',
  "'",
  "`",
  "<",
  "(",
  "[",
  "{",
  ",",
  ";",
  ":",
  "=",
  "：",
  "（",
  "【",
  "《",
  "“",
  "‘",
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
 * 保护引用和读取回执只要求安全的单层路径段。桌面可读的同一文件在分解后可能更长，
 * 这里必须保留原始拼写，让后续盘点和写入协调能在目标卷核实身份。
 * @throws {never} 非法路径段返回 `null`，不访问磁盘。
 */
export function validateMediaReferenceName(candidate: string): string | null {
  if (typeof candidate !== "string" || candidate.length === 0) {
    return null;
  }

  if (
    candidate === CURRENT_DIR_SEGMENT ||
    candidate === PARENT_DIR_SEGMENT ||
    candidate.includes("/") ||
    candidate.includes("\\") ||
    candidate.includes(":") ||
    CONTROL_CHAR_PATTERN.test(candidate)
  ) {
    return null;
  }

  return candidate;
}

/**
 * 自动回收仅允许原始基名符合既有保守门槛的附件。必须先验字节数再做集合归一化，
 * 防止较短的 NFC 拼写把超限引用变成回收候选。
 * @throws {never} 不满足回收条件时返回 `null`。
 */
export function validateSafeMediaBaseFileName(candidate: string): string | null {
  if (
    !validateMediaReferenceName(candidate) ||
    candidate.includes(PARENT_DIR_SEGMENT) ||
    Buffer.byteLength(candidate, "utf8") > MAX_RECLAIM_FILE_NAME_BYTES
  ) {
    return null;
  }

  return candidate;
}

/**
 * 将本地媒体文件名规范化为跨平台集合比对键（Unicode NFC 归一化 + 小写折叠）。
 *
 * 物理磁盘操作（`lstat`/`realpath`/`trashItem`/`unlink`）仍须保留原始文件名，
 * 此键仅用于保守去重与排除，未命中不能证明两个名字对应不同的物理文件。
 *
 * @param fileName - 合法本地媒体基础文件名
 * @returns 归一化后的比对键
 * @throws {never} 本函数为纯字符串转换，不抛出异常
 */
export function normalizeMediaComparisonKey(fileName: string): string {
  return fileName.normalize("NFC").toLowerCase();
}

/**
 * 仅识别同媒体类型的受管前缀。先识别再截取，桌面协议中尾部空白也是文件名的一部分。
 * @throws {never} 裸名和其他协议返回空前缀，调用者仍须校验路径。
 */
function managedMediaPrefix(value: string, kind: PromptMediaKind): string {
  let local = LOCAL_IMAGE_PROTOCOL_PREFIX;
  let web = WEB_IMAGE_API_PREFIX;
  if (kind === "videos") {
    local = LOCAL_VIDEO_PROTOCOL_PREFIX;
    web = WEB_VIDEO_API_PREFIX;
  }

  const lower = value.toLowerCase();
  if (lower.startsWith(local)) {
    return local;
  }
  if (lower.startsWith(web)) {
    return web;
  }
  return "";
}

/**
 * 将原始媒体引用（裸文件名、`local-image://`、`local-video://` 或 `/api/media/{images,videos}/`）
 * 规范化为受管基础文件名；外部 URL 或不安全路径一律返回 `null`。
 *
 * 保留旧接口的单一解释。保护与写入改用多值收集，回收候选还须单独经过 `validateSafeMediaBaseFileName`。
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

  const prefix = managedMediaPrefix(trimmed, kind);
  if (prefix) {
    const tail = stripUriQueryAndHash(trimmed.slice(prefix.length));
    return validateMediaReferenceName(safeDecodeUriSegment(tail));
  }

  if (EXTERNAL_OR_OTHER_SCHEME_PATTERN.test(trimmed)) {
    return null;
  }

  return validateMediaReferenceName(rawValue);
}

/**
 * 按桌面协议仅去掉末尾的空路径段，保留卷上实际拼写。绝对路径和多段路径不能退化为基名。
 * @throws {never} 不安全时返回 null，即使只用于保护也不将路径传给文件系统。
 */
function singleMediaSegment(value: string): string | null {
  const match = SINGLE_MEDIA_SEGMENT.exec(value);
  if (!match) {
    return null;
  }
  return validateMediaReferenceName(match[1]);
}

/**
 * 只向保护集合添加单层名。先按原样校验再考虑空白差异，避免把路径中间的分隔符抹掉。
 * @throws {never} 非法拼写不进入集合。
 */
function addMediaSpelling(target: Set<string>, value: string): void {
  const name = singleMediaSegment(value);
  if (name === null) {
    return;
  }
  target.add(name);
  const trimmed = validateMediaReferenceName(name.trim());
  if (trimmed !== null) {
    target.add(trimmed);
  }
}

/**
 * 桌面解码整段失败时按字面名读取。Web 路由还会逐段解码有效转义，不能让一个坏转义遮掉其余字符。
 * 只解码一次，编码的井号仍属于文件名。
 * @throws {never} 解码失败保留对应的原始片段。
 */
function collectMediaSegment(
  target: Set<string>,
  value: string,
  managed: boolean,
): void {
  const decoded = safeDecodeUriSegment(value);
  if (!managed || singleMediaSegment(decoded) !== null) {
    addMediaSpelling(target, value);
  }
  if (decoded !== value) {
    addMediaSpelling(target, decoded);
  } else if (value.includes("%")) {
    addMediaSpelling(target, value.replace(PERCENT_ENCODED_RUN, safeDecodeUriSegment));
  }
}

/**
 * 直接传给 Web 的 API 地址会先经浏览器序列化，路由再解路径和参数。
 * 畸形转义可能使中文与坏字节一起保留为百分号串。仅接收已确认属于受管路由的末段。
 * @throws {never} 路径和参数独立解码，坏字节按原文保留。
 */
function collectWebRouteSpelling(
  target: Set<string>,
  path: string,
): void {
  const protectedPath = path.replaceAll(ENCODED_PERCENT, ESCAPED_PERCENT);
  const segment = protectedPath.replace(PERCENT_ENCODED_RUN, (run) => {
    try {
      return decodeURI(run);
    } catch {
      return run;
    }
  });
  const name = segment.replace(PERCENT_ENCODED_RUN, safeDecodeUriSegment);
  addMediaSpelling(target, name);
}

/**
 * 桌面先编码完整文件名再交给协议，URI 则先截去查询或片段。两者只在保护和提交校验时取并集。
 * @throws {never} 每个解释独立检查，不根据另一种解释推断磁盘存在性。
 */
function collectMediaTailSpellings(
  target: Set<string>,
  tail: string,
  managed: boolean,
): void {
  const pathPart = stripUriQueryAndHash(tail);
  const parts = new Set([tail, tail.trimEnd(), tail.trim(), pathPart, pathPart.trim()]);
  for (const part of parts) {
    collectMediaSegment(target, part, managed);
  }
}

/**
 * 判定相对地址时先应用 URL 的空白规则，避免带制表符的协议或同名测试主机混入。
 * @throws {never} 只判定地址类型，是否属于受管路径交给 URL 解析结果。
 */
function isRelativeRoute(candidate: string): boolean {
  const value = candidate.replace(URL_IGNORED_WHITESPACE, "").replace(LEADING_URL_PADDING, "");
  return !EXTERNAL_OR_OTHER_SCHEME_PATTERN.test(value) && !AUTHORITY_START.test(value);
}

/**
 * URL 会把点段（含百分号编码的点）及反斜杠折叠。只以工作区根页为基址解析完整目标，
 * 不能截取 URL 中部的媒体前缀，否则外站、查询串和普通子目录都可能误中。
 * @throws {never} 不访问网络，非法地址和非单层目标不生成本地文件名。
 */
function resolveMediaRoute(
  candidate: string,
  kind: PromptMediaKind,
): string | null {
  if (!isRelativeRoute(candidate)) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(candidate, WEB_PARSE_ORIGIN);
  } catch {
    return null;
  }
  if (parsed.origin !== WEB_PARSE_ORIGIN) {
    return null;
  }

  for (const prefix of MEDIA_ROUTE_PREFIXES[kind]) {
    if (parsed.pathname.startsWith(prefix)) {
      return validateMediaReferenceName(parsed.pathname.slice(prefix.length));
    }
  }
  return null;
}

/**
 * 浏览器先按工作区根页解析目标，再向实际路由请求一个文件。只有最终文件名能补充
 * 字面拼写，不能把折叠掉的目录、查询串或转义前的外站前缀当成另一条相对路径。
 * @returns 文件名在原文中的起点，供散文中的空格文件名复核。非受管目标返回 null。
 * @throws {never} 无效地址不产生保护项，此处不生成回收候选。
 */
function collectRouteTarget(
  names: Set<string>,
  kind: PromptMediaKind,
  candidate: string,
  embedded?: { prose: boolean },
): number | null {
  if (!EMBEDDED_MEDIA_MARKERS.some((marker) => candidate.includes(marker))) {
    return null;
  }

  const view = markdownView(candidate);
  // 结构化地址可以直接交给浏览器。正文也保留字面文件名，但不能借原文更改渲染后的目录。
  if (view.source !== view.rendered && isRelativeRoute(view.rendered)) {
    const literal = resolveMediaRoute(view.source, kind);
    const rawPath = stripUriQueryAndHash(view.source);
    const directory = rawPath.slice(0, rawPath.lastIndexOf("/") + 1);
    if (literal !== null && (!embedded || view.rendered.startsWith(directory))) {
      collectWebRouteSpelling(names, literal);
    }
  }

  // 渲染器会把尖括号目标中的空格、实体产生的空白编码。URL 构造器会忽略未编码的首尾空白，
  // 两种路径的折叠结果可能不同。只按各自的完整地址判定同源，不能截掉外站域名。
  if (embedded && !embedded.prose) {
    const encoded = view.rendered.replace(MARKDOWN_URL_SPACE, encodeURIComponent);
    if (encoded !== view.rendered) {
      const renderedName = resolveMediaRoute(encoded, kind);
      if (renderedName !== null) {
        collectWebRouteSpelling(names, renderedName);
      }
    }
  }

  const segment = resolveMediaRoute(view.rendered, kind);
  if (segment === null) {
    return null;
  }

  collectWebRouteSpelling(names, segment);
  const path = stripUriQueryAndHash(view.rendered);
  const start = Math.max(path.lastIndexOf("/"), path.lastIndexOf(MARKDOWN_ESCAPE)) + 1;
  const tail = view.rendered.slice(start);
  collectMediaTailSpellings(names, tail, true);

  const sourceStart = markdownPosition(view.boundaries, "rendered")(start);
  if (view.source !== view.rendered) {
    collectMediaTailSpellings(names, view.source.slice(sourceStart), true);
  }

  // 句末标点只从已确认的文件名剥离，避免将父目录符号误当作两个句号。
  if (embedded?.prose) {
    const stop = INLINE_PROSE_DELIMITER_PATTERN.exec(tail);
    const word = tail.slice(0, stop?.index);
    collectMediaTailSpellings(names, stripTrailingLinkPunctuation(word), true);
  }
  return sourceStart;
}

/**
 * 结构化附件、设置和历史记录共用的保护口径。原始裸名可包含百分号，受管链接还要检查协议解释。
 * 不折叠 Unicode 或大小写，也不套用回收候选的字节上限，以便在目标卷逐一核对。
 * @throws {never} 其他协议、外链和不安全路径不会作为文件名返回。
 */
export function collectProtectedMediaFileNames(
  target: Set<string>,
  rawValue: string,
  kind: PromptMediaKind,
): void {
  if (typeof rawValue !== "string" || !rawValue) {
    return;
  }

  const value = rawValue.trimStart();
  const prefix = managedMediaPrefix(value, kind);
  if (prefix === LOCAL_IMAGE_PROTOCOL_PREFIX || prefix === LOCAL_VIDEO_PROTOCOL_PREFIX) {
    collectMediaTailSpellings(target, value.slice(prefix.length), true);
    return;
  }
  if (EXTERNAL_OR_OTHER_SCHEME_PATTERN.test(value)) {
    return;
  }

  collectRouteTarget(target, kind, value);
  if (!prefix && singleMediaSegment(rawValue) !== null) {
    collectMediaTailSpellings(target, rawValue, false);
  }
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
    // 不将首尾空白裁成另一个可能符合回收条件的短名。
    if (typeof entry !== "string" || entry !== entry.trim()) {
      continue;
    }

    // 受管链接的两个读法可能指向不同文件，无法确定解绑对象时不回收任何一种。
    if (managedMediaPrefix(entry, kind) && entry !== stripUriQueryAndHash(entry)) {
      continue;
    }
    const fileName = normalizeLocalMediaFileName(entry, kind);
    if (fileName === null || !validateSafeMediaBaseFileName(fileName)) {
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
 * 仅从 Prompt 结构化附件提取符合回收门槛的候选，不用于全库引用盘点。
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

/** 每一次有效解码后的原文、渲染文本结束位置，均按 JS 字符串下标记录。 */
interface MarkdownBoundary {
  source: number;
  rendered: number;
}

interface MarkdownView {
  source: string;
  rendered: string;
  boundaries: MarkdownBoundary[];
}

/**
 * 直接使用渲染器的 HTML 实体表和数值解码规则，避免 CLI 打包引入依赖 DOM 的浏览器入口。
 * 转义和实体从左到右只解一层。需要回到原文切分目标时，一并记录解码缩短的位置。
 * @throws {never} 未定义的实体保留原文，无效码点由渲染器的数值解码器替换。
 */
function decodeMarkdown(
  text: string,
  boundaries?: MarkdownBoundary[],
): string {
  let shift = 0;
  return text.replace(
    MARKDOWN_TOKEN,
    (
      token: string,
      escaped: string | undefined,
      decimal: string | undefined,
      hex: string | undefined,
      name: string | undefined,
      start: number,
    ) => {
      let value = escaped ?? token;
      if (decimal) {
        value = decodeNumericCharacterReference(decimal, DECIMAL_RADIX);
      } else if (hex) {
        value = decodeNumericCharacterReference(hex, HEXADECIMAL_RADIX);
      } else if (name && Object.hasOwn(characterEntities, name)) {
        value = characterEntities[name];
      }

      if (boundaries && value !== token) {
        const end = start + token.length;
        shift += token.length - value.length;
        boundaries.push({
          source: end,
          rendered: end - shift,
        });
      }
      return value;
    },
  );
}

/**
 * 先定位解码后才出现的前缀，再回原文切目标，避免实体生成的右括号被当成结束符。
 * @throws {never} 无转义、无字符引用时复用原文，不执行额外的前缀扫描。
 */
function markdownView(source: string): MarkdownView {
  const boundaries: MarkdownBoundary[] = [];
  let rendered = source;
  if (source.includes(MARKDOWN_ESCAPE) || source.includes(CHARACTER_REFERENCE)) {
    rendered = decodeMarkdown(source, boundaries);
  }
  return {
    source,
    rendered,
    boundaries,
  };
}

/**
 * 同一轮的前缀从左到右互不重叠。顺序合并两个视图的边界，避免逐个链接重解整段正文。
 * @throws {never} 无变化的文本沿用原下标。
 */
function markdownPosition(
  boundaries: readonly MarkdownBoundary[],
  from: keyof MarkdownBoundary,
): (index: number) => number {
  let cursor = 0;
  let shift = 0;
  return (index) => {
    while (cursor < boundaries.length && boundaries[cursor][from] <= index) {
      const boundary = boundaries[cursor];
      shift = boundary.source - boundary.rendered;
      cursor += 1;
    }
    if (from === "source") {
      return index - shift;
    }
    return index + shift;
  };
}

/**
 * 分隔符判断必须在原文中跳过一对转义字符，包括反斜杠自身。
 * @throws {never} 行尾没有后继标点时按普通字符处理。
 */
function isMarkdownEscape(text: string, index: number): boolean {
  return (
    text[index] === MARKDOWN_ESCAPE &&
    index + 1 < text.length &&
    ESCAPABLE_PUNCTUATION.test(text[index + 1])
  );
}

/**
 * 只在括号包裹的目标内保留空白、引号和方括号。常规扫描仍收录标题或分隔符之前的短拼法。
 * @throws {never} 未闭合、跨行或遇到另一协议时停止，不把下一段正文拼进文件名。
 */
function collectParenthesizedTail(
  segments: string[],
  text: string,
  start: number,
): void {
  let depth = 0;
  let legacyEnd = start;
  for (let index = start; index < text.length; index += 1) {
    const ch = text[index];
    if (ch === "\r" || ch === "\n" || ch === ":") {
      break;
    }
    if (isMarkdownEscape(text, index)) {
      // 仅未闭合时保留桌面尾分隔符的解释，不能把每个转义右括号都当成一个目标终点。
      if (legacyEnd === start && depth === 0 && text[index + 1] === ")") {
        legacyEnd = index;
      }
      index += 1;
      continue;
    }
    if (ch === "(") {
      depth += 1;
    }
    if (ch !== ")") {
      continue;
    }
    if (depth > 0) {
      depth -= 1;
      continue;
    }
    segments.push(text.slice(start, index));
    return;
  }
  if (legacyEnd > start) {
    segments.push(text.slice(start, legacyEnd));
  }
}

/**
 * 尖括号目标和属性允许空格。转义的引号或右尖括号不终止目标。
 * @throws {never} 遇到换行即止，绝不跨行拼接路径。
 */
function delimitedTail(
  text: string,
  start: number,
  closer: string,
): string {
  let end = start;
  while (end < text.length) {
    const ch = text[end];
    if (ch === closer || ch === "\r" || ch === "\n") {
      break;
    }
    if (isMarkdownEscape(text, end)) {
      end += 1;
    }
    end += 1;
  }
  return text.slice(start, end);
}

/**
 * 散文中的桌面附件沿用原有硬边界，避免把紧随其后的其他 Markdown 语法并入文件名。
 * @throws {never} 只检查传入位置。
 */
function isLocalWordEnd(text: string, index: number): boolean {
  return WHITESPACE_CHAR_PATTERN.test(text[index]) || HARD_LINK_STOP_CHARS.has(text[index]);
}

/**
 * 路由中的方括号可以属于会被折叠的目录。只有链接标签末尾会另起目标，不能吞掉它。
 * @throws {never} 不消费相邻目标。
 */
function isRouteWordEnd(text: string, index: number): boolean {
  if (text[index] === "]" && (text[index + 1] === "(" || text[index + 1] === ":")) {
    return true;
  }
  return ROUTE_WORD_END.test(text[index]);
}

/**
 * 普通链接与引用定义的非尖括号目标只在 ASCII 空白、控制符或未配对右括号处结束。
 * 散文另取一份在引号、方括号等位置停下的短拼写，保留原有保护。
 * @throws {never} 不完整目标按已有内容返回，后续仍要检查单层路径。
 */
function balancedTail(
  text: string,
  start: number,
  wordEnd?: (source: string, offset: number) => boolean,
): string {
  let depth = 0;
  let index = start;
  for (; index < text.length; index += 1) {
    const ch = text[index];
    if (isMarkdownEscape(text, index)) {
      index += 1;
      continue;
    }
    if (ch === " " || CONTROL_CHAR_PATTERN.test(ch)) {
      break;
    }
    if (wordEnd?.(text, index)) {
      break;
    }
    if (ch === "(") {
      depth += 1;
    }
    if (ch === ")") {
      if (depth === 0) {
        break;
      }
      depth -= 1;
    }
  }
  return text.slice(start, index);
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

  if (prevChar === "(") {
    collectParenthesizedTail(rawSegments, text, tailStart);
  }

  if (prevChar === "<") {
    rawSegments.push(delimitedTail(text, tailStart, ">"));
  }
  if (prevChar === '"' || prevChar === "'" || prevChar === "`") {
    rawSegments.push(delimitedTail(text, tailStart, prevChar));
  }

  const destination = balancedTail(text, tailStart);
  const balancedSegment = balancedTail(text, tailStart, isLocalWordEnd);
  if (destination && destination !== balancedSegment) {
    rawSegments.push(destination);
  }
  if (balancedSegment) {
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
 * 仅识别独立的桌面协议，避免把外站参数或另一协议名的后缀当成本地引用。
 * @throws {never} 只比较原文边界，不发起请求。
 */
function isExternalOrInvalidEmbeddedPrefix(
  text: string,
  matchStart: number,
): boolean {
  let tokenStart = matchStart;
  while (tokenStart > 0) {
    const ch = text[tokenStart - 1];
    if (
      WHITESPACE_CHAR_PATTERN.test(ch) ||
      HARD_LINK_STOP_CHARS.has(ch) ||
      ch === "(" ||
      ch === ")" ||
      INLINE_PROSE_DELIMITER_PATTERN.test(ch)
    ) {
      break;
    }
    tokenStart -= 1;
  }

  const tokenPrefix = text.slice(tokenStart, matchStart);
  // 等号可能位于查询串中。先排除整段外站地址，再允许紧邻的属性赋值或引用定义。
  if (tokenPrefix.includes("//")) {
    return true;
  }
  if (tokenPrefix.length === 0 || tokenPrefix.endsWith("=")) {
    return false;
  }

  return SCHEME_CHAR_PATTERN.test(text[matchStart - 1]);
}

/**
 * 普通正文中的外站示例可能包住另一张图。明确的 Markdown 目标起点优先，避免吞掉本地引用。
 * @throws {never} 只回看目标紧邻的定界符和空白，不扫描整段正文。
 */
function startsMarkdownDestination(text: string, start: number): boolean {
  let cursor = start;
  if (text[cursor - 1] === "<") {
    cursor -= 1;
  }
  while (cursor > 0 && WHITESPACE_CHAR_PATTERN.test(text[cursor - 1])) {
    cursor -= 1;
  }
  const opener = text[cursor - 1];
  return text[cursor - 2] === "]" && (opener === "(" || opener === ":");
}

/**
 * 同一轮按前缀顺序推进，外站起点按渲染文本判断，终点仍按原文转义和平衡括号确定。
 * 避免只回看前一个分隔符时把外站路径的一部分当成新的站内路径。
 * @throws {never} 不访问链接，无受管前缀时不启动外站扫描。
 */
function externalTargetCursor(view: MarkdownView): (source: number, rendered: number) => boolean {
  const toSource = markdownPosition(view.boundaries, "rendered");
  const starts = view.rendered.matchAll(EXTERNAL_TARGET_START);
  let next: IteratorResult<RegExpExecArray> | undefined;
  let end = 0;
  return (source, rendered) => {
    next ??= starts.next();
    while (!next.done && next.value.index < rendered) {
      const match = next.value;
      next = starts.next();
      const start = toSource(match.index + match[0].length);
      if (start < end) {
        continue;
      }
      let closer = match[1];
      if (closer === "<") {
        closer = ">";
      }
      if (!closer) {
        end = start + balancedTail(view.source, start).length;
        continue;
      }
      const close = start + delimitedTail(view.source, start, closer).length;
      // 不完整的属性不能屏蔽同一行随后出现的本地链接。
      if (view.source[close] === closer) {
        end = close;
      }
    }
    return source < end && !startsMarkdownDestination(view.source, source);
  };
}

/**
 * 原文与渲染视图分别查找受管前缀，统一按原文分隔目标，防止转义或实体产生新的分隔符。
 * 外站判定以完整地址为准，不能把转义后的域名、协议相对地址误认成站内路径。
 * @throws {never} 匹配仅产生保护集合，不构建回收候选。
 */
function scanMarkdownPrefixes(
  view: MarkdownView,
  from: keyof MarkdownBoundary,
  pattern: RegExp,
  tails: Map<number, string[]>,
): void {
  const translate = markdownPosition(view.boundaries, from);
  const inExternalTarget = externalTargetCursor(view);
  for (const match of view[from].matchAll(pattern)) {
    const prefix = match[0];
    let start = match.index;
    let end = start + prefix.length;
    let renderedStart = start;
    if (from === "rendered") {
      start = translate(start);
      end = translate(end);
    } else {
      renderedStart = translate(start);
    }

    if (
      tails.has(end) ||
      inExternalTarget(start, renderedStart) ||
      isExternalOrInvalidEmbeddedPrefix(view.rendered, renderedStart)
    ) {
      continue;
    }
    if (
      from === "source" &&
      view.boundaries.length > 0 &&
      isExternalOrInvalidEmbeddedPrefix(view.source, start)
    ) {
      continue;
    }
    tails.set(end, scanEmbeddedMediaTailCandidates(view.source, start, end));
  }
}

/**
 * 按原文切分链接目的地，避免解码生成的尖括号、引号或右括号提前结束路径。
 * 带属性的标签由后面的属性匹配处理，不能把整段标签和地址拼成相对路径。
 * @throws {never} 未闭合的目标按普通分隔边界处理。
 */
function routeDestination(
  text: string,
  start: number,
  markdown: boolean,
): string {
  const opener = text[start - 1];
  if (opener === "<" || opener === "'" || opener === '"' || opener === BACKTICK) {
    let closer = opener;
    if (opener === "<") {
      closer = ">";
    }
    const destination = delimitedTail(text, start, closer);
    if (!markdown && opener === "<" && HTML_TAG_ATTRIBUTES.test(destination)) {
      return "";
    }
    if (text[start + destination.length] === closer) {
      return destination;
    }
  }
  if (markdown) {
    return balancedTail(text, start);
  }
  return balancedTail(text, start, isRouteWordEnd);
}

/**
 * 在原文中识别每条完整地址，查询串、目录和标签内部都不能重新开启另一个站内路径。
 * 对散文只在确认受管路由后保留字面尾段，以便核对带空格的既有附件。
 * @throws {never} 不访问网络，忽略不属于本地媒体的目标。
 */
function collectEmbeddedRoutes(
  view: MarkdownView,
  kind: PromptMediaKind,
  names: Set<string>,
  rawTails?: string[],
): void {
  // URL 解析前会忽略制表符和换行符，字符引用也能生成这些字符。
  if (
    !view.rendered.includes(kind) &&
    !view.rendered.replace(URL_IGNORED_WHITESPACE, "").includes(kind)
  ) {
    return;
  }

  const toRendered = markdownPosition(view.boundaries, "source");
  const inExternalTarget = externalTargetCursor(view);
  let end = 0;
  for (const match of view.source.matchAll(ROUTE_TARGET_START)) {
    let start = match.index + match[0].length;
    const markdown = Boolean(match[1]);
    if ((!markdown && start < end) || inExternalTarget(start, toRendered(start))) {
      continue;
    }

    // 跨行的引用前缀不能算作 URL 目录，否则外站域名会被后续的 .. 折叠成站内路径。
    // 从剥离容器后的视图读取完整目标，行内的字面大于号仍按原文处理。
    if (markdown && view.source[start] === QUOTE_MARKER && MARKDOWN_LINE_END.test(match[1])) {
      continue;
    }
    let candidate = routeDestination(view.source, start, markdown);
    end = start + candidate.length;
    if (!markdown && candidate.startsWith("(") && candidate.endsWith(")")) {
      candidate = candidate.slice(1, -1);
      start += 1;
    }
    const offset = collectRouteTarget(
      names,
      kind,
      candidate,
      { prose: !markdown },
    );
    if (offset !== null && rawTails && !markdown) {
      const tail = RAW_LOCAL_TAIL.exec(view.source.slice(start + offset));
      if (tail) {
        rawTails.push(tail[0]);
      }
    }
  }
}

/**
 * 汇总原文和一次解码得到的单层文件名。正文兜底只看已判定为本地的目标，
 * 避免一行中另一个站内链接让外站同名文件也被保护。
 * @throws {never} 非法片段由单层文件名校验剔除。
 */
function collectEmbeddedKind(
  view: MarkdownView,
  kind: PromptMediaKind,
  target: Set<string>,
  keyForName: (name: string) => string,
  candidates?: PromptMediaFileSet,
): void {
  let pattern = EMBEDDED_IMAGE_PREFIX_PATTERN;
  if (kind === "videos") {
    pattern = EMBEDDED_VIDEO_PREFIX_PATTERN;
  }

  const tails = new Map<number, string[]>();
  scanMarkdownPrefixes(
    view,
    "source",
    pattern,
    tails,
  );
  if (view.boundaries.length > 0) {
    scanMarkdownPrefixes(
      view,
      "rendered",
      pattern,
      tails,
    );
  }

  const names = new Set<string>();
  const rawTails: string[] = [];
  let proseTails: string[] | undefined;
  if (candidates && candidates[kind].length > 0) {
    proseTails = rawTails;
  }
  collectEmbeddedRoutes(
    view,
    kind,
    names,
    proseTails,
  );
  for (const [start, segments] of tails) {
    // 散文中的空格可能属于原名。仅从已确认的本地前缀向后取单段，不能跨入下一条外链。
    if (candidates && candidates[kind].length > 0) {
      const tail = RAW_LOCAL_TAIL.exec(view.source.slice(start));
      if (tail) {
        rawTails.push(tail[0]);
      }
    }
    for (const segment of segments) {
      collectMediaTailSpellings(names, segment, true);
      if (view.boundaries.length === 0) {
        continue;
      }
      const decoded = decodeMarkdown(segment);
      if (decoded !== segment) {
        collectMediaTailSpellings(names, decoded, true);
      }
    }
  }

  for (const name of names) {
    target.add(keyForName(name));
  }
  if (candidates && candidates[kind].length > 0 && (names.size > 0 || rawTails.length > 0)) {
    protectCandidatesMentionedInRawText(
      [...rawTails, ...names].join("\n"),
      kind,
      candidates,
      target,
    );
  }
}

/**
 * 判断位于候选文件名起始下标前的单个字符是否属于合法分隔边界。
 *
 * 拒绝普通文件名字符（如字母、数字、下划线、连字符或非分隔 CJK 字符），
 * 避免 `local-image://sunflower.png` 误将 `flower.png` 判定为命中。
 *
 * @param prevChar - 命中子串前一个字符
 * @returns 属于允许的前边界分隔符时返回 `true`
 * @throws {never} 本函数不抛出异常
 */
function isAllowedCandidatePrefixBoundary(prevChar: string): boolean {
  return (
    WHITESPACE_CHAR_PATTERN.test(prevChar) ||
    CANDIDATE_PREFIX_BOUNDARY_CHARS.has(prevChar)
  );
}

/**
 * 在已归一化的原文中查找指定候选文件名，并强制校验命中位置具备合法前缀分隔边界。
 *
 * @param normalizedRaw - 已做 NFC + 小写归一化的文本
 * @param needle - 已做 NFC + 小写归一化（或百分号编码）的候选文件名
 * @returns 存在具备合法前边界的命中时返回 `true`
 * @throws {never} 本函数不抛出异常
 */
function includesCandidateWithPrefixBoundary(
  normalizedRaw: string,
  needle: string,
): boolean {
  if (needle.length === 0) {
    return false;
  }

  let searchFrom = 0;
  while (searchFrom <= normalizedRaw.length - needle.length) {
    const matchIndex = normalizedRaw.indexOf(needle, searchFrom);
    if (matchIndex === -1) {
      return false;
    }

    if (
      matchIndex === 0 ||
      isAllowedCandidatePrefixBoundary(normalizedRaw[matchIndex - 1])
    ) {
      return true;
    }

    searchFrom = matchIndex + 1;
  }

  return false;
}

/**
 * 当数据库中某行 JSON 损坏无法解析，或正文包含复杂内嵌本地媒体前缀片段时，
 * 按带前缀分隔边界的保守子串匹配（覆盖 NFC 原文与 NFC/NFD 百分号编码形式）锁定候选文件，
 * 在防误删的同时避免 `sunflower.png` 误保 `flower.png`。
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
    if (includesCandidateWithPrefixBoundary(normalizedRaw, comparisonKey)) {
      targetSet.add(comparisonKey);
      continue;
    }

    if (hasPercentEncoding) {
      const encodedNfc = encodeURIComponent(fileName.normalize("NFC")).toLowerCase();
      if (includesCandidateWithPrefixBoundary(normalizedRaw, encodedNfc)) {
        targetSet.add(comparisonKey);
        continue;
      }

      const encodedNfd = encodeURIComponent(fileName.normalize("NFD")).toLowerCase();
      if (
        encodedNfd !== encodedNfc &&
        includesCandidateWithPrefixBoundary(normalizedRaw, encodedNfd)
      ) {
        targetSet.add(comparisonKey);
      }
    }
  }
}

/**
 * 从任意文本（如 Markdown 正文、版本快照、Skill 文档或测试历史）中提取内嵌本地媒体引用（仅用于广义引用保护）。
 *
 * 除按 Markdown/URL 语法提取平衡括号文件名并剥离中英文尾随标点外，当传入 `candidates` 且文本包含
 * 有效本地媒体前缀（排除外站 URL）时，还会结合候选集执行带前缀边界的保守兜底保护。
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
  collectEmbeddedMediaSpellings(
    text,
    target,
    candidates,
    normalizeMediaComparisonKey,
  );
}

/**
 * 引用块在解析行内语法前已去掉行首标记，换行的目标或引用定义可能紧贴最后一个 >。
 * 列表续行还会带父项缩进，不能把每一行都按顶层的三空格上限截断。
 * 原文继续保护字面路径。只在存在引用前缀时追加一份视图，保留行界和目标内的转义。
 * @throws {never} 不改动原文或回收候选，不递归解析嵌套块。
 */
function markdownSources(text: string): string[] {
  if (!text.includes(QUOTE_MARKER)) {
    return [text];
  }

  // 列表可跨空行延续。遇到可能的父项后，宁可多盘点缩进的引用，也不能漏掉深层续行。
  const parentStart = text.search(MARKDOWN_INDENTED_PARENT);
  const stripped = text.replace(MARKDOWN_CONTAINER_PREFIX, (prefix, offset: number) => {
    if (!prefix.includes(QUOTE_MARKER)) {
      return prefix;
    }
    if (parentStart >= 0 && offset >= parentStart) {
      return "";
    }
    return prefix.replace(MARKDOWN_QUOTE_PREFIX, "");
  });
  if (stripped === text) {
    return [text];
  }
  return [text, stripped];
}

/**
 * 写入校验与物理盘点必须保留每种拼写，不能在访问文件系统前把不同路径合并。
 * 对外的规范键集合仍走原有转换，损坏文本只用于保守保护，不能据此推断删除路径。
 * @throws {never} 只提取安全单层名称，不访问磁盘。
 */
export function collectEmbeddedMediaSpellings(
  text: string,
  target: ReferencedPromptMediaSet,
  candidates?: PromptMediaFileSet,
  keyForName: (name: string) => string = (name) => name,
): void {
  if (typeof text !== "string" || text.length === 0) {
    return;
  }

  for (const source of markdownSources(text)) {
    const view = markdownView(source);
    collectEmbeddedKind(
      view,
      "images",
      target.images,
      keyForName,
      candidates,
    );
    collectEmbeddedKind(
      view,
      "videos",
      target.videos,
      keyForName,
      candidates,
    );
  }
}
