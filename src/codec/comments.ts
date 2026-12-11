/**
 * Comments stay in the vault. Obsidian hides `%%…%%` and `<!-- … -->` when it shows a note,
 * and Neon would show them to the whole team, so the codec cuts them out before a push and
 * puts them back after a pull. Each comment is anchored by the text around it in the note
 * without comments, so it finds its place again after the page changed on the server. A
 * comment whose place is gone goes to the end of the note: none is ever lost.
 */

import { isPunctuation } from "./pieces";
import { classify, splitLines } from "./lines";

/** A comment cut from a note. */
export interface LocalComment {
  /** What was cut: the comment, and the white space or lines that went with it. */
  cut: string;
  /** The text before and after where it stood, in the note without comments. */
  before: string;
  after: string;
  /** Where it stood in the note without comments, and how long that note was. */
  offset: number;
  length: number;
  /** Whether it stood on lines of its own. */
  block: boolean;
  /**
   * Whether it was closed. An unclosed comment hides the rest of the note, so none of that
   * rest is sent; a note whose open comment hides what its page holds waits to be pushed until
   * the comment is closed.
   */
  closed: boolean;
}

/** How much text around a comment anchors it. */
const CONTEXT = 48;

const OPENERS: ReadonlyArray<readonly [string, string]> = [
  ["%%", "%%"],
  ["<!--", "-->"],
];

interface Span {
  start: number;
  end: number;
  closed?: boolean;
}

/**
 * Where the code span whose backticks start at `column` ends: past its closing run, or past
 * the opening run when nothing closes it.
 */
function codeSpanEnd(line: string, column: number): number {
  let run = column;
  while (run < line.length && line[run] === "`") run += 1;
  const fence = "`".repeat(run - column);
  let close = line.indexOf(fence, run);
  while (close >= 0 && line[close + fence.length] === "`") {
    let skip = close;
    while (line[skip] === "`") skip += 1;
    close = line.indexOf(fence, skip);
  }
  return close >= 0 ? close + fence.length : run;
}

/** The first comment in `text` at or after `from`, outside code. */
function nextComment(text: string, from: number): Span | null {
  const { lines } = splitLines(text);
  const kinds = classify(lines, true);
  let lineStart = 0;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    const lineEnd = lineStart + line.length;
    const kind = kinds[index]!.kind;
    if (lineEnd >= from && kind !== "code" && kind !== "fence") {
      let column = Math.max(0, from - lineStart);
      while (column < line.length) {
        const c = line[column]!;
        if (c === "\\" && column + 1 < line.length && isPunctuation(line[column + 1]!)) {
          column += 2;
          continue;
        }
        if (c === "`") {
          column = codeSpanEnd(line, column);
          continue;
        }
        const opener = OPENERS.find(([open]) => line.startsWith(open, column));
        if (opener) {
          const start = lineStart + column;
          const close = text.indexOf(opener[1], start + opener[0].length);
          if (close >= 0) return { start, end: close + opener[1].length, closed: true };
          // An unclosed comment hides the rest of the note, but not its final line ending.
          const end = text.replace(/\n+$/, "").length;
          return { start, end: Math.max(end, start + opener[0].length), closed: false };
        }
        column += 1;
      }
    }
    lineStart = lineEnd + 1;
  }
  return null;
}

/** How a pulled note writes the second `%` of a `%%` in Neon's text: a character reference. */
const PERCENT = "&#37;";

/**
 * Walks a line as `nextComment` reads it, past escapes and code spans, and rewrites each `%`
 * that follows one: as `&#37;` to hide the pair, and back from it to show the pair again.
 */
function rewriteMarks(line: string, show: boolean): string {
  let out = "";
  // Whether the last character outside code stood for `%`.
  let percent = false;
  let column = 0;
  while (column < line.length) {
    const c = line[column]!;
    if (c === "\\" && column + 1 < line.length && isPunctuation(line[column + 1]!)) {
      out += line.slice(column, column + 2);
      percent = line[column + 1] === "%";
      column += 2;
      continue;
    }
    if (c === "`") {
      const end = codeSpanEnd(line, column);
      out += line.slice(column, end);
      percent = false;
      column = end;
      continue;
    }
    if (percent && show && line.startsWith(PERCENT, column)) {
      out += "%";
      percent = false;
      column += PERCENT.length;
      continue;
    }
    if (percent && !show && c === "%") {
      out += PERCENT;
      percent = false;
      column += 1;
      continue;
    }
    out += c;
    percent = c === "%";
    column += 1;
  }
  return out;
}

/**
 * A pulled line without a `%%` that a push would cut as a comment: the second `%` of each is
 * written `&#37;`, which reads the same, wherever it stands outside code: in text, a link's
 * text, destination or title, an autolink, or a wikilink. Obsidian would hide what follows a
 * `%%`, and the next push would take it from the page.
 */
export function hideCommentMarks(line: string): string {
  return rewriteMarks(line, false);
}

/** A line of a note to push, with each `%%` that `hideCommentMarks` wrote otherwise put back. */
export function showCommentMarks(line: string): string {
  return rewriteMarks(line, true);
}

const ONLY_QUOTES = /^(?:[ \t]*>[ \t]?)*[ \t]*$/;
const ONLY_CONTAINER =
  /^(?:[ \t]*>[ \t]?)*(?:[ \t]*(?:[-*+]|[0-9]{1,9}[.)])[ \t]+(?:\[[ xX]\][ \t]+)?)*[ \t]*$/;

function lineStartOf(text: string, offset: number): number {
  return text.lastIndexOf("\n", offset - 1) + 1;
}

