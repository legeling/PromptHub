import fs from "node:fs";
import path from "node:path";

import ts from "typescript";
import { describe, expect, it } from "vitest";

import de from "../../../src/renderer/i18n/locales/de.json";
import en from "../../../src/renderer/i18n/locales/en.json";
import es from "../../../src/renderer/i18n/locales/es.json";
import fr from "../../../src/renderer/i18n/locales/fr.json";
import ja from "../../../src/renderer/i18n/locales/ja.json";
import zhTW from "../../../src/renderer/i18n/locales/zh-TW.json";
import zh from "../../../src/renderer/i18n/locales/zh.json";
import { withAgentDeepSeekHarnessMessages } from "../../../src/renderer/i18n/locales/agent-deepseek-harness";
import { withAgentDefinitionMessages } from "../../../src/renderer/i18n/locales/agent-definitions";

type SupportedLocale = "zh" | "en" | "zh-TW" | "ja" | "de" | "es" | "fr";

type LocaleBundle = Record<string, unknown>;

const RENDERER_SRC_DIR = path.resolve(process.cwd(), "src/renderer");
const LOCALES_DIR = path.resolve(RENDERER_SRC_DIR, "i18n/locales");

const PLURAL_SUFFIX_PATTERN = /_(?:zero|one|two|few|many|other)$/;
const PLACEHOLDER_PATTERN = /\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g;
const I18NEXT_PLURAL_SUFFIXES = [
  "_zero",
  "_one",
  "_two",
  "_few",
  "_many",
  "_other",
] as const;

/**
 * 英文语言包必须保留的 i18next 单复数键，防止误删 _one 导致单数计数回退
 */
const REQUIRED_EN_PLURAL_KEYS = [
  "recovery.pluginCount_one",
  "recovery.pluginCount_other",
] as const;

/**
 * 面向用户展示 Prompt 模板变量写法的教学文案（文本中的花括号是示例语法而非 i18next 传参插值）
 */
const PROMPT_TEMPLATE_SYNTAX_EXAMPLE_KEYS = new Set<string>([
  "prompt.variableHint",
  "prompt.userPromptPlaceholder",
  "prompt.variableTipContent",
]);

/**
 * 已完成人话化收口的高频中文词条与淘汰工程黑话对照，防止旧工程腔回流
 */
const RETIRED_ZH_JARGON_CHECKS: ReadonlyArray<{
  key: string;
  forbiddenPattern: RegExp;
}> = [
  {
    key: "settings.skillTagFilterIncludeFrontmatterTitle",
    forbiddenPattern: /frontmatter/i,
  },
  {
    key: "settings.githubTokenScopeHint",
    forbiddenPattern: /\bscope\b/i,
  },
  {
    key: "settings.backupMissingForUpgrade",
    forbiddenPattern: /本地快照/,
  },
  {
    key: "settings.upgradeBackupsDesc",
    forbiddenPattern: /回滚点|快照/,
  },
  {
    key: "settings.upgradeBackupRestoreAction",
    forbiddenPattern: /回滚到此快照/,
  },
  {
    key: "syncReview.unsupported",
    forbiddenPattern: /条件写入/,
  },
  {
    key: "toast.importRolledBack",
    forbiddenPattern: /安全快照/,
  },
  {
    key: "plugin.confirmSourceOverwriteMessage",
    forbiddenPattern: /Plugin package/i,
  },
  {
    key: "plugin.packageCheckMissingPackage",
    forbiddenPattern: /\bPackage\b/,
  },
  {
    key: "plugin.packageCheckOk",
    forbiddenPattern: /\bPackage\b/,
  },
  {
    key: "plugin.sharedDirectoryHint",
    forbiddenPattern: /插件包/,
  },
  {
    key: "mcp.emptyOfficialStoreHint",
    forbiddenPattern: /MCP Registry/,
  },
  {
    key: "skill.customStoresHint",
    forbiddenPattern: /manifest|registry/i,
  },
];

