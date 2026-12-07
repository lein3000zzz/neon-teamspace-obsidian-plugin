import { describe, expect, it } from "vitest";

import { blockOfLine, stripBlockIds, withBlockIds } from "../../src/codec/block-ids";

const id = (n: number): string => `0193a5b2-0000-7000-8000-${n.toString(16).padStart(12, "0")}`;
const line = (n: number, prefix = ""): string => `${prefix}<!-- block ${id(n)} -->`;

const markdown = [
  line(1),
  "# Title",
  "",
  line(2),
  "",
  line(3),
  "- item",
  `  ${line(4)}`,
  "  - nested",
  "",
  line(5),
  "> quoted",
  ">",
  `> ${line(6)}`,
  "> - in the quote",
  "",
  line(7),
  "```",
  line(99),
  "```",
  "",
  line(8),
  "",
].join("\n");

describe("block-id lines", () => {
  it("come out of the body and go back exactly", () => {
    const { body, ids } = stripBlockIds(markdown);
    expect(body).not.toContain(`block ${id(1)}`);
    expect(withBlockIds(body, ids)).toBe(markdown);
  });

  it("stay in code, where they are text", () => {
    const { body, ids } = stripBlockIds(markdown);
    expect(body).toContain(line(99));
    expect(ids.map((entry) => entry.id)).not.toContain(id(99));
  });

  it("record where each stood, its prefix, and whether it names an empty paragraph", () => {
    const { ids } = stripBlockIds(markdown);
    expect(ids.map(({ id: name, line: at, empty }) => [name.slice(-1), at, empty])).toEqual([
      ["1", 0, false],
      ["2", 2, true],
      ["3", 3, false],
      ["4", 4, false],
      ["5", 6, false],
      ["6", 8, false],
      ["7", 10, false],
      ["8", 14, true],
    ]);
    expect(ids[3]!.raw).toBe(`  ${line(4)}`);
    expect(ids[5]!.raw).toBe(`> ${line(6)}`);
  });

  it("undo the percent-encoding of an id", () => {
    const { ids } = stripBlockIds("<!-- block a%20b -->\ntext\n");
    expect(ids[0]!.id).toBe("a b");
  });

  it("go back into a body of nothing but empty paragraphs", () => {
    const only = `${line(1)}\n\n${line(2)}\n`;
    const { body, ids } = stripBlockIds(only);
    expect(body).toBe("\n");
    expect(withBlockIds(body, ids)).toBe(only);
  });

  it("tell which block a line of the body is in", () => {
    const { ids } = stripBlockIds(markdown);
    expect(blockOfLine(ids, 0)).toBe(id(1));
    expect(blockOfLine(ids, 3)).toBe(id(3));
    expect(blockOfLine(ids, 7)).toBe(id(5));
    expect(blockOfLine(ids, 8)).toBe(id(6));
  });
});
