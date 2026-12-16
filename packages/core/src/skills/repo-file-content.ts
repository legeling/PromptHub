/**
 * Unified Skill repository single-file classification and reading module.
 *
 * Shared by Desktop (`skill-installer-repo.ts`) and CLI (`cli/skill/paths.ts`)
 * to prevent drift. Classification follows a strict four-tier order:
 * 1. `PREVIEW_MIME_TYPES` — image / audio / video / pdf preview resources
 * 2. `KNOWN_BINARY_EXTENSIONS` — explicit binary formats (never decoded as text)
 * 3. `TEXT_EXTENSIONS` + `TEXT_BASENAMES` — known text / code / config / data files
 * 4. Content sniffing for unknown extensions (strict UTF-8 + control-byte check;
 *    bounded 8 KiB prefix read with multi-byte UTF-8 tail trim for > 1 MiB files)
 */
import * as fs from "fs/promises";
import * as path from "path";
import type { SkillLocalFileEntry } from "@prompthub/shared/types";

/** Maximum file size (1 MiB) for returning inline UTF-8 text content. */
export const MAX_FILE_SIZE_BYTES = 1_048_576;

/** Maximum file size (5 MiB) for inline base64 data-url resource previews. */
export const MAX_PREVIEW_FILE_SIZE_BYTES = 5 * 1_048_576;

/** Bounded prefix size (8 KiB) sniffed for oversized unknown-extension files. */
export const TEXT_SNIFF_MAX_BYTES = 8 * 1024;

export const BINARY_FILE_PLACEHOLDER = "[binary file]" as const;
export const OVERSIZED_FILE_PLACEHOLDER = "[file too large]" as const;

export type SkillFilePreviewKind = "image" | "audio" | "video" | "pdf";

export interface SkillFilePreviewType {
  mimeType: string;
  previewKind: SkillFilePreviewKind;
}

export type SkillRepoFileContentResult = Pick<
  SkillLocalFileEntry,
  "content" | "mimeType" | "encoding" | "previewKind"
>;

export interface ReadSkillRepoFileContentOptions {
  includePreviewData?: boolean;
  maxTextFileBytes?: number;
  maxPreviewFileBytes?: number;
  sniffBytes?: number;
}

/** Layer 1: Supported resource preview MIME types (all lowercase extensions). */
export const PREVIEW_MIME_TYPES = new Map<string, SkillFilePreviewType>([
  [".svg", { mimeType: "image/svg+xml", previewKind: "image" }],
  [".png", { mimeType: "image/png", previewKind: "image" }],
  [".jpg", { mimeType: "image/jpeg", previewKind: "image" }],
  [".jpeg", { mimeType: "image/jpeg", previewKind: "image" }],
  [".gif", { mimeType: "image/gif", previewKind: "image" }],
  [".webp", { mimeType: "image/webp", previewKind: "image" }],
  [".avif", { mimeType: "image/avif", previewKind: "image" }],
  [".bmp", { mimeType: "image/bmp", previewKind: "image" }],
  [".ico", { mimeType: "image/x-icon", previewKind: "image" }],
  [".mp3", { mimeType: "audio/mpeg", previewKind: "audio" }],
  [".wav", { mimeType: "audio/wav", previewKind: "audio" }],
  [".ogg", { mimeType: "audio/ogg", previewKind: "audio" }],
  [".m4a", { mimeType: "audio/mp4", previewKind: "audio" }],
  [".flac", { mimeType: "audio/flac", previewKind: "audio" }],
  [".mp4", { mimeType: "video/mp4", previewKind: "video" }],
  [".webm", { mimeType: "video/webm", previewKind: "video" }],
  [".ogv", { mimeType: "video/ogg", previewKind: "video" }],
  [".mov", { mimeType: "video/quicktime", previewKind: "video" }],
  [".pdf", { mimeType: "application/pdf", previewKind: "pdf" }],
]);

