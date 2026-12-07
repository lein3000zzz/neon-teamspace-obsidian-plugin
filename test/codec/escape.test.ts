import { describe, expect, it } from "vitest";

import { escapeLineStart, escapeText } from "../../src/codec/escape";

describe("escapeText, as Neon's writer escapes", () => {
  it("escapes markdown's syntax characters always", () => {
    expect(escapeText("\\ * ` [ ] < ~")).toBe("\\\\ \\* \\` \\[ \\] \\< \\~");
  });

  it("escapes _ but inside a word", () => {
    expect(escapeText("snake_case _a b_ é_é")).toBe("snake_case \\_a b\\_ é_é");
  });

  it("escapes & before what would read as a reference", () => {
    expect(escapeText("a & b &amp &#1 &")).toBe("a & b \\&amp \\&#1 &");
  });

  it("escapes | in a table cell and # where it could close a heading", () => {
    expect(escapeText("a|b", { cell: true })).toBe("a\\|b");
    expect(escapeText("a|b")).toBe("a|b");
    expect(escapeText("#a b #c d#e", { heading: true })).toBe("\\#a b \\#c d#e");
    expect(escapeText("b #c")).toBe("b #c");
  });

  it("writes a carriage return as a reference, and leaves the rest", () => {
    expect(escapeText("a\rb $=%^!{}")).toBe("a&#13;b $=%^!{}");
  });
});

describe("escapeLineStart", () => {
  it("escapes what would open a block", () => {
    for (const [text, escaped] of [
      ["# a", "\\# a"],
      ["> a", "\\> a"],
      ["-a", "\\-a"],
      ["+1", "\\+1"],
      ["==", "\\=="],
      [":::toggle", "\\:::toggle"],
      ["1. a", "1\\. a"],
      ["123456789) a", "123456789\\) a"],
    ]) {
      expect(escapeLineStart(text!)).toBe(escaped);
    }
  });

  it("leaves what would not", () => {
    for (const text of ["a", "::", "1234567890. a", "1a", "*a*", ""]) {
      expect(escapeLineStart(text)).toBe(text);
    }
  });
});
