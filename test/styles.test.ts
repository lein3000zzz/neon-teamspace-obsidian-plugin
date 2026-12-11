/** The panel's styles: Obsidian's variables alone, and text that reads in either theme. */

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

const css = readFileSync(join(import.meta.dirname, "..", "styles.css"), "utf8");

/** Each rule's selectors and body. */
function rules(): Array<{ selectors: string; body: string }> {
  const found: Array<{ selectors: string; body: string }> = [];
  const pattern = /([^{}]+)\{([^{}]*)\}/g;
  for (let match = pattern.exec(css); match !== null; match = pattern.exec(css))
    found.push({ selectors: match[1]!.replace(/\/\*[\s\S]*?\*\//g, "").trim(), body: match[2]! });
  return found;
}

describe("the panel's styles", () => {
  it("colour no small tag's text, which would not read against its background", () => {
    const tags = rules().filter((rule) => rule.selectors.includes(".neon-teamspace-tag"));
    expect(tags.length).toBeGreaterThan(1);
    for (const rule of tags) {
      const color = /(?:^|[\s;])color:\s*([^;]+);/.exec(rule.body)?.[1]?.trim();
      if (color !== undefined) expect(color, rule.selectors).toBe("var(--text-normal)");
    }
  });

  it("use none but Obsidian's colours", () => {
    expect(css).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(|oklch\(/i);
  });

  it("drop Obsidian's button look from the panel's rows and headings, over its own rule", () => {
    // Obsidian styles `button:not(.clickable-icon)`, one class and one element: a rule that
    // drops that look needs more than one class to win.
    for (const cls of ["neon-teamspace-row-main", "neon-teamspace-section-toggle"]) {
      const plain = rules().filter(
        (rule) =>
          rule.selectors.split(",").some((selector) => selector.trim().endsWith(`.${cls}`)) &&
          /background:\s*transparent/.test(rule.body),
      );
      expect(plain.length, cls).toBeGreaterThan(0);
      for (const rule of plain)
        for (const selector of rule.selectors.split(","))
          expect(selector.trim(), cls).toBe(`.neon-teamspace-panel button.${cls}`);
    }
  });
});
