// Structural view of the Markdown nodes this remark transform edits; all other
// properties stay on the original nodes so links, images and code remain intact.
interface MarkdownNode {
  type: string;
  depth?: number;
  value?: string;
  children?: MarkdownNode[];
  spread?: boolean;
  data?: { hProperties?: Record<string, string> };
}

export type ReleaseCategory =
  | "features"
  | "fixes"
  | "improvements"
  | "maintenance"
  | "security"
  | "upgradeNotes"
  | "architecture";

interface ReleaseNotesLocale {
  chinese: boolean;
  categoryLabel: (category: ReleaseCategory) => string;
}

// These spellings are the category names already published in CHANGELOG.md and common variants.
const RELEASE_CATEGORIES: Readonly<Record<string, ReleaseCategory>> = {
  features: "features",
  "new features": "features",
  "features and improvements": "features",
  added: "features",
  fixes: "fixes",
  "bug fixes": "fixes",
  bugfixes: "fixes",
  fixed: "fixes",
  improvements: "improvements",
  changed: "improvements",
  performance: "improvements",
  "performance improvements": "improvements",
  optimizations: "improvements",
  enhancements: "improvements",
  maintenance: "maintenance",
  security: "security",
  "upgrade notes": "upgradeNotes",
  architecture: "architecture",
};
const HAN_CHARACTER = /\p{Script=Han}/u;
const LATIN_LETTER = /[a-z]/i;
const LANG_ZH_MARKER_PATTERN = /^\s*<!--\s*lang:zh\s*-->\s*$/i;
const VERSION_HEADING_PATTERN = /^\[?v?\d+\.\d+\.\d+/i;

const CHINESE_RELEASE_CATEGORIES: Readonly<Record<string, ReleaseCategory>> = {
  新功能: "features",
  新增: "features",
  新功能与改进: "features",
  改进: "improvements",
  优化: "improvements",
  性能优化: "improvements",
  问题修复: "fixes",
  修复: "fixes",
  维护: "maintenance",
  安全: "security",
  升级说明: "upgradeNotes",
  架构: "architecture",
};

function nodeText(node: MarkdownNode): string {
  return node.value ?? (node.children ?? []).map(nodeText).join("");
}

/**
 * 判断缩进子列表首段落是否为有效的英文译文段落（支持带 `**加粗标题**` 与无加粗双语条目）。
 *
 * @param paragraph - 缩进子列表的首个段落节点
 * @returns 是否判定为英文译文段落
 * @throws {never} 本函数不主动抛出异常
 */
function isEnglishTranslationParagraph(
  paragraph: MarkdownNode | undefined,
): boolean {
  if (paragraph?.type !== "paragraph") {
    return false;
  }
  const firstChild = paragraph.children?.[0];
  if (firstChild?.type === "strong") {
    const titleText = nodeText(firstChild).trim();
    return (
      titleText.length > 0 &&
      !HAN_CHARACTER.test(titleText) &&
      LATIN_LETTER.test(titleText)
    );
  }
  const fullText = nodeText(paragraph).trim();
  return (
    fullText.length > 0 &&
    !HAN_CHARACTER.test(fullText) &&
    LATIN_LETTER.test(fullText)
  );
}

/**
 * 按当前界面语言投影单条双语更新日志（中文保留主段落，非中文投影缩进英文子段落）。
 * 兼容标准 `**加粗标题**` 双语条目以及历史无加粗双语嵌套条目。
 *
 * @param item - 顶层列表项 AST 节点
 * @param chinese - 当前界面是否为中文环境
 * @returns 无返回值，直接就地改写节点子节点
 * @throws {never} 本函数不主动抛出异常
 */
function projectEntry(item: MarkdownNode, chinese: boolean): void {
  const [primary, translations, ...shared] = item.children ?? [];
  if (
    primary?.type !== "paragraph" ||
    !HAN_CHARACTER.test(nodeText(primary)) ||
    translations?.type !== "list" ||
    translations.children?.length !== 1
  ) {
    return;
  }

  const translated = translations.children[0];
  const paragraph = translated.children?.[0];
  if (!isEnglishTranslationParagraph(paragraph)) {
    return;
  }

  if (chinese) {
    item.children = [primary, ...shared];
  } else {
    item.children = [...(translated.children ?? []), ...shared];
  }
}

function styleEntry(item: MarkdownNode): void {
  item.data = { ...item.data, hProperties: { dataReleaseEntry: "true" } };
  const [paragraph, ...blocks] = item.children ?? [];
  if (paragraph?.type !== "paragraph") return;
  const [title, ...body] = paragraph.children ?? [];
  if (title?.type !== "strong" || body.length === 0) return;
  const first = body[0];
  if (first.type === "text" && first.value) {
    first.value = first.value.replace(/^[\s:：]+/u, "");
  }
  // Separate title/body paragraphs must survive Markdown's tight-list rendering.
  item.spread = true;
  item.children = [
    {
      type: "paragraph",
      data: { hProperties: { dataReleaseTitle: "true" } },
      children: [title],
    },
    { ...paragraph, children: body },
    ...blocks,
  ];
}

/**
 * 在顶层 AST 节点列表中查找独立的 `<!-- lang:zh -->` 分语标记索引。
 * 代码块内的同名文本节点类型为 `code`，不会触发误匹配。
 *
 * @param children - 文档顶层子节点列表
 * @returns 首个匹配 `<!-- lang:zh -->` 的索引，未找到时返回 `-1`
 * @throws {never} 本函数不主动抛出异常
 */
function findLangZhMarkerIndex(children: MarkdownNode[]): number {
  for (let index = 0; index < children.length; index += 1) {
    const node = children[index];
    if (
      node.type === "html" &&
      typeof node.value === "string" &&
      LANG_ZH_MARKER_PATTERN.test(node.value)
    ) {
      return index;
    }
  }
  return -1;
}

/**
 * 判断节点是否为版本标题（如 `## [0.6.5] - 2026-12-15`），便于中英文切分时共享版本头。
 *
 * @param node - 待检测的 AST 节点
 * @returns 是否为二级版本标题
 * @throws {never} 本函数不主动抛出异常
 */
function isVersionHeadingNode(node: MarkdownNode | undefined): boolean {
  if (node?.type !== "heading" || node.depth !== 2) {
    return false;
  }
  return VERSION_HEADING_PATTERN.test(nodeText(node).trim());
}

/**
 * 解析整块分语模式下的分类图标键（同时支持英文与中文常见标题，不强制要求白名单）。
 *
 * @param headingText - 原始标题文本
 * @returns 命中的 `ReleaseCategory` 或 `undefined`
 * @throws {never} 本函数不主动抛出异常
 */
function resolveBlockCategory(
  headingText: string,
): ReleaseCategory | undefined {
  const trimmed = headingText.trim();
  const lower = trimmed.toLowerCase();
  if (Object.hasOwn(RELEASE_CATEGORIES, lower)) {
    return RELEASE_CATEGORIES[lower];
  }
  if (Object.hasOwn(CHINESE_RELEASE_CATEGORIES, trimmed)) {
    return CHINESE_RELEASE_CATEGORIES[trimmed];
  }
  const parts = trimmed.split(/\s+\/\s+/);
  if (parts.length === 2) {
    const englishPart = parts[1].toLowerCase();
    if (Object.hasOwn(RELEASE_CATEGORIES, englishPart)) {
      return RELEASE_CATEGORIES[englishPart];
    }
  }
  return undefined;
}

/**
 * 按 `<!-- lang:zh -->` 整块切分上英下中更新日志，并保留分类图标与卡片条目样式。
 *
 * @param tree - Markdown 根节点
 * @param markerIndex - `<!-- lang:zh -->` 节点在 `tree.children` 中的索引
 * @param chinese - 当前界面是否为中文环境
 * @returns 无返回值，直接就地更新 `tree.children`
 * @throws {never} 本函数不主动抛出异常
 */
function applyBlockSplitLocalization(
  tree: MarkdownNode,
  markerIndex: number,
  chinese: boolean,
): void {
  const children = tree.children ?? [];
  const englishNodes = children.slice(0, markerIndex);
  const chineseNodes = children.slice(markerIndex + 1);

  while (
    englishNodes.length > 0 &&
    englishNodes[englishNodes.length - 1].type === "thematicBreak"
  ) {
    englishNodes.pop();
  }
  while (
    chineseNodes.length > 0 &&
    chineseNodes[0].type === "thematicBreak"
  ) {
    chineseNodes.shift();
  }

  let selectedNodes: MarkdownNode[];
  if (chinese) {
    selectedNodes = [...chineseNodes];
    if (
      isVersionHeadingNode(englishNodes[0]) &&
      !isVersionHeadingNode(selectedNodes[0])
    ) {
      selectedNodes.unshift(englishNodes[0]);
    }
  } else {
    selectedNodes = [...englishNodes];
  }

  let insideSection = false;
  for (const node of selectedNodes) {
    if (node.type === "heading") {
      if (node.depth === undefined || node.depth >= 3) {
        insideSection = true;
        const category = resolveBlockCategory(nodeText(node));
        if (category !== undefined) {
          node.data = {
            ...node.data,
            hProperties: { dataReleaseCategory: category },
          };
        }
      }
    } else if (node.type === "list" && insideSection) {
      node.data = {
        ...node.data,
        hProperties: { dataReleaseEntries: "true" },
      };
      for (const item of node.children ?? []) {
        styleEntry(item);
      }
    }
  }

  tree.children = selectedNodes;
}

/**
 * Remark 更新日志本地化插件：
 * - 优先识别 `<!-- lang:zh -->` 整块分语结构（`0.6.5+` 上英下中规范）；
 * - 若不存在该标记，则回退至 `<= 0.6.4` 历史逐条双语投影逻辑。
 *
 * @param options - 目标语言与分类标题翻译回调
 * @returns Remark AST 转换函数
 * @throws {never} 本函数不主动抛出异常
 */
export function remarkLocalizeReleaseNotes(
  options: ReleaseNotesLocale,
): (tree: MarkdownNode) => void {
  return (tree) => {
    const children = tree.children ?? [];
    const markerIndex = findLangZhMarkerIndex(children);
    if (markerIndex >= 0) {
      applyBlockSplitLocalization(tree, markerIndex, options.chinese);
      return;
    }

    let bilingualCategory = false;
    let recognizedCategory = false;
    for (const node of children) {
      if (node.type === "heading") {
        const title = nodeText(node).trim();
        const parts = title.split(/\s+\/\s+/);
        const sourceCategory = parts[parts.length - 1].toLowerCase();
        let category: ReleaseCategory | undefined;
        if (Object.hasOwn(RELEASE_CATEGORIES, sourceCategory)) {
          category = RELEASE_CATEGORIES[sourceCategory];
        }
        bilingualCategory = Boolean(
          category && parts.length === 2 && HAN_CHARACTER.test(parts[0]),
        );
        recognizedCategory = Boolean(category);
        if (category) {
          node.data = {
            ...node.data,
            hProperties: { dataReleaseCategory: category },
          };
          node.children = [
            { type: "text", value: options.categoryLabel(category) },
          ];
        }
      } else if (node.type === "list" && recognizedCategory) {
        node.data = {
          ...node.data,
          hProperties: { dataReleaseEntries: "true" },
        };
        for (const item of node.children ?? []) {
          if (bilingualCategory) projectEntry(item, options.chinese);
          styleEntry(item);
        }
      }
    }
  };
}
