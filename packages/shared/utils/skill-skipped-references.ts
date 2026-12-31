import type { SkillSafetyFinding } from "../types/skill";
import { MAX_SKILL_PACKAGE_PATH_LENGTH } from "../constants/skill-package";
import {
  MAX_SKILL_PACKAGE_SECRET_FINDINGS,
  type SkillPackageTextEntry,
} from "./skill-package-policy";

export const SKIPPED_REFERENCE_CODE = "skipped-referenced-file";
const TITLE = "A referenced file wasn’t checked";
const DETAIL =
  "The instructions refer to this file, but the text scan skipped it. Check its contents before following those steps.";

export const SKILL_ENTRY_PATH = "SKILL.md";
const ENTRY_KEY = SKILL_ENTRY_PATH.toLowerCase();

// 解释器前可出现目录分隔符或引号，但不能从文件扩展名或工具名称中间开始匹配。
const RUNNER = String.raw`(?:(?:ba|z|da|k|a|fi)?sh|python[\d.]*|py|node|bun|deno|perl|ruby|php|osascript|pwsh|powershell)(?:\.exe)?`;
const ARGUMENT = String.raw`(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s"'\x60|;&<>()\],，、；：（）【】「」《》。！？]+))`;
const FLAGS = String.raw`(?:-[\w-]+[ \t]+){0,8}`;
const OPTION_WITH_VALUE = /^(?:-ExecutionPolicy|-[eux]*o)$/u;
const RUN_OPTIONS = String.raw`(?:-(?:ExecutionPolicy|[eux]*o)[ \t]+[a-z]+[ \t]+)?`;
const SHELL_COMMAND =
  /(?<![.\w-])(?:ba|z|da|k|a|fi)?sh(?:\.exe)?[ \t]+-[a-z]*c[ \t]+(?=["'])/giu;
// 仅这些运行时把 run 解释为子命令。其他解释器会把 run 本身当作脚本路径。
const RUN_TOOL = String.raw`(?:bun|deno)(?:\.exe)?`;
const CONFIG_RUN_TOOL = new RegExp(
  String.raw`(?:^|[\\/])` + RUN_TOOL + "$",
  "iu",
);
const EXECUTE = new RegExp(
  String.raw`(?<![.\w-])(?:` +
    RUN_TOOL +
    String.raw`["']?[ \t]+` +
    FLAGS +
    String.raw`run[ \t]+|` +
    RUNNER +
    String.raw`["']?[ \t]+` +
    RUN_OPTIONS +
    ")" +
    FLAGS +
    String.raw`(?:<[ \t]*)?` +
    ARGUMENT,
  "giu",
);
const PIPE = new RegExp(
  String.raw`(?<![.\w-])(?:cat|type)[ \t]+` +
    ARGUMENT +
    String.raw`[ \t]*\|[ \t]*(?:sudo[ \t]+)?` +
    RUNNER +
    String.raw`\b`,
  "giu",
);
const EXECUTABLE_MODE = new RegExp(
  String.raw`(?<![.\w-])chmod[ \t]+` +
    FLAGS +
    String.raw`(?:[ugoa]*\+[rwst]*x[rwxst]*|[0-7]?(?:[1357][0-7]{2}|[0-7][1357][0-7]|[0-7]{2}[1357]))[ \t]+` +
    ARGUMENT,
  "giu",
);
const SOURCE = new RegExp(
  String.raw`(?:^|[;&|(\x60"])[ \t]*(?:source|\.)[ \t]+` + ARGUMENT,
  "giu",
);
const LOAD_MAP =
  /\b(?:import|require)\s*(?:\(\s*)?["'\x60]([^"'\x60\n]+\.map)["'\x60]/giu;

// 仅匹配命令起点或明确的命令分隔符，后续普通素材参数不属于执行目标。
const DIRECT = new RegExp(
  String.raw`(?:^|&&|\|\||[;|]|(?<![\w./'"])\x60)[ \t]*(?=["']?\.[\\/])` +
    ARGUMENT,
  "gu",
);
const COMMANDS = [EXECUTE, DIRECT, PIPE, EXECUTABLE_MODE, SOURCE, LOAD_MAP];
const LINE_COMMENT = /^\s*(?:\/\/|<!--)/u;
const SCRIPT_COMMENT = /^\s*#/u;
const ESCAPED_QUOTE = /\\"/gu;
const TRAILING_PUNCTUATION = /(?<![.,:;!?])[.,:;!?]+$/u;

// 普通目标在下一个左括号前结束，防止连续的未闭合链接反复扫到行尾。
const DOCUMENT_LINK =
  /!?\[[^[\]]*\]\(\s*(?:<([^<>\n]+)>|([^<>\s()]+))(?:\s+(?:"[^"\n]*"|'[^'\n]*'))?\s*\)/gu;
const RULE_INCLUDE = new RegExp(
  String.raw`(?:^|[\s\x60])@(?:include\s+)?` + ARGUMENT,
  "gu",
);
const LINK_TEXT = /[^\n]+/gu;
const LINK_SUFFIX = /[?#]/u;
const ENCODED_STRUCTURE = /%(?:2e|2f|5c|25)/iu;

const DOCUMENT_PATH = /\.(?:md|mdx|markdown|mdc|txt|rules)$/iu;
const COMMAND_PATH =
  /\.(?:[cm]?[jt]sx?|(?:ba|z|da|k|a|fi)?sh|cmd|bat|ps1|py|rb|php|pl|jsonc?|ya?ml|toml|conf)$/iu;
const NEGATED =
  /(?<![./\\-])(?:\b(?:never|avoid|do not|don't)\b|不要|禁止|切勿)(?![./\\-])[^;；。]*/giu;
const INVALID_PATH = /[:\p{Cc}]/u;
const ROOT_PREFIX =
  /^\$(?:\{(?:CLAUDE_PLUGIN_ROOT|CLAUDE_SKILL_DIR)\}|CLAUDE_PLUGIN_ROOT|CLAUDE_SKILL_DIR)[\\/]/u;
const SCRIPT_DIR =
  /\$\(dirname\s+["']?\$0["']?\)|\$\(cd\s+"\$\(dirname "\$0"\)"\s*&&\s*pwd\)|%~dp0[\\/]?/gu;

const SOURCE_LINES = /([^\n]*)(?:\n|$)/gu;
const CONFIG_RUNNER = new RegExp(String.raw`(?:^|[\\/])` + RUNNER + "$", "iu");
const CONFIG_FLAG = /^--?[\w-]+(?:=.*)?$/u;
const RUN_SUBCOMMAND = "run";
const CONFIG_TOKEN =
  /"command"\s*:\s*("(?:[^"\\\r\n]|\\.)*")|"args"\s*:\s*(\[(?:[\s,]|"(?:[^"\\\r\n]|\\.)*")*\])|(?<!\\)"(?:[^"\\\r\n]|\\.)*"|[{}]|\n/gu;

interface CommandConfig {
  runner?: string;
  args?: readonly unknown[];
  line: number;
}

/**
 * 根入口在桌面端和 CLI 都允许大小写变体。普通包内路径保持精确匹配。
 * @throws {never} 仅做字符串比较。
 */
export function isSkillEntryPath(path: string): boolean {
  return path.toLowerCase() === ENTRY_KEY;
}

/**
 * 只在包内解析路径，不读取磁盘、执行命令或展开任意变量。越过根目录就舍弃该引用。
 * @throws {never} 无法确认的路径不参与匹配。
 */
function resolveReference(
  value: string,
  directory: string,
): string | undefined {
  if (
    !value ||
    value.length > MAX_SKILL_PACKAGE_PATH_LENGTH ||
    INVALID_PATH.test(value)
  ) {
    return;
  }

  const raw = value.replaceAll("\\", "/");
  if (raw.startsWith("/") || raw.startsWith("~") || raw.endsWith("/")) {
    return;
  }

  const segments: string[] = [];
  if (directory && !ROOT_PREFIX.test(raw)) {
    segments.push(...directory.split("/"));
  }
  for (const segment of raw.replace(ROOT_PREFIX, "").split("/")) {
    if (!segment || segment === ".") {
      continue;
    }
    if (segment === "..") {
      if (!segments.pop()) {
        return;
      }
      continue;
    }
    if (segment.includes("$") || segment.includes("%")) {
      return;
    }
    segments.push(segment);
  }
  return segments.join("/");
}

/**
 * 去掉链接参数后只解码一次。编码的点、目录分隔符或二次编码不参与路径解析。
 * @throws {never} 非法 UTF-8 和不完整的转义序列都作为无效引用跳过。
 */
function documentTarget(value: string): string | undefined {
  const path = value.split(LINK_SUFFIX, 1)[0];
  if (!path.includes("%")) {
    return path;
  }
  if (ENCODED_STRUCTURE.test(path)) {
    return;
  }
  try {
    return decodeURIComponent(path);
  } catch {
    return;
  }
}

/**
 * 按链接起始位置单向累计行号。保留换行并遮住链接，避免将跨行图片地址当作直接执行。
 * @throws {never} 无效地址仅跳过该链接。
 */
function indexDocumentLinks(
  content: string,
  targets: Map<number, string[]>,
): string {
  let cursor = 0;
  let line = 1;
  return content.replace(
    DOCUMENT_LINK,
    (
      link: string,
      angle: string | undefined,
      plain: string,
      offset: number,
    ) => {
      while (cursor < offset) {
        if (content[cursor] === "\n") {
          line += 1;
        }
        cursor += 1;
      }

      if (!link.startsWith("!")) {
        const path = documentTarget(angle ?? plain);
        if (path) {
          const paths = targets.get(line) ?? [];
          paths.push(path);
          targets.set(line, paths);
        }
      }
      return link.replace(LINK_TEXT, "_");
    },
  );
}

/**
 * 仅提取明确作为命令目标或文档链接的参数，普通图片、脚本的输入素材及注释不算。
 * @throws {never} 不解释命令，也不记录原文。
 */
function* references(
  line: string,
  document: boolean,
  configured?: readonly string[],
): Generator<string> {
  if (!line.trim() || LINE_COMMENT.test(line)) {
    return;
  }
  if (!document && SCRIPT_COMMENT.test(line)) {
    return;
  }

  if (configured) {
    yield* configured;
  }

  const command = line
    .replace(ESCAPED_QUOTE, '"')
    .replace(SCRIPT_DIR, "./")
    .replace(SHELL_COMMAND, "");
  // 按命令起点判断其前面是否有否定说明。每个模式单向推进，避免重复扫描长前缀。
  const negations = Array.from(command.matchAll(NEGATED));
  for (const pattern of COMMANDS) {
    let cursor = 0;
    for (const match of command.matchAll(pattern)) {
      let clause = negations[cursor];
      while (clause && clause.index + clause[0].length <= match.index) {
        cursor += 1;
        clause = negations[cursor];
      }
      if (clause && clause.index < match.index) {
        continue;
      }
      const argument = match[1] ?? match[2] ?? match[3];
      if (argument.length > MAX_SKILL_PACKAGE_PATH_LENGTH) {
        continue;
      }
      yield match[1] ?? match[2] ?? argument.replace(TRAILING_PUNCTUATION, "");
    }
  }
  if (document) {
    for (const match of line.matchAll(RULE_INCLUDE)) {
      const target = documentTarget(match[1] ?? match[2] ?? match[3]);
      if (target) {
        yield target;
      }
    }
  }
}

/**
 * 按顺序消费脚本前的开关与选项值，不把后续图片、模板等输入当作要执行的文件。
 * @throws {never} 不推断未知选项值或执行命令。
 */
function firstScriptArgument(
  runner: string,
  args: readonly unknown[],
): string | undefined {
  let allowRun = CONFIG_RUN_TOOL.test(runner);
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (typeof arg !== "string") {
      return;
    }
    if (OPTION_WITH_VALUE.test(arg)) {
      index += 1;
      continue;
    }
    if (allowRun && arg === RUN_SUBCOMMAND) {
      allowRun = false;
      continue;
    }
    if (!CONFIG_FLAG.test(arg)) {
      return arg;
    }
  }
  return;
}

/**
 * 在同一对象内分别收集命令和参数，不依赖属性顺序。
 * @throws {never} 遇到不合法的 JSON 值时继续检查其余配置。
 */
function readConfigField(
  config: CommandConfig,
  token: RegExpMatchArray,
  line: number,
): void {
  try {
    if (token[1]) {
      const runner: unknown = JSON.parse(token[1]);
      if (typeof runner === "string") {
        config.runner = runner;
        config.line = line;
      }
    } else if (token[2]) {
      const args: unknown = JSON.parse(token[2]);
      if (Array.isArray(args)) {
        config.args = args;
      }
    }
  } catch {
    config.args = undefined;
  }
}

/**
 * 按对象配对 command 与 args，不受字段顺序、嵌套对象或换行影响。保留原文的命令行号。
 * @throws {never} 仅索引明确成对的字段，不执行任何配置。
 */
function configReferences(content: string): Map<number, string[]> {
  const targets = new Map<number, string[]>();
  if (!content.includes('"command"') || !content.includes('"args"')) {
    return targets;
  }

  const stack: CommandConfig[] = [];
  let line = 1;
  for (const token of content.matchAll(CONFIG_TOKEN)) {
    const value = token[0];
    if (value === "{") {
      stack.push({ line });
    } else if (value === "}") {
      const config = stack.pop();
      if (config?.args && config.runner && CONFIG_RUNNER.test(config.runner)) {
        const target = firstScriptArgument(config.runner, config.args);
        if (target) {
          const paths = targets.get(config.line) ?? [];
          paths.push(target);
          targets.set(config.line, paths);
        }
      }
    } else if (stack.length && (token[1] || token[2])) {
      readConfigField(stack[stack.length - 1], token, line);
    }
    if (value.includes("\n")) {
      line += value.split("\n").length - 1;
    }
  }
  return targets;
}

/**
 * 索引只来自读取器实际跳过的路径。正文覆盖占位符，避免入口被单独传递时重复计入。
 * @throws {never} 无法确定的路径不进入索引。
 */
function pendingTargets(
  files: readonly SkillPackageTextEntry[],
  skippedPaths: readonly string[],
): Set<string> {
  const pending = new Set<string>();
  for (const path of skippedPaths) {
    const target = resolveReference(path, "");
    if (target) {
      pending.add(target);
    }
  }
  let hasEntry = false;
  for (const file of files) {
    const path = resolveReference(file.path, "") ?? "";
    pending.delete(path);
    hasEntry ||= isSkillEntryPath(path);
  }
  if (hasEntry) {
    for (const path of pending) {
      if (isSkillEntryPath(path)) {
        pending.delete(path);
      }
    }
  }

  return pending;
}

/**
 * 先索引跨行配置，然后按原始行序取证，避免改写文本造成证据错位。
 * @throws {never} 不执行配置，缺少明确命令的条目自然跳过。
 */
function* sourceReferences(file: SkillPackageTextEntry, source: string) {
  const document = DOCUMENT_PATH.test(source);
  if (
    !document &&
    !COMMAND_PATH.test(source) &&
    !file.content.startsWith("#!")
  ) {
    return;
  }

  const directory = source.slice(0, Math.max(0, source.lastIndexOf("/")));
  const targets = configReferences(file.content);
  let content = file.content;
  if (document) {
    content = indexDocumentLinks(content, targets);
  }

  // 逐行处理，不为多行大文件构造完整行数组。
  let lineNumber = 0;
  for (const match of content.matchAll(SOURCE_LINES)) {
    lineNumber += 1;
    for (const value of references(
      match[1],
      document,
      targets.get(lineNumber),
    )) {
      const filePath = resolveReference(value, directory);
      if (filePath) {
        yield {
          filePath,
          evidence: source + ":" + lineNumber,
        };
      }
    }
  }
}

/**
 * 每个文件只保留首处证据。大量无关引用既不占用结果名额，也不触发整包误报。
 * @throws {never} 只返回提示，证据仅包含包内相对路径和行号。
 */
export function findSkippedSkillReferences(
  files: readonly SkillPackageTextEntry[],
  skippedPaths: readonly string[],
): SkillSafetyFinding[] {
  if (!skippedPaths.length) {
    return [];
  }

  const pending = pendingTargets(files, skippedPaths);
  const findings: SkillSafetyFinding[] = [];
  for (const file of files) {
    if (!pending.size) {
      break;
    }
    const source = resolveReference(file.path, "");
    if (!source) {
      continue;
    }
    for (const reference of sourceReferences(file, source)) {
      if (!pending.delete(reference.filePath)) {
        continue;
      }

      findings.push({
        code: SKIPPED_REFERENCE_CODE,
        severity: "warn",
        title: TITLE,
        detail: DETAIL,
        ...reference,
      });
      if (
        !pending.size ||
        findings.length >= MAX_SKILL_PACKAGE_SECRET_FINDINGS
      ) {
        return findings;
      }
    }
  }
  return findings;
}
