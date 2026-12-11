import { describe, expect, it } from "vitest";

import { alike } from "../../src/sync/likeness";

describe("telling a note changed from another note", () => {
  it("takes a note with a paragraph added, or a sentence changed, for the same note", () => {
    expect(alike("Fresh", "Fresh\n\nAdded later")).toBe(true);
    expect(
      alike(
        "# Plan\n\nThe first goal is speed.\n\nThe second goal is calm.",
        "# Plan\n\nThe first goal is speed, above all.\n\nThe second goal is calm.\n\nA third.",
      ),
    ).toBe(true);
  });

  it("reads Neon's markdown and the note alike, escapes and block ids aside", () => {
    expect(
      alike(
        "<!-- block 0193 -->\nSee \\[\\[Roadmap\\]\\] and **this**\n\n<!-- block 0194 -->\nMore",
        "See [[Roadmap]] and __this__\n\nMore\n\nAnd a line of mine",
      ),
    ).toBe(true);
  });

  it("does not take another note for it, nor an empty one", () => {
    expect(alike("Teammate's meeting notes", "My private thoughts")).toBe(false);
    expect(
      alike(
        "The first goal is speed. The second goal is calm.",
        "A list of the books I read this year, and what I thought of them.",
      ),
    ).toBe(false);
    expect(alike("", "")).toBe(false);
    expect(alike("Text", "")).toBe(false);
  });

  it("does not take a note grown to many times its size for it", () => {
    const grown = ["Fresh", ...Array.from({ length: 80 }, (_, n) => `Line ${n}`)].join("\n\n");
    expect(alike("Fresh", grown)).toBe(false);
    expect(alike("Fresh", "Fresh start")).toBe(false);
  });

  it("does not take notes alike in their words alone, paragraph by paragraph another", () => {
    expect(
      alike(
        "Local paragraph 23\n\nNeon paragraph 25\n\nLocal paragraph 31",
        "Local paragraph 17\n\nLocal paragraph 27\n\nNeon paragraph 28\n\nLocal paragraph 36",
      ),
    ).toBe(false);
    expect(alike("Local paragraph 23", "Local paragraph 17")).toBe(false);
    expect(alike("The first goal is speed.", "The first goal is speed, above all.")).toBe(true);
  });

  it("compares long notes line by line", () => {
    const long = Array.from({ length: 3000 }, (_, n) => `Line ${n} of the note`).join("\n");
    expect(alike(long, `${long}\nOne more line`)).toBe(true);
    const other = Array.from({ length: 3000 }, (_, n) => `Another ${n} thing`).join("\n");
    expect(alike(long, other)).toBe(false);
  });
});
