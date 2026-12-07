/**
 * Text as Neon's markdown writer escapes it, so that what the codec sends reads back as the
 * same text and comes back from the server written the same way. The rules follow Neon's
 * writer: `\`, `*`, `` ` ``, `[`, `]`, `<` and `~` always, `_` but inside a word, `&` before
 * what would read as a character reference, `|` in a table cell, and `#` in a heading where it
 * could close it.
 */

/** Where the text stands. */
export interface EscapeContext {
  /** In a table cell, where `|` ends the cell. */
  cell?: boolean;
  /** In a heading, where `#` after a space could close it. */
  heading?: boolean;
}

const ALWAYS = new Set(["\\", "*", "`", "[", "]", "<", "~"]);

function alphanumeric(ch: string | undefined): boolean {
  return ch !== undefined && /^[\p{Alphabetic}\p{N}]$/u.test(ch);
}

function whitespace(ch: string | undefined): boolean {
  return ch === undefined || /^\s$/u.test(ch);
}

/** `text` with every character Neon's markdown would read as syntax escaped. */
export function escapeText(text: string, context: EscapeContext = {}): string {
  const chars = Array.from(text);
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
    if (ch === "#") escape = context.heading === true && whitespace(before);
    out += escape ? `\\${ch}` : ch;
  });
  return out;
}

/** The characters Neon's writer escapes when they start a line of a block. */
export function escapeLineStart(text: string): string {
  const first = text[0];
  if (first === "#" || first === ">" || first === "-" || first === "+" || first === "=") {
    return `\\${text}`;
  }
  if (text.startsWith(":::")) return `\\${text}`;
  const digits = /^[0-9]{1,9}(?=[.)])/.exec(text);
  if (digits) {
    const at = digits[0].length;
    return `${text.slice(0, at)}\\${text.slice(at)}`;
  }
  return text;
}
