const SEMVER_PATTERN = /^\d+\.\d+\.\d+(?:-(?:alpha|beta|rc)\.\d+)?$/;
const HAN_CHARACTER_PATTERN = /\p{Script=Han}/u;
const LATIN_LETTER_PATTERN = /[A-Za-z]/;
const ALLOWED_LEGACY_CATEGORY_HEADINGS = new Set([
  "### 新功能 / Features",
  "### 改进 / Improvements",
  "### 问题修复 / Fixes",
  "### 安全 / Security",
  "### 维护 / Maintenance",
  "### 升级说明 / Upgrade notes",
]);
const CHINESE_BOLD_ENTRY_PATTERN = /^- \*\*([^*]+)\*\*[：:]\s*\S/;
const ENGLISH_BOLD_SUBENTRY_PATTERN = /^  - \*\*([^*]+)\*\*:\s*\S/;
const BLOCK_SPLIT_LANG_ZH_MARKER = /^\s*<!--\s*lang:zh\s*-->\s*$/i;

/**
 * 判断 SemVer 版本号是否大于等于 `0.6.4`（严格遵循 SemVer，`0.6.4-beta.1 < 0.6.4`）。
 *
 * @param {string} version 符合 `SEMVER_PATTERN` 的版本号
 * @returns {boolean} 是否应纳入更新日志格式守卫
 * @throws {Error} 本函数不主动抛出异常
 */
export function isVersionAtLeast064(version) {
  const [corePart] = version.split("-");
  const [majorStr, minorStr, patchStr] = corePart.split(".");
  const major = Number(majorStr);
  const minor = Number(minorStr);
  const patch = Number(patchStr);

  if (major !== 0) {
    return major > 0;
  }
  if (minor !== 6) {
    return minor > 6;
  }
  if (patch !== 4) {
    return patch > 4;
  }
  return !version.includes("-");
}

/**
 * 判断 SemVer 版本号是否属于 `0.6.5` 及之后版本（含 `0.6.5-beta.1` 等预发布版本），
 * 这些版本强制要求使用 `<!-- lang:zh -->` 上英下中整块分语格式。
 *
 * @param {string} version 符合 `SEMVER_PATTERN` 的版本号
 * @returns {boolean} 是否应执行 `0.6.5+` 整块分语守卫
 * @throws {Error} 本函数不主动抛出异常
 */
export function isVersionAtLeast065(version) {
  const [corePart] = version.split("-");
  const [majorStr, minorStr, patchStr] = corePart.split(".");
  const major = Number(majorStr);
  const minor = Number(minorStr);
  const patch = Number(patchStr);

  if (major !== 0) {
    return major > 0;
  }
  if (minor !== 6) {
    return minor > 6;
  }
  return patch >= 5;
}

/**
 * 收集单语分块中的有效正文（跳过代码块、空行与 `---` 分隔线）。
 *
 * @param {string[]} segmentLines 分块行数组
 * @returns {{ text: string; hasStructure: boolean }} 正文聚合与是否包含标题/条目
 * @throws {Error} 本函数不主动抛出异常
 */
function collectSegmentProse(segmentLines) {
  const proseLines = [];
  let hasStructure = false;
  let fenced = false;

  for (const rawLine of segmentLines) {
    const trimmed = rawLine.trim();
    if (trimmed.startsWith("```")) {
      fenced = !fenced;
      continue;
    }
    if (fenced || trimmed.length === 0 || trimmed === "---") {
      continue;
    }
    if (rawLine.startsWith("### ") || rawLine.startsWith("- ")) {
      hasStructure = true;
    }
    proseLines.push(trimmed);
  }

  return { text: proseLines.join("\n"), hasStructure };
}

/**
 * 校验 `0.6.5+` 版本的整块分语更新日志（上英下中 + 独立 `<!-- lang:zh -->` 标记）。
 *
 * @param {string} label 版本标签
 * @param {string[]} lines 章节正文行数组
 * @returns {string[]} 违规说明列表
 * @throws {Error} 本函数不主动抛出异常
 */
function validateBlockSplitSection(label, lines) {
  const violations = [];
  let inCodeFence = false;
  let markerLineIndex = -1;

  for (let index = 0; index < lines.length; index += 1) {
    const trimmed = lines[index].trim();
    if (trimmed.startsWith("```")) {
      inCodeFence = !inCodeFence;
      continue;
    }
    if (inCodeFence) {
      continue;
    }
    if (BLOCK_SPLIT_LANG_ZH_MARKER.test(trimmed)) {
      if (markerLineIndex >= 0) {
        violations.push(`[${label}] 仅允许包含一个 <!-- lang:zh --> 分语标记`);
      } else {
        markerLineIndex = index;
      }
    }
  }

  if (markerLineIndex < 0) {
    violations.push(
      `[${label}] 0.6.5+ 版本更新日志必须包含独立一行 <!-- lang:zh -->（上英下中整块分语）`,
    );
    return violations;
  }

  const englishPart = collectSegmentProse(lines.slice(0, markerLineIndex));
  const chinesePart = collectSegmentProse(lines.slice(markerLineIndex + 1));

  if (englishPart.text.length === 0 || !englishPart.hasStructure) {
    violations.push(
      `[${label}] <!-- lang:zh --> 上半英文块不能为空且须包含分类或条目`,
    );
  } else {
    if (!LATIN_LETTER_PATTERN.test(englishPart.text)) {
      violations.push(`[${label}] <!-- lang:zh --> 上半英文块必须包含有效英文正文`);
    }
    if (HAN_CHARACTER_PATTERN.test(englishPart.text)) {
      violations.push(`[${label}] <!-- lang:zh --> 上半英文块严禁混入中文字符`);
    }
  }

  if (chinesePart.text.length === 0 || !chinesePart.hasStructure) {
    violations.push(
      `[${label}] <!-- lang:zh --> 下半中文块不能为空且须包含分类或条目`,
    );
  } else if (!HAN_CHARACTER_PATTERN.test(chinesePart.text)) {
    violations.push(`[${label}] <!-- lang:zh --> 下半中文块必须包含有效中文正文`);
  }

  return violations;
}