function lineEndOf(text: string, offset: number): number {
  const end = text.indexOf("\n", offset);
  return end < 0 ? text.length : end;
}

function blankLineAt(text: string, start: number): boolean {
  return ONLY_QUOTES.test(text.slice(start, lineEndOf(text, start)));
}

/** What to cut for a comment, and whether it stands on lines of its own. */
function cutFor(text: string, span: Span): Span & { block: boolean } {
  const startOfLine = lineStartOf(text, span.start);
  const endOfLine = lineEndOf(text, span.end);
  const before = text.slice(startOfLine, span.start);
  const after = text.slice(span.end, endOfLine);
  if (ONLY_QUOTES.test(before) && after.trim() === "") {
    let start = startOfLine;
    let end = endOfLine < text.length ? endOfLine + 1 : endOfLine;
    if (end === text.length && start > 0 && !text.endsWith("\n")) start -= 1;
    const blankBefore = start === 0 || blankLineAt(text, lineStartOf(text, start - 1));
    if (blankBefore && end < text.length && blankLineAt(text, end)) {
      const next = lineEndOf(text, end);
      end = next < text.length ? next + 1 : next;
    }
    return { start, end, block: true };
  }
  if (after.trim() === "") {
    const lead = /[ \t]*$/.exec(before)![0].length;
    return { start: span.start - lead, end: endOfLine, block: false };
  }
  const trail = /^[ \t]*/.exec(after)![0].length;
  if (ONLY_CONTAINER.test(before)) {
    return { start: span.start, end: span.end + trail, block: false };
  }
  const lead = /[ \t]*$/.exec(before)![0].length;
  if (lead > 0 && trail > 0) return { start: span.start - lead, end: span.end, block: false };
  return { start: span.start, end: span.end, block: false };
}

/** A note without its comments, and the comments with their anchors. */
export function extractComments(note: string): { text: string; comments: LocalComment[] } {
  let text = note;
  const cuts: Array<{ cut: string; offset: number; block: boolean; closed: boolean }> = [];
  let from = 0;
  for (;;) {
    const span = nextComment(text, from);
    if (!span) break;
    const cut = cutFor(text, span);
    cuts.push({
      cut: text.slice(cut.start, cut.end),
      offset: cut.start,
      block: cut.block,
      closed: span.closed !== false,
    });
    text = text.slice(0, cut.start) + text.slice(cut.end);
    from = cut.start;
  }
  const comments = cuts.map(({ cut, offset, block, closed }) => ({
    cut,
    before: text.slice(Math.max(0, offset - CONTEXT), offset),
    after: text.slice(offset, offset + CONTEXT),
    offset,
    length: text.length,
    block,
    closed,
  }));
  return { text, comments };
}

/** Every place `needle` is in `text`. */
function occurrences(text: string, needle: string): number[] {
  const found: number[] = [];
  if (needle === "") return found;
  for (let at = text.indexOf(needle); at >= 0; at = text.indexOf(needle, at + 1)) found.push(at);
  return found;
}

function nearest(candidates: number[], expected: number): number | null {
  let best: number | null = null;
  for (const candidate of candidates) {
    if (best === null || Math.abs(candidate - expected) < Math.abs(best - expected)) {
      best = candidate;
    }
  }
  return best;
}

/** Where a comment goes back in `text`, or null when its anchors are gone. */
function locate(text: string, comment: LocalComment): number | null {
  const expected =
    comment.length === 0
      ? text.length
      : Math.round((comment.offset / comment.length) * text.length);
  for (const size of [CONTEXT, 24, 12]) {
    const before = comment.before.slice(-size);
    const after = comment.after.slice(0, size);
    if (before === "" && after === "") break;
    const both = nearest(
      occurrences(text, before + after).map((at) => at + before.length),
      expected,
    );
    if (both !== null) return both;
  }
  for (const size of [CONTEXT, 24, 12]) {
    const before = comment.before.slice(-size);
    if (before.length >= Math.min(size, 6)) {
      const found = nearest(
        occurrences(text, before).map((at) => at + before.length),
        expected,
      );
      if (found !== null) return found;
    }
    const after = comment.after.slice(0, size);
    if (after.length >= Math.min(size, 6)) {
      const found = nearest(occurrences(text, after), expected);
      if (found !== null) return found;
    }
  }
  if (comment.before === "" && comment.after === "") return Math.min(expected, text.length);
  if (comment.before === "") return 0;
  if (comment.after === "") return text.length;
  return null;
}

/** `text` with the comments put back where their anchors are. */
export function insertComments(text: string, comments: readonly LocalComment[]): string {
  if (comments.length === 0) return text;
  const placed: Array<{ at: number; insert: string; order: number }> = [];
  const lost: string[] = [];
  comments.forEach((comment, order) => {
    let at = locate(text, comment);
    if (at === null) {
      lost.push(comment.cut.trim());
      return;
    }
    let insert = comment.cut;
    if (comment.block && at > 0 && text[at - 1] !== "\n") {
      // A comment of its own lines goes back at the start of a line.
      const end = lineEndOf(text, at);
      at = end;
      insert = insert.startsWith("\n") ? insert : `\n${insert.replace(/\n$/, "")}`;
    }
    placed.push({ at, insert, order });
  });
  placed.sort((a, b) => b.at - a.at || b.order - a.order);
  let out = text;
  for (const { at, insert } of placed) out = out.slice(0, at) + insert + out.slice(at);
  if (lost.length > 0) {
    const separator = out === "" || out.endsWith("\n\n") ? "" : out.endsWith("\n") ? "\n" : "\n\n";
    out += separator + lost.join("\n\n") + "\n";
  }
  return out;
}
