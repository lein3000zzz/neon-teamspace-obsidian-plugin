/**
 * The changes that turn one text into another, line by line, for a note open in an editor:
 * applied through the Editor API, they leave the lines between them alone, and the cursor and
 * folds on those lines stay. Pure, for the tests.
 */

import type { TextChange } from "./vault";

/**
 * The most cells the comparison of the lines that differ weighs; past them, the changed part
 * goes as one change, from the first line that differs to the last.
 */
const MAX_CELLS = 4_000_000;

/** A text's lines, each with its line ending. */
function splitKeep(text: string): string[] {
  const lines: string[] = [];
  let start = 0;
  for (let at = text.indexOf("\n"); at >= 0; at = text.indexOf("\n", start)) {
    lines.push(text.slice(start, at + 1));
    start = at + 1;
  }
  if (start < text.length) lines.push(text.slice(start));
  return lines;
}

/** The pairs of lines of `a` and `b` a longest common subsequence keeps, in order. */
function commonLines(a: readonly string[], b: readonly string[]): Array<[number, number]> {
  const n = a.length;
  const m = b.length;
  if (n === 0 || m === 0 || n * m > MAX_CELLS) return [];
  // lengths[i][j]: the longest common subsequence of a[i..] and b[j..].
  const width = m + 1;
  const lengths = new Uint32Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      lengths[i * width + j] =
        a[i] === b[j]
          ? lengths[(i + 1) * width + j + 1]! + 1
          : Math.max(lengths[(i + 1) * width + j]!, lengths[i * width + j + 1]!);
    }
  }
  const pairs: Array<[number, number]> = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      pairs.push([i, j]);
      i += 1;
      j += 1;
    } else if (lengths[(i + 1) * width + j]! >= lengths[i * width + j + 1]!) {
      i += 1;
    } else {
      j += 1;
    }
  }
  return pairs;
}

/**
 * The changes that turn `before` into `after`, each a range of `before` and its new text, in
 * order and apart from each other; none when the two are the same.
 */
export function textChanges(before: string, after: string): TextChange[] {
  if (before === after) return [];
  const a = splitKeep(before);
  const b = splitKeep(after);
  // The lines both start and end with stay out of the comparison.
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head += 1;
  let tail = 0;
  while (
    tail < a.length - head &&
    tail < b.length - head &&
    a[a.length - 1 - tail] === b[b.length - 1 - tail]
  )
    tail += 1;
  const midA = a.slice(head, a.length - tail);
  const midB = b.slice(head, b.length - tail);
  const offsets = [0];
  for (const line of a) offsets.push(offsets[offsets.length - 1]! + line.length);
  const changes: TextChange[] = [];
  let ia = 0;
  let ib = 0;
  const flush = (untilA: number, untilB: number): void => {
    if (untilA > ia || untilB > ib) {
      changes.push({
        from: offsets[head + ia]!,
        to: offsets[head + untilA]!,
        text: midB.slice(ib, untilB).join(""),
      });
    }
    ia = untilA;
    ib = untilB;
  };
  for (const [ka, kb] of commonLines(midA, midB)) {
    flush(ka, kb);
    ia = ka + 1;
    ib = kb + 1;
  }
  flush(midA.length, midB.length);
  return changes;
}

/** Applies changes made against `text`, as `textChanges` gives them. */
export function applyChanges(text: string, changes: readonly TextChange[]): string {
  let out = "";
  let at = 0;
  for (const change of changes) {
    out += text.slice(at, change.from) + change.text;
    at = change.to;
  }
  return out + text.slice(at);
}

/**
 * A three-way merge of texts, line by line: the changes `ours` and `theirs` each made to `base`,
 * made together. A change both made the same counts once. Null when they changed the same
 * lines, or added lines at the same place, each another way.
 */
export function mergeTexts(base: string, ours: string, theirs: string): string | null {
  if (ours === theirs) return ours;
  if (ours === base) return theirs;
  if (theirs === base) return ours;
  const mine = textChanges(base, ours);
  const others = textChanges(base, theirs);
  const all = [
    ...mine.map((change) => ({ change, side: 0 })),
    ...others.map((change) => ({ change, side: 1 })),
  ].sort((a, b) => a.change.from - b.change.from || a.change.to - b.change.to || a.side - b.side);
  const merged: TextChange[] = [];
  for (const { change } of all) {
    const last = merged[merged.length - 1];
    if (last === undefined) {
      merged.push(change);
      continue;
    }
    if (last.from === change.from && last.to === change.to && last.text === change.text) continue;
    const overlap =
      change.from < last.to ||
      (change.from === last.from && (change.to === change.from || last.to === last.from));
    if (overlap) return null;
    merged.push(change);
  }
  return applyChanges(base, merged);
}