/**
 * 最左侧一级模块导航栏的 6 个固定英文标签，全部 7 种语言必须严格一致，防止文案润色误译。
 */
const PRIMARY_NAV_MODULE_LABELS: ReadonlyArray<{
  readonly key: string;
  readonly expected: string;
}> = [
  {
    key: "common.prompts",
    expected: "Prompts",
  },
  {
    key: "agents.title",
    expected: "Agents",
  },
  {
    key: "common.skills",
    expected: "Skills",
  },
  {
    key: "mcp.title",
    expected: "MCP",
  },
  {
    key: "plugin.title",
    expected: "Plugins",
  },
  {
    key: "rules.title",
    expected: "Rules",
  },
];

/**
 * 简/繁中 Plugin 模块核心导航与社区分享入口词条守卫，防止再次回退为「插件 / 外掛」混用。
 */
const ZH_PLUGIN_TERM_GUARDS: ReadonlyArray<{
  readonly key: string;
  readonly expected: string;
}> = [
  {
    key: "plugin.myPlugins",
    expected: "我的 Plugin",
  },
  {
    key: "plugin.pluginStore",
    expected: "Plugin 商店",
  },
  {
    key: "communityShare.storeEntry.sharePlugin",
    expected: "分享我的 Plugin",
  },
];

const ZH_PLUGIN_GUARD_LOCALES: readonly SupportedLocale[] = [
  "zh",
  "zh-TW",
];

const RAW_LOCALES: Record<SupportedLocale, { agents: object }> = {
  zh,
  en,
  "zh-TW": zhTW,
  ja,
  de,
  es,
  fr,
};

const SUPPORTED_LOCALES: readonly SupportedLocale[] = [
  "zh",
  "en",
  "zh-TW",
  "ja",
  "de",
  "es",
  "fr",
];

/**
 * 判断值是否为可递归展开的纯对象节点
 */
