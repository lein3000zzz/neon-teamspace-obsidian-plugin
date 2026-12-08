import { describe, expect, it } from "vitest";

import { classify, continues, joinLines, render, splitLines } from "../../src/codec/lines";

const kinds = (text: string, indentedCode = true): string[] =>
  classify(splitLines(text).lines, indentedCode).map((line) => line.kind);

describe("splitLines and joinLines", () => {
  it("round-trip, with or without a final line ending", () => {
    for (const text of ["", "a", "a\n", "a\n\nb", "a\nb\n"]) {
      const { lines, final } = splitLines(text);
      expect(joinLines(lines, final)).toBe(text);
    }
  });
});

describe("classify", () => {
  it("places headings, breaks, tables and text", () => {
    expect(kinds("# H\n\n---\n\n| a | b |\n| - | - |\n| 1 | 2 |\n\ntext")).toEqual([
      "heading",
      "blank",
      "break",
      "blank",
      "table",
      "table",
      "table",
      "blank",
      "text",
    ]);
  });

  it("reads a table without outer pipes by its delimiter row", () => {
    expect(kinds("a | b\n--|--\n1 | 2")).toEqual(["table", "table", "table"]);
    expect(kinds("a | b\nnot a table")).toEqual(["text", "text"]);
  });

  it("puts a heading's #s in its prefix and its closing sequence in its suffix", () => {
    const [line] = classify(["## Title #tag ##"]);
    expect(line).toMatchObject({ prefix: "## ", content: "Title #tag", suffix: " ##" });
    expect(render(line!)).toBe("## Title #tag ##");
  });

  it("knows a setext underline from a break", () => {
    expect(kinds("Title\n---")).toEqual(["text", "setext"]);
    expect(kinds("\n---")).toEqual(["blank", "break"]);
  });

  it("follows fences, in quotes too, and ends them with their quote", () => {
    expect(kinds("```\n# not a heading\n```\ntext")).toEqual(["fence", "code", "fence", "text"]);
    expect(kinds("~~~~\n~~~\n~~~~")).toEqual(["fence", "code", "fence"]);
    expect(kinds("> ```\n> code\nafter")).toEqual(["fence", "code", "text"]);
  });

  it("reads indented code only after a blank line, and not inside a list item", () => {
    expect(kinds("text\n\n    code")).toEqual(["text", "blank", "code"]);
    expect(kinds("text\n    more text")).toEqual(["text", "text"]);
    expect(kinds("- item\n\n    more of the item")).toEqual(["text", "blank", "text"]);
    expect(kinds("text\n\n    code", false)).toEqual(["text", "blank", "text"]);
  });

  it("puts quote markers, list markers and task boxes in the prefix", () => {
    const [quote, item, task, nested] = classify(["> > a", "1. b", "- [x] c", "> - - d"]);
    expect(quote).toMatchObject({ prefix: "> > ", content: "a", quote: 2, item: false });
    expect(item).toMatchObject({ prefix: "1. ", content: "b", item: true });
    expect(task).toMatchObject({ prefix: "- [x] ", content: "c", item: true });
    expect(nested).toMatchObject({ prefix: "> - - ", content: "d", quote: 1, item: true });
  });

  it("reads Neon's ::: lines as its own", () => {
    expect(kinds(":::toggle A\n:::")).toEqual(["extension", "extension"]);
  });
});

describe("continues", () => {
  it("joins text lines of one paragraph, lazy ones included", () => {
    const lines = classify(["a", "b", "- c", "d", "> e", "f", "", "g"]);
    expect([0, 1, 2, 3, 4, 5, 6].map((at) => continues(lines[at], lines[at + 1]))).toEqual([
      true,
      false,
      true,
      false,
      true,
      false,
      false,
    ]);
  });

  it("starts a paragraph after a list item with nothing after its marker", () => {
    const lines = classify(["-", "  a", "- [ ]", "  b", "- c", "  d"]);
    expect([0, 2, 4].map((at) => continues(lines[at], lines[at + 1]))).toEqual([
      false,
      false,
      true,
    ]);
  });
});
