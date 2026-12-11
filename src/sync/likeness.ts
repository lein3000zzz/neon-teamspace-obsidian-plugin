/**
 * Whether a note is another one changed: told by its paragraphs, for a note that moved where no
 * event said so, or whose event came apart from its text, and was edited too. Most of the
 * paragraphs of the note before must still be there, in their order, and not drowned in new
 * ones; a note of one paragraph must still hold it, or most of its words, in their order. Pure,
 * for the tests; the sync pairs notes by it only where one alone is alike.
 */

/** The most cells a comparison weighs: past them, notes are too long to tell. */
const MAX_CELLS = 25_000_000;

/** How much of the paragraphs before must be kept. */
const KEPT_LINES = 0.5;

/** How much of a lone paragraph's words must be kept. */
const KEPT_WORDS = 0.8;

/** The fewest words a lone paragraph is told by when it changed. */
const FEWEST_WORDS = 3;

/**
 * A text's lines that hold something, as Neon's markdown or a note writes them alike: block
 * ids, escapes and emphasis aside, mentions and files as the note's links, case and spaces
 * folded.
 */
function lines(text: string): string[] {
  return text
    .replace(/^<!-- block \S+ -->$/gm, "")
    .replace(/@\[([^\]]*)\]\(page:[^)]*\)/g, "[[$1]]")
    .replace(/!\[([^\]]*)\]\(\/api\/v1\/files\/[^)]*\)/g, "![[$1]]")
    .replace(/[\\*_~=]/g, "")
    .split("\n")
    .map((line) => line.replace(/\s+/g, " ").trim().toLowerCase())
    .filter((line) => line !== "");
}

function words(line: string): string[] {
  return line
    .split(" ")
    .map((word) => word.replace(/^[`#>+\-[\]()!|:]+/, "").replace(/[`#>+\-[\]()!|:.,;?"']+$/, ""))
    .filter((word) => word !== "");
}

/** The length of the longest common subsequence of two lists. */
function common(a: readonly string[], b: readonly string[]): number {
  const ids = new Map<string, number>();
  const idOf = (item: string): number => {
    let id = ids.get(item);
    if (id === undefined) {
      id = ids.size;
      ids.set(item, id);
    }
    return id;
  };
  const left = a.map(idOf);
  const right = b.map(idOf);
  let previous = new Uint32Array(right.length + 1);
  let current = new Uint32Array(right.length + 1);
  for (const item of left) {
    for (let j = 0; j < right.length; j += 1) {
      current[j + 1] =
        right[j] === item ? previous[j]! + 1 : Math.max(previous[j + 1]!, current[j]!);
    }
    [previous, current] = [current, previous];
  }
  return previous[right.length]!;
}

/**
 * Whether `after` reads as `before` changed: at least half of `before`'s paragraphs kept, in
 * order, and at most about as many again added; a lone paragraph kept, or edited with most of
 * its words kept. Two empty texts, or one, are never alike: only a name tells empty notes apart.
 */
export function alike(before: string, after: string): boolean {
  const a = lines(before);
  const b = lines(after);
  if (a.length === 0 || b.length === 0) return false;
  if (b.length > 2 * a.length + 20 || a.length * b.length > MAX_CELLS) return false;
  if (a.length === 1) {
    const only = a[0]!;
    if (b.includes(only)) return true;
    const kept = words(only);
    if (kept.length < FEWEST_WORDS) return false;
    return b.some((line) => common(kept, words(line)) >= KEPT_WORDS * kept.length);
  }
  return common(a, b) >= KEPT_LINES * a.length;
}