function isRecord(value: unknown): value is LocaleBundle {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 将嵌套语言包扁平化为点分隔叶键映射
 */
function flattenLocaleLeaves(
  source: LocaleBundle,
  prefix = "",
  result = new Map<string, unknown>(),
): Map<string, unknown> {
  for (const [key, child] of Object.entries(source)) {
    let nextPath = key;
    if (prefix.length > 0) {
      nextPath = `${prefix}.${key}`;
    }
    if (isRecord(child)) {
      flattenLocaleLeaves(child, nextPath, result);
    } else {
      result.set(nextPath, child);
    }
  }
  return result;
}

/**
 * 按运行时真实组装路径合并动态注入的 Agent 定义与 DeepSeek Harness 文案
 */
function buildRuntimeLocaleLeaves(
  locale: SupportedLocale,
): Map<string, unknown> {
  const merged = withAgentDeepSeekHarnessMessages(
    locale,
    withAgentDefinitionMessages(locale, RAW_LOCALES[locale]),
  );
  return flattenLocaleLeaves(merged);
}

/**
 * 递归列出渲染进程中除语言包目录外的全部 TypeScript 源文件
 */
function collectRendererSourceFiles(
  directory: string,
  collected: string[] = [],
): string[] {
  const entries = fs.readdirSync(directory, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      if (fullPath !== LOCALES_DIR) {
        collectRendererSourceFiles(fullPath, collected);
      }
      continue;
    }
    if (
      (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx")) &&
      !entry.name.endsWith(".d.ts")
    ) {
      collected.push(fullPath);
    }
  }
  return collected;
}

/**
 * 判断调用表达式是否为静态翻译调用 `t(...)` 或 `<obj>.t(...)`
 */
function isTranslateCallExpression(node: ts.CallExpression): boolean {
  const callee = node.expression;
  if (ts.isIdentifier(callee)) {
    return callee.text === "t";
  }
  if (ts.isPropertyAccessExpression(callee)) {
    return callee.name.text === "t";
  }
  return false;
}

/**
 * 通过 TypeScript AST 提取渲染进程全部静态 `t("...")` 键及其源码定位
 */
function collectStaticTranslationCalls(): Map<string, string[]> {
  const callsByKey = new Map<string, string[]>();
  const sourceFiles = collectRendererSourceFiles(RENDERER_SRC_DIR);

  for (const filePath of sourceFiles) {
    const sourceText = fs.readFileSync(filePath, "utf8");
    let scriptKind = ts.ScriptKind.TS;
    if (filePath.endsWith(".tsx")) {
      scriptKind = ts.ScriptKind.TSX;
    }
    const sourceFile = ts.createSourceFile(
      filePath,
      sourceText,
      ts.ScriptTarget.Latest,
      true,
      scriptKind,
    );
    const relativePath = path.relative(RENDERER_SRC_DIR, filePath);

    const visit = (node: ts.Node): void => {
      if (
        ts.isCallExpression(node) &&
        isTranslateCallExpression(node) &&
        node.arguments.length >= 1
      ) {
        const firstArg = node.arguments[0];
        if (
          ts.isStringLiteral(firstArg) ||
          ts.isNoSubstitutionTemplateLiteral(firstArg)
        ) {
          const key = firstArg.text;
          const { line } = sourceFile.getLineAndCharacterOfPosition(
            firstArg.getStart(sourceFile),
          );
          const locations = callsByKey.get(key);
          const location = `${relativePath}:${line + 1}`;
          if (locations) {
            locations.push(location);
          } else {
            callsByKey.set(key, [location]);
          }
        }
      }
      ts.forEachChild(node, visit);
    };

    visit(sourceFile);
  }

  return callsByKey;
}

/**
 * 检查键在指定语言叶键集合中是否存在（支持直接键或合法 i18next 复数键）
 */
function hasResolvedLocaleKey(
  leaves: Map<string, unknown>,
  key: string,
): boolean {
  if (leaves.has(key)) {
    return true;
  }
  for (const suffix of I18NEXT_PLURAL_SUFFIXES) {
    if (leaves.has(`${key}${suffix}`)) {
      return true;
    }
  }
  return false;
}

/**
 * 解析原始 JSON 文本的 AST，递归检测每个对象同层是否存在重复键（防止 JSON.parse 静默覆盖）
 */
function findDuplicateJsonObjectKeys(
  fileName: string,
  rawJson: string,
): string[] {
  const jsonSource = ts.parseJsonText(fileName, rawJson);
  const duplicates: string[] = [];

  const visitObject = (
    node: ts.ObjectLiteralExpression,
    prefix: string,
  ): void => {
    const seenKeys = new Set<string>();
    for (const prop of node.properties) {
      if (!ts.isPropertyAssignment(prop)) {
        continue;
      }
      let keyName = "";
      if (ts.isStringLiteral(prop.name) || ts.isIdentifier(prop.name)) {
        keyName = prop.name.text;
      } else {
        continue;
      }
      let nextPath = keyName;
      if (prefix.length > 0) {
        nextPath = `${prefix}.${keyName}`;
      }
      if (seenKeys.has(keyName)) {
        const { line } = jsonSource.getLineAndCharacterOfPosition(
          prop.name.getStart(jsonSource),
        );
        duplicates.push(`${fileName}:${line + 1} duplicate key "${nextPath}"`);
      } else {
        seenKeys.add(keyName);
      }
      if (ts.isObjectLiteralExpression(prop.initializer)) {
        visitObject(prop.initializer, nextPath);
      }
    }
  };

  const rootStatement = jsonSource.statements[0];
  if (
    rootStatement &&
    ts.isExpressionStatement(rootStatement) &&
    ts.isObjectLiteralExpression(rootStatement.expression)
  ) {
    visitObject(rootStatement.expression, "");
  }

  return duplicates;
}

/**
 * 提取文案中所有去重排序后的 `{{placeholder}}` 变量名
 */
function extractPlaceholders(text: string): string[] {
  const names = new Set<string>();
  for (const match of text.matchAll(PLACEHOLDER_PATTERN)) {
    if (match[1]) {
      names.add(match[1]);
    }
  }
  return [...names].sort();
}

describe("i18n completeness static guard", () => {
  const runtimeLeavesByLocale = new Map<SupportedLocale, Map<string, unknown>>();
  const rawLeavesByLocale = new Map<SupportedLocale, Map<string, unknown>>();

  for (const locale of SUPPORTED_LOCALES) {
    runtimeLeavesByLocale.set(locale, buildRuntimeLocaleLeaves(locale));
    rawLeavesByLocale.set(locale, flattenLocaleLeaves(RAW_LOCALES[locale]));
  }

  it("ensures every static t() call in renderer exists in all seven locales", () => {
    const staticCalls = collectStaticTranslationCalls();
    expect(staticCalls.size).toBeGreaterThan(3000);

    const missingEntries: string[] = [];
    for (const [key, locations] of staticCalls.entries()) {
      for (const locale of SUPPORTED_LOCALES) {
        const leaves = runtimeLeavesByLocale.get(locale);
        if (!leaves || !hasResolvedLocaleKey(leaves, key)) {
          missingEntries.push(
            `${locale} missing "${key}" (${locations[0]})`,
          );
        }
      }
    }

    expect(missingEntries).toEqual([]);
  });

  it("keeps all seven raw locale JSON trees symmetric and free of empty values", () => {
    const baseLeaves = rawLeavesByLocale.get("zh");
    expect(baseLeaves).toBeDefined();
    if (!baseLeaves) {
      return;
    }
    const baseKeys = [...baseLeaves.keys()].sort();
    const baseKeySet = new Set<string>(baseKeys);

    for (const locale of SUPPORTED_LOCALES) {
      const leaves = rawLeavesByLocale.get(locale);
      expect(leaves, locale).toBeDefined();
      if (!leaves) {
        continue;
      }

      const missingFromLocale: string[] = [];
      for (const key of baseKeys) {
        if (!leaves.has(key)) {
          missingFromLocale.push(`${locale}:${key}`);
        }
      }
      expect(missingFromLocale, `${locale} missing keys`).toEqual([]);

      const unexpectedExtraKeys: string[] = [];
      const invalidValues: string[] = [];
      for (const [key, value] of leaves.entries()) {
        if (typeof value !== "string" || value.trim().length === 0) {
          invalidValues.push(`${locale}:${key}`);
        }
        if (!baseKeySet.has(key)) {
          const pluralBaseKey = key.replace(PLURAL_SUFFIX_PATTERN, "");
          const isValidPluralVariant =
            pluralBaseKey !== key && baseKeySet.has(pluralBaseKey);
          if (!isValidPluralVariant) {
            unexpectedExtraKeys.push(`${locale}:${key}`);
          }
        }
      }

      expect(unexpectedExtraKeys, `${locale} unexpected extra keys`).toEqual(
        [],
      );
      expect(invalidValues, `${locale} empty or non-string values`).toEqual([]);
    }

    const enLeaves = rawLeavesByLocale.get("en");
    expect(enLeaves, "en").toBeDefined();
    if (enLeaves) {
      const missingRequiredEnPlurals: string[] = [];
      for (const requiredKey of REQUIRED_EN_PLURAL_KEYS) {
        if (!enLeaves.has(requiredKey)) {
          missingRequiredEnPlurals.push(requiredKey);
        }
      }
      expect(
        missingRequiredEnPlurals,
        "en required plural keys",
      ).toEqual([]);
    }
  });

  it("rejects duplicate sibling keys in all seven raw locale JSON files", () => {
    const allDuplicates: string[] = [];
    for (const locale of SUPPORTED_LOCALES) {
      const fileName = `${locale}.json`;
      const rawJson = fs.readFileSync(path.join(LOCALES_DIR, fileName), "utf8");
      const fileDuplicates = findDuplicateJsonObjectKeys(fileName, rawJson);
      for (const item of fileDuplicates) {
        allDuplicates.push(item);
      }
    }
    expect(allDuplicates).toEqual([]);
  });

  it("keeps interpolation placeholders identical across all seven locales", () => {
    const baseLeaves = runtimeLeavesByLocale.get("zh");
    expect(baseLeaves).toBeDefined();
    if (!baseLeaves) {
      return;
    }

    const mismatches: string[] = [];
    for (const [key, zhValue] of baseLeaves.entries()) {
      if (
        PROMPT_TEMPLATE_SYNTAX_EXAMPLE_KEYS.has(key) ||
        typeof zhValue !== "string"
      ) {
        continue;
      }
      const expectedVars = extractPlaceholders(zhValue);

      for (const locale of SUPPORTED_LOCALES) {
        const leaves = runtimeLeavesByLocale.get(locale);
        if (!leaves) {
          continue;
        }
        const candidateKeys: string[] = [key];
        for (const suffix of I18NEXT_PLURAL_SUFFIXES) {
          const pluralKey = `${key}${suffix}`;
          if (leaves.has(pluralKey)) {
            candidateKeys.push(pluralKey);
          }
        }

        for (const candidateKey of candidateKeys) {
          const localizedValue = leaves.get(candidateKey);
          if (typeof localizedValue !== "string") {
            continue;
          }
          const actualVars = extractPlaceholders(localizedValue);
          if (JSON.stringify(actualVars) !== JSON.stringify(expectedVars)) {
            mismatches.push(
              `${locale}:${candidateKey} expected [${expectedVars.join(", ")}] got [${actualVars.join(", ")}]`,
            );
          }
        }
      }
    }

    expect(mismatches).toEqual([]);
  });

  it("prevents retired engineering jargon from regressing in zh user-facing copy", () => {
    const zhLeaves = rawLeavesByLocale.get("zh");
    expect(zhLeaves).toBeDefined();
    if (!zhLeaves) {
      return;
    }

    const regressions: string[] = [];
    for (const check of RETIRED_ZH_JARGON_CHECKS) {
      const value = zhLeaves.get(check.key);
      if (typeof value !== "string" || check.forbiddenPattern.test(value)) {
        regressions.push(`${check.key}: ${String(value)}`);
      }
    }

    expect(regressions).toEqual([]);
  });

  it("locks the six primary left-rail navigation module labels to English across all seven locales", () => {
    const mismatches: string[] = [];

    for (const locale of SUPPORTED_LOCALES) {
      const leaves = runtimeLeavesByLocale.get(locale);
      expect(leaves, locale).toBeDefined();
      if (!leaves) {
        continue;
      }

      for (const entry of PRIMARY_NAV_MODULE_LABELS) {
        const actual = leaves.get(entry.key);
        if (actual !== entry.expected) {
          mismatches.push(
            `${locale}:${entry.key} expected "${entry.expected}" got "${String(actual)}"`,
          );
        }
      }
    }

    expect(mismatches).toEqual([]);
  });

  it("keeps Plugin terminology unified in zh and zh-TW navigation and community share entries", () => {
    const mismatches: string[] = [];

    for (const locale of ZH_PLUGIN_GUARD_LOCALES) {
      const leaves = rawLeavesByLocale.get(locale);
      expect(leaves, locale).toBeDefined();
      if (!leaves) {
        continue;
      }

      for (const entry of ZH_PLUGIN_TERM_GUARDS) {
        const actual = leaves.get(entry.key);
        if (actual !== entry.expected) {
          mismatches.push(
            `${locale}:${entry.key} expected "${entry.expected}" got "${String(actual)}"`,
          );
        }
      }
    }

    expect(mismatches).toEqual([]);
  });
});
