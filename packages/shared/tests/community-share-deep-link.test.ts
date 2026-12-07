import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  buildCommunityShareDeepLink,
  buildCommunityShareWebUrl,
  isCommunityShareDeepLinkCandidate,
  isValidCommunityShareId,
  parseCommunityShareDeepLink,
} from "@prompthub/shared/utils/community-share-deep-link";

describe("community-share-deep-link", () => {
  it("parses valid prompt, rule, and mcp share deep links", () => {
    const promptEvent = parseCommunityShareDeepLink(
      "prompthub://share/prompt/ab23cd45ef67",
    );
    assert.deepEqual(promptEvent, {
      type: "share:open",
      kind: "prompt",
      shareId: "ab23cd45ef67",
      rawUrl: "prompthub://share/prompt/ab23cd45ef67",
    });

    const ruleEvent = parseCommunityShareDeepLink(
      "prompthub://share/rule/zzzz22223333",
    );
    assert.deepEqual(ruleEvent, {
      type: "share:open",
      kind: "rule",
      shareId: "zzzz22223333",
      rawUrl: "prompthub://share/rule/zzzz22223333",
    });

    const mcpEvent = parseCommunityShareDeepLink(
      "prompthub://share/mcp/a2b3c4d5e6f7",
    );
    assert.deepEqual(mcpEvent, {
      type: "share:open",
      kind: "mcp",
      shareId: "a2b3c4d5e6f7",
      rawUrl: "prompthub://share/mcp/a2b3c4d5e6f7",
    });
  });

  it("returns null for non-share deep links", () => {
    assert.equal(
      parseCommunityShareDeepLink("prompthub://import?payload=abc"),
      null,
    );
    assert.equal(
      isCommunityShareDeepLinkCandidate("prompthub://import?payload=abc"),
      false,
    );
    assert.equal(
      parseCommunityShareDeepLink("https://example.com/s/prompt/ab23cd45ef67"),
      null,
    );
  });

  it("rejects unsupported kinds, malformed IDs, traversal, query, hash, and userinfo", () => {
    const unsupportedKind = parseCommunityShareDeepLink(
      "prompthub://share/skill/ab23cd45ef67",
    );
    assert.deepEqual(unsupportedKind, {
      type: "share:error",
      errorCode: "COMMUNITY_SHARE_LINK_UNSUPPORTED_KIND",
      rawUrl: "prompthub://share/skill/ab23cd45ef67",
    });

    const invalidLinks = [
      "prompthub://share/prompt/SHORT",
      "prompthub://share/prompt/AB23CD45EF67",
      "prompthub://share/prompt/ab23cd45ef01",
      "prompthub://share/prompt/ab23cd45ef67?x=1",
      "prompthub://share/prompt/ab23cd45ef67#frag",
      "prompthub://share/prompt/ab23cd45ef67/extra",
      "prompthub://user@share/prompt/ab23cd45ef67",
      "prompthub://share/prompt/..%2Fab23cd45ef",
    ];
    for (const url of invalidLinks) {
      const parsed = parseCommunityShareDeepLink(url);
      if (isCommunityShareDeepLinkCandidate(url)) {
        assert.equal(parsed?.type, "share:error", `expected error for ${url}`);
      } else {
        assert.equal(parsed, null, `expected null for ${url}`);
      }
    }
  });

  it("builds validated deep links and web URLs", () => {
    assert.equal(isValidCommunityShareId("ab23cd45ef67"), true);
    assert.equal(isValidCommunityShareId("ab23cd45ef01"), false);
    assert.equal(
      buildCommunityShareDeepLink("mcp", "ab23cd45ef67"),
      "prompthub://share/mcp/ab23cd45ef67",
    );
    assert.equal(
      buildCommunityShareWebUrl(
        "https://market.example.com/",
        "prompt",
        "ab23cd45ef67",
      ),
      "https://market.example.com/s/prompt/ab23cd45ef67",
    );
  });
});
