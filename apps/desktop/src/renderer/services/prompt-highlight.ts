import { normalizeSearchText } from "./prompt-filter";

export interface HighlightSegment {
  text: string;
  highlighted: boolean;
}

interface SourceRange {
  start: number;
  end: number;
}

const GRAPHEMES = new Intl.Segmenter(undefined, { granularity: "grapheme" });
// 仅对单个 UTF-16 单元且折叠后等长的字素直接取下标。排除 CRLF、组合符与兼容汉字。
const SINGLE_UNIT_TEXT = /^[\t\n -~\u3400-\u4DBF\u4E00-\u9FFF]+$/;
const MAX_QUERY_LENGTH = 128;
const MAX_TERM_LENGTH = 64;
const MAX_TERMS = 20;
const INCOMPLETE_TERM = /\S+$/;
const WHITESPACE = /\s+/;

/**
 * 按筛选器的规范化结果去重，但保留原词，避免小写转换后再次 NFC 改变字形。
 *
 * @param terms - 按输入顺序排列的关键词
 * @returns 规范化词到原词的映射，限制每条记录的匹配开销
 * @throws {never} 本函数不主动抛出异常
 */
function collectTerms(terms: string[]): Map<string, string> {
  const unique = new Map<string, string>();
  for (const term of terms) {
    const key = normalizeSearchText(term);
    if (key.length > 0 && key.length <= MAX_TERM_LENGTH) {
      unique.set(key, term);
    }

    if (unique.size === MAX_TERMS) {
      break;
    }
  }

  return unique;
}

/**
 * 列表与快捷搜索共享展示上限，仅保留完整词，不将相邻词拼成额外的命中。
 *
 * @param searchQuery - 搜索框输入
 * @returns 去重后的完整关键词
 * @throws {never} 本函数不主动抛出异常
 */
export function getHighlightTerms(searchQuery: string): string[] {
  let query = (searchQuery ?? "").trim().normalize();
  if (query.length > MAX_QUERY_LENGTH) {
    // 多看一个字符，防止把边界处的半个词当成完整关键词。
    query = query
      .slice(0, MAX_QUERY_LENGTH + 1)
      .replace(INCOMPLETE_TERM, "")
      .trimEnd();
  }

  return Array.from(collectTerms(query.split(WHITESPACE)).values());
}

/**
 * 各词独立查找，同一起点仅记录最长命中。按位置扫描即可合并交叠范围，
 * 避免大量重复命中时为每个词创建区间对象并排序。相邻命中保持分开。
 *
 * @param folded - 已规范化的展示文本
 * @param terms - 已去重且长度受限的规范化词元
 * @returns 按起点递增的不重叠半开区间
 * @throws {never} 本函数不主动抛出异常
 */
function* findRanges(
  folded: string,
  terms: Iterable<string>,
): Generator<SourceRange> {
  // 词长上限为 64 个 UTF-16 单元，每个起点只需一个字节。无命中时不分配。
  let lengths: Uint8Array | undefined;
  let first = folded.length;
  let last = 0;
  for (const term of terms) {
    let start = folded.indexOf(term);
    if (start === -1) {
      continue;
    }

    lengths ??= new Uint8Array(folded.length);
    first = Math.min(first, start);
    while (start !== -1) {
      last = Math.max(last, start);
      lengths[start] = Math.max(lengths[start], term.length);
      start = folded.indexOf(term, start + term.length);
    }
  }

  if (!lengths) {
    return;
  }

  let start = first;
  let end = start + lengths[start];
  for (let index = start + 1; index <= last; index += 1) {
    if (lengths[index] === 0) {
      continue;
    }

    if (index >= end) {
      yield {
        start,
        end,
      };
      start = index;
    }

    end = Math.max(end, index + lengths[index]);
  }

  yield {
    start,
    end,
  };
}

/**
 * 按命中顺序将规范化文本的 UTF-16 位置映射回原文字素。只向前遍历，
 * 避免对每次命中重新规范化整个前缀，也无需为长正文保存逐字符索引表。
 *
 * @param text - 未经转换的原文
 * @returns 接受非递减位置并返回完整字素范围的查询函数
 * @throws {RangeError} 查询位置超出规范化文本时抛出
 */
function createSourceLookup(text: string): (offset: number) => SourceRange {
  if (SINGLE_UNIT_TEXT.test(text)) {
    return (offset: number): SourceRange => ({
      start: offset,
      end: offset + 1,
    });
  }

  const iterator = GRAPHEMES.segment(text)[Symbol.iterator]();
  let foldedEnd = 0;
  let current: SourceRange = {
    start: 0,
    end: 0,
  };

  return (offset: number): SourceRange => {
    while (offset >= foldedEnd) {
      const next = iterator.next();
      if (next.done) {
        throw new RangeError("Search offset exceeds normalized text");
      }

      const { segment, index } = next.value;
      foldedEnd += normalizeSearchText(segment).length;
      current = {
        start: index,
        end: index + segment.length,
      };
    }

    return current;
  };
}

/**
 * 用筛选器的大小写和 NFC 规则匹配字面关键词，按原文范围输出不重叠片段。
 * 同一字素可能折叠成多个字符，重叠部分仅输出一次。
 *
 * @param text - 展示原文
 * @param terms - 待高亮的关键词
 * @returns 可直接作为 React 文本节点渲染的片段
 * @throws {RangeError} 规范化后的匹配位置与原文字素无法对应时抛出
 */
export function splitPromptHighlightSegments(
  text: string,
  terms: string[],
): HighlightSegment[] {
  const keywords = collectTerms(terms);
  if (!text || keywords.size === 0) {
    return [
      {
        text,
        highlighted: false,
      },
    ];
  }

  const matches = findRanges(normalizeSearchText(text), keywords.keys());
  const parts: HighlightSegment[] = [];
  let lookup: ((offset: number) => SourceRange) | undefined;
  let cursor = 0;

  for (const match of matches) {
    lookup ??= createSourceLookup(text);
    const start = lookup(match.start).start;
    const end = lookup(match.end - 1).end;

    if (start < cursor) {
      parts[parts.length - 1].text += text.slice(cursor, end);
    } else {
      if (start > cursor) {
        parts.push({
          text: text.slice(cursor, start),
          highlighted: false,
        });
      }

      parts.push({
        text: text.slice(start, end),
        highlighted: true,
      });
    }

    cursor = end;
  }

  if (cursor < text.length) {
    parts.push({
      text: text.slice(cursor),
      highlighted: false,
    });
  }

  return parts;
}
