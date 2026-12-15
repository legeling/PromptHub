/**
 * 本地 Skill 包的极端防死循环边界（面向本地目录导入、托管、复制、文件树与分发）。
 * 本地资产管理不设 500 文件 / 20 MiB 类低天花板，仅保留数万级极端防御以防循环目录或异常膨胀。
 */
export const MAX_SKILL_PACKAGE_FILES = 50_000;
export const MAX_SKILL_PACKAGE_ENTRIES = 100_000;
export const MAX_SKILL_PACKAGE_DEPTH = 64;
export const MAX_SKILL_PACKAGE_PATH_LENGTH = 1_024;
export const MAX_SKILL_PACKAGE_FILE_BYTES = 512 * 1024 * 1024;
/** 仅用于纯文本入口（如 SKILL.md）与内联文本载荷的上限，不限制本地二进制素材文件。 */
export const MAX_SKILL_PACKAGE_TEXT_BYTES = 20 * 1024 * 1024;
export const MAX_SKILL_PACKAGE_TOTAL_BYTES = 4 * 1024 * 1024 * 1024;

/**
 * 远端不可信 ZIP 归档解压的防炸弹边界（独立于本地目录上限）。
 * 允许容纳数千文件的真实大型公开 Skill 仓库，同时阻断高压缩比或海量条目的恶意 ZIP 炸弹。
 */
export const MAX_REMOTE_SKILL_ARCHIVE_FILES = 10_000;
export const MAX_REMOTE_SKILL_ARCHIVE_ENTRIES = 20_000;
export const MAX_REMOTE_SKILL_ARCHIVE_DEPTH = 32;
export const MAX_REMOTE_SKILL_ARCHIVE_FILE_BYTES = 100 * 1024 * 1024;
export const MAX_REMOTE_SKILL_ARCHIVE_TOTAL_BYTES = 512 * 1024 * 1024;

/** 仅用于单次源更新 diff 预览的温和文本截断边界，超出时跳过正文预览而不阻断导入或托管。 */
export const MAX_SKILL_PACKAGE_DIFF_TEXT_FILE_BYTES = 1024 * 1024;
/** 仅用于单次 IPC diff 预览的温和总文本配额，超出时跳过后续文件正文预览而不阻断导入或托管。 */
export const MAX_SKILL_PACKAGE_DIFF_TOTAL_TEXT_BYTES = 8 * 1024 * 1024;