/** Layer 2: Explicit binary extensions (all lowercase) that always stay binary. */
export const KNOWN_BINARY_EXTENSIONS = new Set<string>([
  ".zip", ".tar", ".gz", ".tgz", ".7z", ".rar", ".bz2", ".xz", ".zst", ".lz4", ".cab", ".iso",
  ".bin", ".dat", ".exe", ".dll", ".so", ".dylib", ".wasm", ".o", ".a", ".obj", ".lib",
  ".class", ".jar", ".war", ".ear", ".pyc", ".pyo", ".pyd", ".node",
  ".ttf", ".otf", ".woff", ".woff2", ".eot",
  ".doc", ".docx", ".xls", ".xlsx", ".ppt", ".pptx", ".odt", ".ods", ".odp", ".epub",
  ".sqlite", ".sqlite3", ".db", ".parquet", ".arrow", ".feather", ".avro", ".orc",
  ".pkl", ".pickle", ".npy", ".npz", ".h5", ".hdf5", ".onnx", ".safetensors", ".gguf", ".pt", ".pth",
  ".dmg", ".pkg", ".deb", ".rpm", ".msi", ".apk", ".ipa", ".appimage", ".crx", ".vsix",
  ".psd", ".ai", ".sketch", ".fig", ".tif", ".tiff", ".heic", ".heif",
  ".aac", ".wma", ".mkv", ".avi", ".wmv", ".flv", ".m4v",
]);

/** Layer 3a: Known text, code, config, and structured data extensions (lowercase). */
export const TEXT_EXTENSIONS = new Set<string>([
  ".md", ".py", ".js", ".ts", ".json", ".yaml", ".yml", ".txt", ".sh", ".toml",
  ".cfg", ".ini", ".css", ".html", ".xml", ".sql", ".r", ".jl", ".lua", ".rb",
  ".go", ".java", ".kt", ".swift", ".c", ".cpp", ".h", ".hpp", ".cs", ".rs",
  ".csv", ".tsv", ".jsonl", ".ndjson", ".jsonc", ".json5", ".mdx", ".markdown",
  ".rst", ".tex", ".bib", ".org", ".adoc", ".htm", ".xhtml",
  ".tsx", ".jsx", ".mjs", ".cjs", ".mts", ".cts", ".vue", ".svelte", ".astro",
  ".scss", ".sass", ".less",
  ".graphql", ".gql", ".proto", ".prisma", ".tf", ".tfvars", ".hcl", ".nix",
  ".dockerfile", ".makefile", ".mk", ".cmake", ".gradle", ".cue", ".dhall", ".kdl", ".ron",
  ".ps1", ".psm1", ".psd1", ".bat", ".cmd", ".zsh", ".bash", ".fish", ".ksh",
  ".awk", ".sed", ".pl", ".pm",
  ".env", ".gitignore", ".gitattributes", ".gitmodules", ".dockerignore", ".editorconfig",
  ".npmrc", ".nvmrc", ".yarnrc", ".prettierrc", ".eslintrc", ".browserslistrc",
  ".conf", ".config", ".properties", ".lock", ".log", ".diff", ".patch", ".plist",
  ".service", ".socket", ".timer",
  ".php", ".scala", ".sbt", ".dart", ".ex", ".exs", ".erl", ".hrl", ".zig",
  ".groovy", ".clj", ".cljs", ".edn", ".hs", ".ml", ".mli", ".fs", ".fsx",
  ".v", ".sv", ".vhdl", ".m", ".mm", ".cc", ".cxx", ".hh", ".hxx",
  ".cu", ".cuh", ".wgsl", ".glsl", ".vert", ".frag", ".sol",
  ".template", ".tmpl", ".tpl", ".hbs", ".ejs", ".jinja", ".jinja2", ".j2",
  ".njk", ".pug", ".haml", ".erb", ".liquid", ".twig",
]);

/** Layer 3b: Known extensionless and dotfile text basenames (lowercase). */
export const TEXT_BASENAMES = new Set<string>([
  "makefile", "gnumakefile", "dockerfile", "containerfile", "license", "licence",
  "copying", "notice", "authors", "contributors", "readme", "changelog", "changes",
  "history", "todo", "procfile", "justfile", "gemfile", "rakefile", "brewfile",
  "podfile", "cartfile", "vagrantfile", "jenkinsfile", "fastfile", "appfile",
  "matchfile", "gymfile", "scanfile", "snapfile", "berksfile", "caddyfile",
  "snakefile", "cmakelists.txt", "meson.build", "build", "build.bazel",
  "workspace", "workspace.bazel", "codeowners",
  ".env", ".env.local", ".env.development", ".env.production", ".env.test",
  ".env.example", ".env.sample", ".env.template",
  ".gitignore", ".gitattributes", ".gitmodules", ".gitkeep", ".dockerignore",
  ".npmignore", ".eslintignore", ".prettierignore", ".stylelintignore",
  ".editorconfig", ".npmrc", ".nvmrc", ".node-version", ".python-version",
  ".ruby-version", ".tool-versions", ".prompthubignore", ".htaccess",
]);

