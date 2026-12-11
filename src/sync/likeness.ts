/**
 * Whether a note is another one changed: told by its words, for a note that moved where no
 * event said so, or whose event came apart from its text, and was edited too. Most of the
 * words of the note before must still be there, in their order, and not drowned in new ones.
 * Pure, for the tests; the sync pairs notes by it only where one alone is alike.
 */

/** The most cells a comparison of words weighs; past them, lines are compared instead. */
const MAX_CELLS = 4_000_000;
/** The most cells a comparison of lines weighs: past them, notes are too long to tell. */
const MAX_LINE_CELLS = 25_000_000;

/** How much of the text before must be kept. */
const KEPT = 0.6;

/** A text's words, as Neon's markdown or a note writes them: marks, escapes and block ids aside. */
function words(text: string): string[] {
  return text
    .replace(/^<!-- block \S+ -->$/gm, "")
    .replace(/\\/g, "")
    .split(/\s+/)
    .map((word) =>
      word
        .replace(/^[*_~`=#>+\-[\]()!|:]+/, "")
        .replace(/[*_~`=#>+\-[\]()!|:.,;?"']+$/, "")
        .toLowerCase(),
    )
    .filter((word) => word !== "");
}

/** A text's lines that hold something, trimmed, for texts too long to compare word by word. */
function lines(text: string): string[] {
  return text
    .replace(/^<!-- block \S+ -->$/gm, "")
    .replace(/\\/g, "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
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
 * Whether `after` reads as `before` changed: most of `before`'s words kept, in order, and at
 * most about as many again added. Two empty texts, or one, are never alike: only a name tells
 * empty notes apart.
 */
export function alike(before: string, after: string): boolean {
  let a = words(before);
  let b = words(after);
  if (a.length === 0 || b.length === 0) return false;
  if (a.length * b.length > MAX_CELLS) {
    a = lines(before);
    b = lines(after);
    if (a.length * b.length > MAX_LINE_CELLS) return false;
  }
  return common(a, b) >= KEPT * a.length && b.length <= 2 * a.length + 50;
}
