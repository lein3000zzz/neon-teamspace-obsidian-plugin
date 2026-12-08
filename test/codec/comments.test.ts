import { describe, expect, it } from "vitest";

import {
  extractComments,
  hideCommentMarks,
  insertComments,
  showCommentMarks,
} from "../../src/codec/comments";

const roundTrip = (note: string): void => {
  const { text, comments } = extractComments(note);
  expect(insertComments(text, comments)).toBe(note);
};

describe("extractComments", () => {
  it("takes inline comments out with the space before them", () => {
    expect(extractComments("a %%one%% b\nc %%two%%\n").text).toBe("a b\nc\n");
    expect(extractComments("%%start%% of a line\n").text).toBe("of a line\n");
    expect(extractComments("a%%glued%%b\n").text).toBe("ab\n");
  });

  it("takes comment lines out whole, with a blank line they leave behind", () => {
    expect(extractComments("a\n\n%%\nmany\nlines\n%%\n\nb\n").text).toBe("a\n\nb\n");
    expect(extractComments("a\n%% own line %%\nb\n").text).toBe("a\nb\n");
    expect(extractComments("> a\n> %% quoted %%\n> b\n").text).toBe("> a\n> b\n");
  });

  it("takes HTML comments too, which Obsidian hides as well", () => {
    expect(extractComments("a <!-- hidden --> b\n<!-- block x -->\nc\n").text).toBe("a b\nc\n");
  });

  it("runs an unclosed comment to the end, but for the last line ending, and says so", () => {
    const { text, comments } = extractComments("a %%closed%%\nb %% rest\nof it\n");
    expect(text).toBe("a\nb\n");
    expect(comments.map((comment) => comment.closed)).toEqual([true, false]);
  });

  it("finds no comment in code or behind a backslash", () => {
    for (const note of [
      "`%%code%%` here\n",
      "```\n%% fenced %%\n```\n",
      "    %% indented %%\n",
      "\\%% escaped\n",
    ]) {
      expect(extractComments(note).comments).toEqual([]);
    }
  });

  it("puts every comment back exactly where it was", () => {
    for (const note of [
      "a %%one%% b %%two%% c\n",
      "%%first%%%%second%%\n",
      "# T\n\n%%\nblock\n%%\n\n%%another%%\n\ntext\n",
      "text %%open to the end\nand more\n",
      "- item %%c%%\n- %%only%%\n",
      "no newline at the end %%c%%",
      "a\n\n%%last%%",
      "",
    ]) {
      roundTrip(note);
    }
  });
});

describe("insertComments", () => {
  it("finds the anchors again after the text around them changed", () => {
    const { comments } = extractComments(
      "# Plan\n\nThe first step %%mine%% comes first.\n\n%%a block%%\n\nThe end.\n",
    );
    const changed = "# Plan\n\nA new paragraph.\n\nThe first step comes first.\n\nThe end.\n";
    expect(insertComments(changed, comments)).toBe(
      "# Plan\n\nA new paragraph.\n\nThe first step %%mine%% comes first.\n\n%%a block%%\n\nThe end.\n",
    );
  });

  it("puts a block comment at the start of a line even when its anchor moved inside one", () => {
    const { comments } = extractComments("alpha\n%%c%%\nomega\n");
    expect(insertComments("alphaomega\n", comments)).toBe("alphaomega\n%%c%%\n");
  });

  it("keeps a comment whose anchors are gone, at the end", () => {
    const { comments } = extractComments("Some text here %%keep me%% and there.\n");
    expect(insertComments("Entirely different.\n", comments)).toBe(
      "Entirely different.\n\n%%keep me%%\n",
    );
  });
});

describe("hideCommentMarks", () => {
  it("leaves no %% to cut outside code, and shows each again", () => {
    for (const line of [
      "50%% off",
      "%%%",
      "%%%%",
      "\\%% and \\\\%%",
      '[50%% off](https://e.com/a%%b "t%%") <https://e.com/%%>',
      "[[50%% off]] and `%%code%%` and `` a`%%`b ``",
      "an unclosed `%% code and %% then",
    ]) {
      const hidden = hideCommentMarks(line);
      expect(extractComments(hidden).comments).toEqual([]);
      expect(showCommentMarks(hidden)).toBe(line);
    }
    expect(hideCommentMarks("100%% `%%` \\%%")).toBe("100%&#37; `%%` \\%&#37;");
  });
});
