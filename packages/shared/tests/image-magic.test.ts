import assert from "node:assert/strict";
import test from "node:test";

import {
  calculateDecodedBase64Bytes,
  detectImageBytesExtension,
  getImageMimeFromExtension,
  parseStrictDataImageUrl,
} from "@prompthub/shared/utils/image-magic";

test("detects PNG, JPEG, WebP, and GIF magic bytes and rejects spoofed text", () => {
  const pngBytes = new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  ]);
  const jpegBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0]);
  const webpBytes = new Uint8Array([
    0x52, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
  ]);
  const gif87aBytes = new TextEncoder().encode("GIF87a");
  const gif89aBytes = new TextEncoder().encode("GIF89a");
  const fakeBytes = new TextEncoder().encode("<html>not-image</html>");

  assert.equal(detectImageBytesExtension(pngBytes), ".png");
  assert.equal(detectImageBytesExtension(jpegBytes), ".jpg");
  assert.equal(detectImageBytesExtension(webpBytes), ".webp");
  assert.equal(detectImageBytesExtension(gif87aBytes), ".gif");
  assert.equal(detectImageBytesExtension(gif89aBytes), ".gif");
  assert.equal(detectImageBytesExtension(fakeBytes), null);
  assert.equal(detectImageBytesExtension(new Uint8Array([])), null);

  assert.equal(getImageMimeFromExtension(".png"), "image/png");
  assert.equal(getImageMimeFromExtension(".jpg"), "image/jpeg");
  assert.equal(getImageMimeFromExtension(".jpeg"), "image/jpeg");
  assert.equal(getImageMimeFromExtension(".webp"), "image/webp");
  assert.equal(getImageMimeFromExtension(".gif"), "image/gif");
  assert.equal(getImageMimeFromExtension(".svg"), null);
});

test("validates strict Base64 data:image/* URLs and rejects malformed padding or lengths", () => {
  const valid = parseStrictDataImageUrl("data:image/jpeg;base64,/9j/4AAQ");
  assert.deepEqual(valid, {
    declaredSubtype: "jpeg",
    base64Payload: "/9j/4AAQ",
    decodedLength: 6,
  });
  assert.equal(calculateDecodedBase64Bytes("AA=="), 1);
  assert.equal(calculateDecodedBase64Bytes("AAA="), 2);
  assert.equal(calculateDecodedBase64Bytes("AAAA"), 3);

  const malformedCases = [
    "data:image/png;base64,",
    "data:image/png;base64,ABC",
    "data:image/png;base64,AAAA==",
    "data:image/png;base64,A===",
    "data:image/png;base64,====",
    "data:image/png;base64,AA=A",
    "data:image/png;base64,AAA=AAAA",
    "data:image/svg+xml;base64,PHN2Zz4=",
  ];
  for (const invalidUrl of malformedCases) {
    assert.equal(parseStrictDataImageUrl(invalidUrl), null);
  }
});
