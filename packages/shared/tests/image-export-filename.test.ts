import assert from "node:assert/strict";
import test from "node:test";

import {
  DEFAULT_IMAGE_EXPORT_BASE_NAME,
  IMAGE_EXPORT_FILENAME_MAX_BASE_LENGTH,
  inferImageExtensionFromMime,
  normalizeImageExportExtension,
  sanitizeImageExportFileName,
} from "@prompthub/shared/utils/image-export-filename";

test("normalizes supported image extensions and infers extensions from MIME types", () => {
  assert.equal(normalizeImageExportExtension(".PNG"), ".png");
  assert.equal(normalizeImageExportExtension("webp"), ".webp");
  assert.equal(normalizeImageExportExtension(".JPEG"), ".jpeg");
  assert.equal(normalizeImageExportExtension(".svg"), null);
  assert.equal(normalizeImageExportExtension(""), null);

  assert.equal(inferImageExtensionFromMime("image/png"), ".png");
  assert.equal(inferImageExtensionFromMime("image/jpeg; charset=binary"), ".jpg");
  assert.equal(inferImageExtensionFromMime("IMAGE/WEBP"), ".webp");
  assert.equal(inferImageExtensionFromMime("image/gif"), ".gif");
  assert.equal(inferImageExtensionFromMime("image/svg+xml"), null);
  assert.equal(inferImageExtensionFromMime("text/html"), null);
});

test("sanitizes illegal characters, enforces real detected extension, truncates length, and guards reserved names", () => {
  assert.equal(
    sanitizeImageExportFileName('Prompt/Title:With*Bad?"Chars<>| 01', ".png"),
    "Prompt-Title-With-Bad-Chars- 01.png",
  );
  // Real detected extension overrides wrong extension in suggestedName.
  assert.equal(
    sanitizeImageExportFileName("cover-photo.jpg", ".webp"),
    "cover-photo.webp",
  );
  assert.equal(
    sanitizeImageExportFileName("   ", ".jpg", "original-asset.jpg"),
    "original-asset.jpg",
  );
  assert.equal(
    sanitizeImageExportFileName("...", ".gif"),
    `${DEFAULT_IMAGE_EXPORT_BASE_NAME}.gif`,
  );
  // Windows reserved device names (including sub-extensions and superscript digits) are prefixed safely.
  assert.equal(sanitizeImageExportFileName("CON", ".png"), "_CON.png");
  assert.equal(sanitizeImageExportFileName("nul.png", ".png"), "_nul.png");
  assert.equal(
    sanitizeImageExportFileName("NUL.photo.png", ".png"),
    "_NUL.photo.png",
  );
  assert.equal(sanitizeImageExportFileName("COM¹.png", ".png"), "_COM¹.png");
  assert.equal(
    sanitizeImageExportFileName("lpt².backup.webp", ".webp"),
    "_lpt².backup.webp",
  );
  assert.equal(sanitizeImageExportFileName("com³.jpg", ".jpg"), "_com³.jpg");
  assert.equal(
    sanitizeImageExportFileName("NUL .photo.png", ".png"),
    "_NUL .photo.png",
  );

  const longReserved = `NUL.${"a".repeat(IMAGE_EXPORT_FILENAME_MAX_BASE_LENGTH + 10)}`;
  const sanitizedLongReserved = sanitizeImageExportFileName(longReserved, ".png");
  assert.equal(sanitizedLongReserved.startsWith("_NUL."), true);
  assert.equal(
    sanitizedLongReserved.length,
    IMAGE_EXPORT_FILENAME_MAX_BASE_LENGTH + ".png".length,
  );

  const longTitle = "a".repeat(IMAGE_EXPORT_FILENAME_MAX_BASE_LENGTH + 40);
  const sanitizedLong = sanitizeImageExportFileName(longTitle, ".png");
  assert.equal(
    sanitizedLong,
    `${"a".repeat(IMAGE_EXPORT_FILENAME_MAX_BASE_LENGTH)}.png`,
  );
});
