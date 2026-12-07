/**
 * Text as Neon's markdown writer escapes it, so that what the codec sends reads back as the
 * same text and comes back from the server written the same way. The rules follow Neon's
 * writer: `\`, `*`, `` ` ``, `[`, `]`, `<` and `~` always, `_` but inside a word, `&` before
 * what would read as a character reference, `|` in a table cell, and `#` in a heading where it
 * could close it. Dialect 2 escapes `$`, where math could start, and the `==` that would
 * delimit a highlight, and a heading's `#` only where it would close the heading.
 */

import type { Dialect } from "./types";

/** Where the text stands. */
export interface EscapeContext {
  /** In a table cell, where `|` ends the cell. */
  cell?: boolean;
  /** In a heading, where `#` after a space could close it. */
  heading?: boolean;
  dialect?: Dialect;
}

const ALWAYS = new Set(["\\", "*", "`", "[", "]", "<", "~"]);

function alphanumeric(ch: string | undefined): boolean {
  return ch !== undefined && /^[\p{Alphabetic}\p{N}]$/u.test(ch);
}

function whitespace(ch: string | undefined): boolean {
  return ch === undefined || /^\s$/u.test(ch);
}

/**
 * Whether the `=` at `index` would delimit a highlight: the first of a run of exactly two,
 * not between white space.
 */
function delimitsHighlight(chars: readonly string[], index: number): boolean {
  let start = index;
  while (start > 0 && chars[start - 1] === "=") start -= 1;
  let end = index + 1;
  while (end < chars.length && chars[end] === "=") end += 1;
  const betweenWhitespace =
    start > 0 && /^\s$/u.test(chars[start - 1]!) && /^\s$/u.test(chars[end] ?? "");
  return end - start === 2 && start === index && !betweenWhitespace;
}

/** `text` with every character Neon's markdown would read as syntax escaped. */
export function escapeText(text: string, context: EscapeContext = {}): string {
  const chars = Array.from(text);
  const legacy = (context.dialect ?? 1) === 1;
  let out = "";
  chars.forEach((ch, index) => {
    const before = chars[index - 1];
    const after = chars[index + 1];
    if (ch === "\r") {
      out += "&#13;";
      return;
    }
    let escape = ALWAYS.has(ch);
    if (ch === "_") escape = !(alphanumeric(before) && alphanumeric(after));
    if (ch === "&") escape = after !== undefined && (alphanumeric(after) || after === "#");
    if (ch === "|") escape = context.cell === true;
    if (ch === "#") {
      const closes = legacy || chars.slice(index).every((c) => c === "#" || /^\s$/u.test(c));
      escape = context.heading === true && whitespace(before) && closes;
    }
    if (ch === "$") escape = !legacy;
    if (ch === "=") escape = !legacy && delimitsHighlight(chars, index);
    out += escape ? `\\${ch}` : ch;
  });
  return out;
}

/** The characters Neon's writer escapes when they start a line of a block. */
export function escapeLineStart(text: string, dialect: Dialect = 1): string {
  const first = text[0];
  if (first === ">" || first === "-" || first === "+") return `\\${text}`;
  if (dialect === 1 && (first === "#" || first === "=")) return `\\${text}`;
  // Dialect 2: `#` where it would open a heading, and a line of `=` alone, a setext underline.
  if (first === "#" && /^#+(?:[ \t]|$)/.test(text)) return `\\${text}`;
  if (first === "=" && /^=+$/.test(text)) return `\\${text}`;
  if (text.startsWith(":::")) return `\\${text}`;
  const digits = /^[0-9]{1,9}(?=[.)])/.exec(text);
  if (digits) {
    const at = digits[0].length;
    return `${text.slice(0, at)}\\${text.slice(at)}`;
  }
  return text;
}
