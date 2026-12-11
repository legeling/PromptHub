import assert from "node:assert/strict";
import test from "node:test";

import {
  createRandomUuid,
  formatUuidV4FromBytes,
} from "@prompthub/shared/utils/uuid";

const UUID_V4_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/**
 * 临时覆盖 `globalThis.crypto` 并在回调完成后恢复原描述符。
 *
 * @param replacement - 测试期间注入的伪造 `crypto` 值
 * @param run - 待执行的断言回调
 * @throws {unknown} 透传回调内抛出的断言或运行时错误
 */
function withStubbedCrypto(
  replacement: unknown,
  run: () => void,
): void {
  const originalDescriptor = Object.getOwnPropertyDescriptor(
    globalThis,
    "crypto",
  );

  Object.defineProperty(globalThis, "crypto", {
    value: replacement,
    configurable: true,
    writable: true,
  });

  try {
    run();
  } finally {
    if (originalDescriptor) {
      Object.defineProperty(globalThis, "crypto", originalDescriptor);
    } else {
      Reflect.deleteProperty(globalThis, "crypto");
    }
  }
}

test("formatUuidV4FromBytes encodes RFC 4122 version 4 and variant bits", () => {
  const zeroBytes = new Uint8Array(16);
  const formattedZero = formatUuidV4FromBytes(zeroBytes);
  assert.equal(formattedZero, "00000000-0000-4000-8000-000000000000");

  const maxBytes = new Uint8Array(16).fill(0xff);
  const formattedMax = formatUuidV4FromBytes(maxBytes);
  assert.equal(formattedMax, "ffffffff-ffff-4fff-bfff-ffffffffffff");
});

test("createRandomUuid uses crypto.randomUUID when available", () => {
  const fixedUuid = "11111111-2222-4333-8444-555555555555";
  let called = false;

  withStubbedCrypto(
    {
      randomUUID() {
        called = true;
        return fixedUuid;
      },
    },
    () => {
      const value = createRandomUuid();
      assert.equal(called, true);
      assert.equal(value, fixedUuid);
    },
  );
});

test("createRandomUuid falls back to crypto.getRandomValues in non-secure HTTP contexts", () => {
  let getRandomValuesCalled = false;

  withStubbedCrypto(
    {
      getRandomValues(target: Uint8Array) {
        getRandomValuesCalled = true;
        for (let index = 0; index < target.length; index += 1) {
          target[index] = (index * 17) & 0xff;
        }
        return target;
      },
    },
    () => {
      const value = createRandomUuid();
      assert.equal(getRandomValuesCalled, true);
      assert.match(value, UUID_V4_PATTERN);
    },
  );
});

test("createRandomUuid falls back safely when Web Crypto is completely unavailable", () => {
  withStubbedCrypto(undefined, () => {
    const first = createRandomUuid();
    const second = createRandomUuid();

    assert.match(first, UUID_V4_PATTERN);
    assert.match(second, UUID_V4_PATTERN);
    assert.notEqual(first, second);
  });
});
