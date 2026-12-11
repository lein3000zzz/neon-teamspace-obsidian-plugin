/**
 * Neon's markdown names each block on a line of its own before it, `<!-- block <id> -->`, at
 * the block's level: indented under a list item, after `> ` in a quote. A note never shows
 * those lines. The codec takes them out into a sidecar map that records each one exactly, so
 * that putting them back gives Neon's markdown byte for byte.
 */

import { classify, joinLines, splitLines } from "./lines";

/** A block-id line taken out of Neon's markdown. */
export interface BlockId {
  /** The block's id, percent-decoding undone. */
  id: string;
  /** The line of the body the block-id line stood before; the body's length for its end. */
  line: number;
  /** The block-id line as it was written, its prefix included. */
  raw: string;
  /** Whether it names an empty paragraph, which has no lines of its own. */
  empty: boolean;
}

const ID_LINE = /^((?:[ \t]*>[ \t]?)*[ \t]*)<!-- block (\S+) -->[ \t]*$/;

function decodeId(id: string): string {
  try {
    return decodeURIComponent(id);
  } catch {
    return id;
  }
}

/** Neon's markdown without its block-id lines, and where each one stood. */
export function stripBlockIds(markdown: string): { body: string; ids: BlockId[] } {
  const { lines, final } = splitLines(markdown);
  const placed = classify(lines, false);
  const body: string[] = [];
  const ids: BlockId[] = [];
  lines.forEach((text, index) => {
    const kind = placed[index]!.kind;
    const match = kind === "code" || kind === "fence" ? null : ID_LINE.exec(text);
    if (!match) {
      body.push(text);
      return;
    }
    const next = lines[index + 1];
    const nextContent = next === undefined ? "" : next.replace(/^(?:[ \t]*>[ \t]?)*[ \t]*/, "");
    const empty = next === undefined || nextContent === "" || ID_LINE.test(next);
    ids.push({ id: decodeId(match[2]!), line: body.length, raw: text, empty });
  });
  return { body: joinLines(body, final), ids };
}

/** Neon's markdown again, from a body and the block-id lines taken out of it. */
export function withBlockIds(body: string, ids: readonly BlockId[]): string {
  const { lines, final } = splitLines(body);
  const out: string[] = [];
  let next = 0;
  for (let index = 0; index <= lines.length; index += 1) {
    while (next < ids.length && ids[next]!.line === index) {
      out.push(ids[next]!.raw);
      next += 1;
    }
    if (index < lines.length) out.push(lines[index]!);
  }
  return joinLines(out, final || (lines.length === 0 && out.length > 0));
}

/** The id of the block whose lines hold line `line` of the body, or null before the first. */
export function blockOfLine(ids: readonly BlockId[], line: number): string | null {
  let found: string | null = null;
  for (const entry of ids) {
    if (entry.line > line) break;
    if (!entry.empty) found = entry.id;
  }
  return found;
}