function normalizeFileNameParts(fileName: string): {
  baseName: string;
  ext: string;
} {
  const baseName = path.basename(fileName).toLowerCase();
  const ext = path.extname(baseName).toLowerCase();
  return { baseName, ext };
}

/** Returns whether a file name matches Layer 2 known binary extensions. */
export function isKnownBinaryFileName(fileName: string): boolean {
  const { ext } = normalizeFileNameParts(fileName);
  return ext.length > 0 && KNOWN_BINARY_EXTENSIONS.has(ext);
}

/** Returns whether a file name matches Layer 3 known text extensions or basenames. */
export function isKnownTextFileName(fileName: string): boolean {
  const { baseName, ext } = normalizeFileNameParts(fileName);
  return (
    TEXT_BASENAMES.has(baseName) ||
    (ext.length > 0 && TEXT_EXTENSIONS.has(ext))
  );
}

/**
 * Checks whether bytes contain NUL (`0x00`) or unprintable binary control bytes.
 * Allows `\t`, `\n`, `\v`, `\f`, `\r` and valid UTF-8 multi-byte sequences (incl. BOM).
 */
export function hasDisallowedBinaryControlBytes(bytes: Uint8Array): boolean {
  for (let i = 0; i < bytes.length; i += 1) {
    const byte = bytes[i];
    if (byte === 0x00 || byte === 0x7f) {
      return true;
    }
    if (
      byte < 0x20 &&
      byte !== 0x09 &&
      byte !== 0x0a &&
      byte !== 0x0b &&
      byte !== 0x0c &&
      byte !== 0x0d
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Trims an incomplete trailing UTF-8 multi-byte character when sniffing a fixed
 * prefix slice (e.g. 8 KiB) of a larger file, leaving genuinely invalid trailing
 * sequences intact so fatal UTF-8 decoding rejects them.
 */
export function trimTruncatedUtf8Tail(bytes: Uint8Array): Uint8Array {
  if (bytes.length === 0) {
    return bytes;
  }

  let index = bytes.length - 1;
  let continuationCount = 0;

  while (index >= 0 && (bytes[index] & 0xc0) === 0x80) {
    continuationCount += 1;
    if (continuationCount > 3) {
      return bytes;
    }
    index -= 1;
  }

  if (index < 0) {
    return bytes;
  }

  const lead = bytes[index];
  if (lead < 0x80) {
    return bytes;
  }

  let expectedLength = 0;
  if (lead >= 0xc2 && lead <= 0xdf) {
    expectedLength = 2;
  } else if (lead >= 0xe0 && lead <= 0xef) {
    expectedLength = 3;
  } else if (lead >= 0xf0 && lead <= 0xf4) {
    expectedLength = 4;
  } else {
    return bytes;
  }

  const presentLength = bytes.length - index;
  if (presentLength < expectedLength) {
    if (presentLength >= 2) {
      const second = bytes[index + 1];
      if (
        (lead === 0xe0 && second < 0xa0) ||
        (lead === 0xed && second > 0x9f) ||
        (lead === 0xf0 && second < 0x90) ||
        (lead === 0xf4 && second > 0x8f)
      ) {
        return bytes;
      }
    }
    return bytes.subarray(0, index);
  }
  return bytes;
}

/**
 * Strictly validates and decodes bytes as UTF-8 text. Rejects NUL bytes, fatal
 * UTF-8 decoding errors, and optionally disallowed binary control bytes.
 */
export function decodeUtf8TextBytes(
  bytes: Uint8Array,
  options?: { rejectControlBytes?: boolean },
): string | null {
  if (options?.rejectControlBytes) {
    if (hasDisallowedBinaryControlBytes(bytes)) {
      return null;
    }
  } else if (bytes.includes(0x00)) {
    return null;
  }

  try {
    return new TextDecoder("utf-8", {
      fatal: true,
      ignoreBOM: false,
    }).decode(bytes);
  } catch {
    return null;
  }
}

async function readFilePrefix(
  fullPath: string,
  maxBytes: number,
): Promise<Uint8Array> {
  const handle = await fs.open(fullPath, "r");
  try {
    const buffer = Buffer.allocUnsafe(maxBytes);
    let offset = 0;
    while (offset < maxBytes) {
      const { bytesRead } = await handle.read(
        buffer,
        offset,
        maxBytes - offset,
        offset,
      );
      if (bytesRead === 0) {
        break;
      }
      offset += bytesRead;
    }
    return buffer.subarray(0, offset);
  } finally {
    await handle.close();
  }
}

/**
 * Reads a single Skill repository file using the unified 4-tier classification:
 * 1. `PREVIEW_MIME_TYPES`
 * 2. `KNOWN_BINARY_EXTENSIONS`
 * 3. `TEXT_EXTENSIONS` + `TEXT_BASENAMES`
 * 4. Content sniffing for unknown extensions (8 KiB prefix for > 1 MiB files)
 */
export async function readSkillRepoFileContent(
  fullPath: string,
  fileName: string,
  options?: ReadSkillRepoFileContentOptions,
): Promise<SkillRepoFileContentResult> {
  const maxTextFileBytes = options?.maxTextFileBytes ?? MAX_FILE_SIZE_BYTES;
  const maxPreviewFileBytes =
    options?.maxPreviewFileBytes ?? MAX_PREVIEW_FILE_SIZE_BYTES;
  const sniffBytes = options?.sniffBytes ?? TEXT_SNIFF_MAX_BYTES;
  const { ext } = normalizeFileNameParts(fileName);
  const stat = await fs.stat(fullPath);

  // Layer 1: Supported resource preview types (.svg, images, audio, video, .pdf)
  const previewType = PREVIEW_MIME_TYPES.get(ext);
  if (previewType) {
    if (!options?.includePreviewData) {
      return { content: BINARY_FILE_PLACEHOLDER, encoding: "placeholder" };
    }
    if (stat.size > maxPreviewFileBytes) {
      return {
        content: OVERSIZED_FILE_PLACEHOLDER,
        encoding: "placeholder",
        ...previewType,
      };
    }
    const data = await fs.readFile(fullPath);
    return {
      content: `data:${previewType.mimeType};base64,${data.toString("base64")}`,
      encoding: "data-url",
      ...previewType,
    };
  }

  // Layer 2: Explicit binary extensions
  if (isKnownBinaryFileName(fileName)) {
    return { content: BINARY_FILE_PLACEHOLDER, encoding: "placeholder" };
  }

  // Layer 3: Known text extensions & basenames
  if (isKnownTextFileName(fileName)) {
    if (stat.size > maxTextFileBytes) {
      return { content: OVERSIZED_FILE_PLACEHOLDER, encoding: "placeholder" };
    }
    const bytes = await fs.readFile(fullPath);
    const decoded = decodeUtf8TextBytes(bytes, { rejectControlBytes: false });
    if (decoded === null) {
      return { content: BINARY_FILE_PLACEHOLDER, encoding: "placeholder" };
    }
    return { content: decoded, encoding: "text" };
  }

  // Layer 4: Content sniffing for unknown extensions
  if (stat.size <= maxTextFileBytes) {
    const bytes = await fs.readFile(fullPath);
    const decoded = decodeUtf8TextBytes(bytes, { rejectControlBytes: true });
    if (decoded === null) {
      return { content: BINARY_FILE_PLACEHOLDER, encoding: "placeholder" };
    }
    return { content: decoded, encoding: "text" };
  }

  // Oversized (> 1 MiB) unknown-extension file: sniff bounded 8 KiB prefix only
  const prefix = await readFilePrefix(fullPath, sniffBytes);
  const safeSlice =
    prefix.byteLength < stat.size ? trimTruncatedUtf8Tail(prefix) : prefix;
  const decodedPrefix = decodeUtf8TextBytes(safeSlice, {
    rejectControlBytes: true,
  });
  if (decodedPrefix === null) {
    return { content: BINARY_FILE_PLACEHOLDER, encoding: "placeholder" };
  }
  return { content: OVERSIZED_FILE_PLACEHOLDER, encoding: "placeholder" };
}
