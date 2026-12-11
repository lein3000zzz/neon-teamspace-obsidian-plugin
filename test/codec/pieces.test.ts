import { describe, expect, it } from "vitest";

import { decode, join, pieces, type LinkPiece } from "../../src/codec/pieces";

const lines = [
  "plain text",
  "\\*escaped\\* and \\\\ a backslash",
  "`code with [[x]]` and ``a ` tick``",
  "an unmatched ` tick",
  "&amp; &#37; &#x41; &copy; &nope",
  "<kbd>x</kbd> <https://example.com> <a@b.co> <!-- c --> <not a tag",
  '[a link](https://example.com "title") and ![image](a.png) and @[Ada](user:1)',
  "[nested [brackets]](url) and [a](<with spaces.md>) and [b](x(y)z)",
  "[[wikilink]] [not a link] [x]: y",
  "emoji 🎉 and accents é",
  "",
];

describe("pieces", () => {
  it("keeps every character of the line", () => {
    for (const line of lines) expect(join(pieces(line))).toBe(line);
  });

  it("reads backslash escapes of punctuation only", () => {
    expect(pieces("\\*\\a")).toEqual([
      { kind: "char", raw: "\\*", ch: "*", escaped: true },
      { kind: "char", raw: "\\", ch: "\\", escaped: false },
      { kind: "char", raw: "a", ch: "a", escaped: false },
    ]);
  });

  it("reads code spans whole, but not an unmatched backtick", () => {
    expect(pieces("`a``b`")).toEqual([{ kind: "opaque", raw: "`a``b`" }]);
    expect(pieces("``x`").map((piece) => piece.kind)).toEqual(["char", "char", "char", "char"]);
  });

  it("decodes numeric and common named references, and leaves others whole", () => {
    expect(decode("&amp;&#37;&#x41;&nbsp;")).toBe("&%A\u00a0");
    expect(pieces("&copy;")).toEqual([{ kind: "opaque", raw: "&copy;" }]);
    expect(decode("&#0;")).toBe("�");
  });

  it("names HTML tags, and reads autolinks and comments whole", () => {
    expect(pieces("<kbd>")).toEqual([{ kind: "opaque", raw: "<kbd>", tag: "kbd" }]);
    expect(pieces("</Sup >")).toEqual([{ kind: "opaque", raw: "</Sup >", tag: "sup" }]);
    expect(pieces("<https://x.y/z>")).toEqual([{ kind: "opaque", raw: "<https://x.y/z>" }]);
    expect(pieces("<!-- a -->")).toEqual([{ kind: "opaque", raw: "<!-- a -->" }]);
    expect(pieces("<3").every((piece) => piece.kind === "char")).toBe(true);
  });

  it("reads links with their parts", () => {
    const [link] = pieces('[a *b*](https://x.y/(z) "t")') as [LinkPiece];
    expect(link).toMatchObject({
      kind: "link",
      image: false,
      mention: false,
      text: "a *b*",
      destination: "https://x.y/(z)",
      title: "t",
      tail: ' "t")',
    });
    expect(link.head + link.destination + link.tail).toBe(link.raw);
  });

  it("takes the ! of an image and the @ of a mention into the link", () => {
    const image = pieces("![alt](a.png)")[0] as LinkPiece;
    const mention = pieces("@[Ada](user:1)")[0] as LinkPiece;
    expect(image).toMatchObject({ image: true, head: "![alt](", destination: "a.png" });
    expect(mention).toMatchObject({ mention: true, text: "Ada", destination: "user:1" });
    expect((pieces("\\@[Ada](user:1)")[1] as LinkPiece).mention).toBe(false);
  });

  it("does not read brackets as a link without a destination", () => {
    expect(pieces("[[x]]").every((piece) => piece.kind === "char")).toBe(true);
    expect(pieces("[a](b").every((piece) => piece.kind === "char")).toBe(true);
    expect(pieces("[a](<b)").every((piece) => piece.kind === "char")).toBe(true);
  });
});
