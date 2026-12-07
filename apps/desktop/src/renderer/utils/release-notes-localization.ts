// Structural view of the Markdown nodes this remark transform edits; all other
// properties stay on the original nodes so links, images and code remain intact.
interface MarkdownNode {
  type: string;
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

export function remarkLocalizeReleaseNotes(
  options: ReleaseNotesLocale,
): (tree: MarkdownNode) => void {
  return (tree) => {
    let bilingualCategory = false;
    let recognizedCategory = false;
    for (const node of tree.children ?? []) {
      if (node.type === "heading") {
        const title = nodeText(node).trim();
        const parts = title.split(/\s+\/\s+/);
        const sourceCategory = parts[parts.length - 1].toLowerCase();
        const category = Object.hasOwn(RELEASE_CATEGORIES, sourceCategory)
          ? RELEASE_CATEGORIES[sourceCategory]
          : undefined;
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
