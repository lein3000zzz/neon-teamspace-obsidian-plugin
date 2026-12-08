/**
 * One line of inline markdown, cut into pieces that keep every byte of it: characters, which
 * may be written as a backslash escape or a character reference, the spans markdown reads as
 * they stand (code, HTML, autolinks), and links. Joining the pieces' `raw` gives the line back.
 *
 * The transforms of the codec match their syntax against the characters the pieces stand for,
 * so `\[\[A\]\]` and `[[A]]` both read as the characters `[[A]]`, and replace the pieces they
 * match while leaving every other piece as it was written.
 */

/** A character of text. */
export interface CharPiece {
  kind: "char";
  /** How it is written: the character itself, `\X`, or `&#…;`. */
  raw: string;
  /** The character it stands for. */
  ch: string;
  /** Written as a backslash escape or a character reference rather than as itself. */
  escaped: boolean;
}

/** A span read as it stands: a code span, inline HTML, an autolink, or an unknown entity. */
export interface OpaquePiece {
  kind: "opaque";
  raw: string;
  /** For an HTML tag, opening or closing: its name, in lower case. */
  tag?: string;
}

/** A link or an image: `[text](destination "title")`, `![…](…)`, or a mention, `@[…](…)`. */
export interface LinkPiece {
  kind: "link";
  raw: string;
  /** Written with `!` before it: an image. */
  image: boolean;
  /** Written with `@` before it: a mention, when its destination says whom or what. */
  mention: boolean;
  /** The text between the brackets, as written. */
  text: string;
  /** Everything up to the destination: the prefix, the text, `](` and any space. */
  head: string;
  /** The destination as written, angle brackets included if any. */
  destination: string;
  /** Everything after the destination: the title, if any, and `)`. */
  tail: string;
  /** The title, as written between its quotes, or null. */
  title: string | null;
}

export type Piece = CharPiece | OpaquePiece | LinkPiece;

/** ASCII punctuation, which a backslash escapes in CommonMark. */
const PUNCTUATION = new Set("!\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~");

export function isPunctuation(ch: string): boolean {
  return PUNCTUATION.has(ch);
}

const ENTITY = /^&(?:#([0-9]{1,7})|#[xX]([0-9a-fA-F]{1,6})|([A-Za-z][A-Za-z0-9]{1,31}));/;

const NAMED: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: "\u00a0",
};

const AUTOLINK = /^<[A-Za-z][A-Za-z0-9+.-]{1,31}:[^<>\s]*>/;
const EMAIL =
  /^<[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*>/;
const ATTRIBUTE = `\\s+[A-Za-z_:][A-Za-z0-9_.:-]*(?:\\s*=\\s*(?:[^\\s"'=<>\`]+|'[^']*'|"[^"]*"))?`;
const OPEN_TAG = new RegExp(`^<[A-Za-z][A-Za-z0-9-]*(?:${ATTRIBUTE})*\\s*/?>`);
const CLOSE_TAG = /^<\/[A-Za-z][A-Za-z0-9-]*\s*>/;
const HTML_COMMENT = /^<!--(?:-?>|[\s\S]*?-->)/;

/** The HTML tag, opening or closing, that `text` starts with, and its name. */
export function htmlTag(text: string): { raw: string; name: string } | null {
  const match = OPEN_TAG.exec(text) ?? CLOSE_TAG.exec(text);
  if (!match) return null;
  return { raw: match[0], name: /^<\/?([A-Za-z][A-Za-z0-9-]*)/.exec(match[0])![1]!.toLowerCase() };
}

/** The character a reference stands for, or null for a name this codec does not know. */
function referenced(match: RegExpExecArray): string | null {
  const [, decimal, hex, name] = match;
  if (decimal !== undefined || hex !== undefined) {
    const code = decimal !== undefined ? Number.parseInt(decimal, 10) : Number.parseInt(hex!, 16);
    const valid = code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff);
    return String.fromCodePoint(valid ? code : 0xfffd);
  }
  return name !== undefined ? (NAMED[name] ?? null) : null;
}

/** The index just past a run of `` ` `` exactly `length` long, starting at or after `from`. */
function closingRun(line: string, from: number, length: number): number {
  let index = from;
  while (index < line.length) {
    if (line[index] !== "`") {
      index += 1;
      continue;
    }
    let end = index;
    while (end < line.length && line[end] === "`") end += 1;
    if (end - index === length) return end;
    index = end;
  }
  return -1;
}

/** Where the link text that opens with the `[` at `open` closes, or -1. */
function closingBracket(line: string, open: number): number {
  let depth = 0;
  let index = open;
  while (index < line.length) {
    const c = line[index];
    if (c === "\\" && index + 1 < line.length && isPunctuation(line[index + 1]!)) {
      index += 2;
      continue;
    }
    if (c === "`") {
      let run = index;
      while (run < line.length && line[run] === "`") run += 1;
      const end = closingRun(line, run, run - index);
      index = end < 0 ? run : end;
      continue;
    }
    if (c === "[") depth += 1;
    if (c === "]") {
      depth -= 1;
      if (depth === 0) return index;
    }
    index += 1;
  }
  return -1;
}

interface Destination {
  /** Where the destination ends. */
  end: number;
  /** Where the link ends, just past its `)`. */
  close: number;
  title: string | null;
}