/**
 * 校验 `0.6.4` 历史逐条双语白名单结构（兼容 `0.6.2`/`0.6.3` 老客户端）。
 *
 * @param {string} label 版本标签
 * @param {string[]} lines 章节正文行数组
 * @returns {string[]} 违规说明列表
 * @throws {Error} 本函数不主动抛出异常
 */
function validateLegacyInterleavedSection(label, lines) {
  const violations = [];
  let inCodeFence = false;
  let currentCategory = null;
  let categoryCount = 0;
  let entriesInCategory = 0;

  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const rawLine = lines[lineIndex];
    const trimmed = rawLine.trim();

    if (trimmed.startsWith("```")) {
      inCodeFence = !inCodeFence;
      continue;
    }
    if (inCodeFence || trimmed.length === 0) {
      continue;
    }

    if (rawLine.startsWith("### ")) {
      if (currentCategory !== null && entriesInCategory === 0) {
        violations.push(`[${label}] 分类 "${currentCategory}" 缺少更新条目`);
      }
      if (!ALLOWED_LEGACY_CATEGORY_HEADINGS.has(trimmed)) {
        violations.push(
          `[${label}] 非白名单分类标题 "${trimmed}"（允许：${[...ALLOWED_LEGACY_CATEGORY_HEADINGS].join(" / ")}）`,
        );
      }
      currentCategory = trimmed;
      categoryCount += 1;
      entriesInCategory = 0;
      continue;
    }

    if (rawLine.startsWith("- ")) {
      if (currentCategory === null) {
        violations.push(`[${label}] 条目未归属任何三级分类标题: ${trimmed}`);
      }
      const zhMatch = CHINESE_BOLD_ENTRY_PATTERN.exec(rawLine);
      if (zhMatch === null || !HAN_CHARACTER_PATTERN.test(zhMatch[1])) {
        violations.push(
          `[${label}] 中文主条目必须使用 "- **中文短标题**：中文说明" 格式: ${trimmed}`,
        );
      }

      const nextLine = lines[lineIndex + 1] ?? "";
      const enMatch = ENGLISH_BOLD_SUBENTRY_PATTERN.exec(nextLine);
      if (
        enMatch === null ||
        HAN_CHARACTER_PATTERN.test(enMatch[1]) ||
        !LATIN_LETTER_PATTERN.test(enMatch[1])
      ) {
        violations.push(
          `[${label}] 中文条目 "${trimmed.slice(0, 48)}" 下方必须紧跟 2 空格缩进英文加粗子条目 "- **English Title**: English description"`,
        );
        if (/^\s+- /.test(nextLine)) {
          lineIndex += 1;
        }
      } else {
        lineIndex += 1;
      }
      entriesInCategory += 1;
      continue;
    }

    if (/^\s+- /.test(rawLine)) {
      violations.push(`[${label}] 出现未与中文主条目配对的缩进子条目: ${trimmed}`);
    }
  }

  if (categoryCount === 0) {
    violations.push(`[${label}] 缺少任何白名单三级分类标题`);
  } else if (currentCategory !== null && entriesInCategory === 0) {
    violations.push(`[${label}] 分类 "${currentCategory}" 缺少更新条目`);
  }

  return violations;
}

/**
 * 校验 `CHANGELOG.md` 中 `0.6.4` 及之后版本章节的格式契约：
 * - `0.6.5+` 强制校验 `<!-- lang:zh -->` 上英下中整块分语结构；
 * - `0.6.4` 维持历史双语分类白名单与双语加粗条目结构；
 * - `<= 0.6.3` 与 `0.6.4-beta.1` 历史存档保持跳过。
 *
 * @param {string} changelogContent `CHANGELOG.md` 全文
 * @returns {{ checkedVersions: string[]; violations: string[] }} 已检版本列表与违规说明列表
 * @throws {Error} 本函数不主动抛出异常
 */
export function validateChangelogReleaseFormat(changelogContent) {
  const headingMatches = [
    ...changelogContent.matchAll(/^## \[([^\]\r\n]+)\].*$/gm),
  ];
  const checkedVersions = [];
  const violations = [];

  for (let idx = 0; idx < headingMatches.length; idx += 1) {
    const label = headingMatches[idx][1].trim();
    if (label === "Unreleased" || !SEMVER_PATTERN.test(label)) {
      continue;
    }
    if (!isVersionAtLeast064(label)) {
      continue;
    }

    checkedVersions.push(label);
    const startOffset =
      headingMatches[idx].index + headingMatches[idx][0].length;
    let endOffset = changelogContent.length;
    if (idx + 1 < headingMatches.length) {
      endOffset = headingMatches[idx + 1].index;
    }
    const sectionBody = changelogContent.slice(startOffset, endOffset);
    const lines = sectionBody.split(/\r?\n/);

    if (isVersionAtLeast065(label)) {
      violations.push(...validateBlockSplitSection(label, lines));
    } else {
      violations.push(...validateLegacyInterleavedSection(label, lines));
    }
  }

  return { checkedVersions, violations };
}
