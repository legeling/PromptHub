import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import {
  getHighlightTerms,
  renderHighlightedText,
} from "../../../src/renderer/components/layout/prompt-list-highlight";
import { PromptMarkdownContent } from "../../../src/renderer/components/prompt/PromptMarkdownContent";
import { splitHighlightSegments } from "../../../src/renderer/components/quick-picker/quick-picker-utils";

const cases: [string, string, string, string[]][] = [
  ["overlapping terms", "abcde", "abc bcde", ["abcde"]],
  ["overlapping Chinese", "AI提示词工程指南", "提示词 词工程", ["提示词工程"]],
  ["overlap chain", "1abcde2", "de abc bcd", ["abcde"]],
  [
    "overlap after decomposition",
    "A\u030A Cafe\u0301ine!",
    "café éine",
    ["Cafe\u0301ine"],
  ],
  ["adjacent hits", "abcbcde", "abc bcde", ["abc", "bcde"]],
  ["CJK with combining mark", "词\u0301语", "词", ["词\u0301"]],
  ["NFD title", "CAFE\u0301 noir", "café", ["CAFE\u0301"]],
  ["NFD query", "Café noir", "CAFE\u0301", ["Café"]],
  [
    "repeated hits",
    "A\u030A / CAFÉCAFE\u0301!",
    "café",
    ["CAFÉ", "CAFE\u0301"],
  ],
  ["Japanese", "か\u3099くが", "が", ["か\u3099", "が"]],
  ["Hangul", "\u1112\u1161\u11AB글", "한", ["\u1112\u1161\u11AB"]],
  ["final sigma", "ΟΣ σ ς", "σ", ["Σ", "σ", "ς"]],
  ["case folding only once", "J\u030C", "J\u030C", ["J\u030C"]],
  ["offset after expansion", "İ café!", "café", ["café"]],
  ["multiple hits in one grapheme", "İ!", "i \u0307", ["İ"]],
  [
    "supplementary character",
    "\u{10400} a\u0301",
    "\u{10428} á",
    ["\u{10400}", "a\u0301"],
  ],
  ["expanded lowercase", "İ X\u0301!", "i x", ["İ", "X\u0301"]],
  ["distinct accents", "e\u0301", "e", []],
  ["literal regex", "a+b[0].* AAB0", "A+B[0].*", ["a+b[0].*"]],
  ["longest first", "cafe\u0301 ca", "ca café", ["cafe\u0301", "ca"]],
  ["empty query", "a\u0301", "  ", []],
  ["empty title", "", "test", []],
  ["markup is plain text", "<script>é</script>", "e\u0301", ["é"]],
];

describe("Prompt search highlighting", () => {
  it("does not highlight a partial search term cut at the list budget", () => {
    const prefix = "word ".repeat(25);
    expect(getHighlightTerms(prefix + "test")).toEqual(["word"]);
  });

  it("limits quick picker highlighting to twenty distinct terms", () => {
    const query = Array.from({ length: 21 }, (_, i) => "k" + (i + 10)).join(
      " ",
    );
    const hits = splitHighlightSegments("k29 k30", query);
    expect(
      hits.filter((part) => part.highlighted).map((part) => part.text),
    ).toEqual(["k29"]);
  });

  it("skips overlong terms and incomplete words in quick picker", () => {
    const long = "a".repeat(65);
    expect(splitHighlightSegments(long, long)).toEqual([
      { text: long, highlighted: false },
    ]);
    expect(splitHighlightSegments("test", "word ".repeat(25) + "test")).toEqual(
      [{ text: "test", highlighted: false }],
    );
  });

  it("preserves every repeated overlap in a long multiline result", () => {
    const repetitions = 10000;
    const text = "abcde\t提示词工程\n".repeat(repetitions);
    const parts = splitHighlightSegments(text, "abc bcde 提示词 词工程");
    const hits = parts.filter((part) => part.highlighted);
    expect(hits).toHaveLength(repetitions * 2);
    expect(hits[0].text).toBe("abcde");
    expect(hits.at(-1)?.text).toBe("提示词工程");
    expect(parts.map((part) => part.text).join("")).toBe(text);
  });

  it("keeps Markdown formatting and the original combining mark", () => {
    const { container } = render(
      <PromptMarkdownContent
        content={"**Cafe\u0301** noir"}
        highlightTerms={["café"]}
        highlightClassName="hit"
      />,
    );

    expect(container.querySelector("strong .hit")?.textContent).toBe(
      "Cafe\u0301",
    );
    expect(container.textContent).toBe("Cafe\u0301 noir");
  });

  it.each(cases)(
    "preserves original text in React: %s",
    (_, text, query, expected) => {
      const { container } = render(
        <div>
          {renderHighlightedText(text, getHighlightTerms(query), "hit")}
        </div>,
      );

      expect(container.textContent).toBe(text);
      expect(container.querySelector("script")).toBeNull();
      expect(
        Array.from(
          container.querySelectorAll(".hit"),
          (node) => node.textContent,
        ),
      ).toEqual(expected);
    },
  );

  it.each(cases)(
    "preserves quick picker segments: %s",
    (_, text, query, expected) => {
      const segments = splitHighlightSegments(text, query);

      expect(segments.map((part) => part.text).join("")).toBe(text);
      expect(
        segments.filter((part) => part.highlighted).map((part) => part.text),
      ).toEqual(expected);
    },
  );
});
