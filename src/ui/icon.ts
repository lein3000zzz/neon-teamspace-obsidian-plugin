/**
 * Neon's mark, the N of thirteen dots its docs and apps show, as an icon of Obsidian's: drawn
 * in the text's colour, in the 100 by 100 box `addIcon` draws icons in.
 */

/** The icon's id, for the ribbon, the panel's tab and the menus. */
export const NEON_ICON = "neon-teamspace";

const DOTS: Array<[number, number]> = [
  [10, 10],
  [10, 30],
  [10, 50],
  [10, 70],
  [10, 90],
  [30, 30],
  [50, 50],
  [70, 70],
  [90, 10],
  [90, 30],
  [90, 50],
  [90, 70],
  [90, 90],
];

/** The icon's SVG content, without the `<svg>` around it, which Obsidian adds. */
export const NEON_ICON_SVG = DOTS.map(
  ([x, y]) => `<circle cx="${x}" cy="${y}" r="7.5" fill="currentColor"/>`,
).join("");