/** The destination and title of an inline link, starting just past its `(`. */
function destination(line: string, start: number): Destination | null {
  let index = start;
  while (line[index] === " " || line[index] === "\t") index += 1;
  if (line[index] === "<") {
    index += 1;
    while (index < line.length && line[index] !== ">") {
      if (line[index] === "<") return null;
      if (line[index] === "\\" && index + 1 < line.length) index += 1;
      index += 1;
    }
    if (line[index] !== ">") return null;
    index += 1;
  } else {
    let depth = 0;
    while (index < line.length) {
      const c = line[index]!;
      if (c === "\\" && index + 1 < line.length && isPunctuation(line[index + 1]!)) {
        index += 2;
        continue;
      }
      if (c === " " || c === "\t" || c.charCodeAt(0) < 0x20) break;
      if (c === "(") depth += 1;
      if (c === ")") {
        if (depth === 0) break;
        depth -= 1;
      }
      index += 1;
    }
    if (depth !== 0) return null;
  }
  const end = index;
  let after = index;
  while (line[after] === " " || line[after] === "\t") after += 1;
  let title: string | null = null;
  const quote = line[after];
  if (after > end && (quote === '"' || quote === "'" || quote === "(")) {
    const closer = quote === "(" ? ")" : quote;
    let cursor = after + 1;
    while (cursor < line.length && line[cursor] !== closer) {
      if (line[cursor] === "\\" && cursor + 1 < line.length) cursor += 1;
      cursor += 1;
    }
    if (line[cursor] !== closer) return null;
    title = line.slice(after + 1, cursor);
    after = cursor + 1;
    while (line[after] === " " || line[after] === "\t") after += 1;
  }
  if (line[after] !== ")") return null;
  return { end, close: after + 1, title };
}

/** Cuts a line of inline markdown into pieces. */
export function pieces(line: string): Piece[] {
  const out: Piece[] = [];
  let index = 0;
  while (index < line.length) {
    const c = line[index]!;
    if (c === "\\" && index + 1 < line.length && isPunctuation(line[index + 1]!)) {
      out.push({
        kind: "char",
        raw: line.slice(index, index + 2),
        ch: line[index + 1]!,
        escaped: true,
      });
      index += 2;
      continue;
    }
    if (c === "`") {
      let run = index;
      while (run < line.length && line[run] === "`") run += 1;
      const end = closingRun(line, run, run - index);
      if (end >= 0) {
        out.push({ kind: "opaque", raw: line.slice(index, end) });
        index = end;
      } else {
        for (let at = index; at < run; at += 1) {
          out.push({ kind: "char", raw: "`", ch: "`", escaped: false });
        }
        index = run;
      }
      continue;
    }
    if (c === "&") {
      const match = ENTITY.exec(line.slice(index));
      if (match) {
        const ch = referenced(match);
        out.push(
          ch === null
            ? { kind: "opaque", raw: match[0] }
            : { kind: "char", raw: match[0], ch, escaped: true },
        );
        index += match[0].length;
        continue;
      }
    }
    if (c === "<") {
      const rest = line.slice(index);
      const match = AUTOLINK.exec(rest) ?? EMAIL.exec(rest) ?? HTML_COMMENT.exec(rest);
      if (match) {
        out.push({ kind: "opaque", raw: match[0] });
        index += match[0].length;
        continue;
      }
      const tag = htmlTag(rest);
      if (tag) {
        out.push({ kind: "opaque", raw: tag.raw, tag: tag.name });
        index += tag.raw.length;
        continue;
      }
    }
    if (c === "[") {
      const link = linkAt(line, index);
      if (link) {
        const previous = out[out.length - 1];
        const marker =
          previous?.kind === "char" &&
          !previous.escaped &&
          (previous.ch === "!" || previous.ch === "@")
            ? previous.ch
            : null;
        if (marker !== null) out.pop();
        const prefix = marker ?? "";
        out.push({
          kind: "link",
          raw: prefix + line.slice(index, link.close),
          image: marker === "!",
          mention: marker === "@",
          text: line.slice(index + 1, link.textEnd),
          head: prefix + line.slice(index, link.destinationStart),
          destination: line.slice(link.destinationStart, link.destinationEnd),
          tail: line.slice(link.destinationEnd, link.close),
          title: link.title,
        });
        index = link.close;
        continue;
      }
    }
    const code = line.codePointAt(index)!;
    const ch = String.fromCodePoint(code);
    out.push({ kind: "char", raw: ch, ch, escaped: false });
    index += ch.length;
  }
  return out;
}

interface LinkAt {
  textEnd: number;
  destinationStart: number;
  destinationEnd: number;
  close: number;
  title: string | null;
}

/** The inline link whose `[` is at `open`, or null when the bracket opens none. */
function linkAt(line: string, open: number): LinkAt | null {
  const close = closingBracket(line, open);
  if (close < 0 || line[close + 1] !== "(") return null;
  let start = close + 2;
  while (line[start] === " " || line[start] === "\t") start += 1;
  const found = destination(line, start);
  if (!found) return null;
  return {
    textEnd: close,
    destinationStart: start,
    destinationEnd: found.end,
    close: found.close,
    title: found.title,
  };
}

/** The line the pieces were cut from, or that they now make. */
export function join(list: readonly Piece[]): string {
  return list.map((piece) => piece.raw).join("");
}

/** The character a piece stands for, or null for an opaque span or a link. */
export function charOf(piece: Piece | undefined): string | null {
  return piece?.kind === "char" ? piece.ch : null;
}

/** The text a run of markdown stands for: escapes and references resolved, spans as written. */
export function decode(raw: string): string {
  return pieces(raw)
    .map((piece) => (piece.kind === "char" ? piece.ch : piece.raw))
    .join("");
}
