/**
 * The block structure of markdown, as far as the codec needs it: which lines are code, which
 * are headings, table rows or text, and what container markers (quotes, list items, task boxes,
 * indentation) stand before each line's content. It is deliberately small: anything it cannot
 * place is text, and the transforms change text only where they recognise their syntax.
 */

export type LineKind =
  /** Nothing but container markers and white space. */
  | "blank"
  /** A line of a fenced or indented code block. */
  | "code"
  /** A code fence, opening or closing. */
  | "fence"
  /** An ATX heading: its `#`s are in the prefix. */
  | "heading"
  /** A thematic break. */
  | "break"
  /** A setext heading's underline. */
  | "setext"
  /** A row of a table, its delimiter row included. */
  | "table"
  /** One of Neon's `:::` lines. */
  | "extension"
  /** Paragraph text, a list item's or a quote's included. */
  | "text";

export interface Line {
  /** The whole line, without its line ending. */
  text: string;
  /** Quote markers, list markers, a task box, a heading's `#`s and indentation. */
  prefix: string;
  /** What follows the prefix. */
  content: string;
  /** A heading's closing sequence, which is not text. */
  suffix: string;
  /** How many quotes the line is in. */
  quote: number;
  /** Whether the prefix opens a list item. */
  item: boolean;
  kind: LineKind;
}

/** The lines of a text, without their endings; a final line ending gives no extra line. */
export function splitLines(text: string): { lines: string[]; final: boolean } {
  if (text === "") return { lines: [], final: false };
  const final = text.endsWith("\n");
  const body = final ? text.slice(0, -1) : text;
  return { lines: body.split("\n"), final };
}

export function joinLines(lines: readonly string[], final: boolean): string {
  if (lines.length === 0) return "";
  return lines.join("\n") + (final ? "\n" : "");
}

const QUOTE_MARKER = /^ {0,3}>[ \t]?/;
const LIST_MARKER = /^[ \t]*(?:[-*+]|[0-9]{1,9}[.)])(?:[ \t]+|$)/;
const TASK_BOX = /^\[[ xX]\](?:[ \t]+|$)/;
const FENCE = /^(`{3,}|~{3,})(.*)$/;
const HEADING = /^(#{1,6})(?:[ \t]+|$)/;
const CLOSING_SEQUENCE = /[ \t]+#+[ \t]*$|^#+[ \t]*$/;
const THEMATIC_BREAK = /^(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const SETEXT = /^(?:=+|-+)[ \t]*$/;
const DELIMITER_ROW = /^\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;

/** The quote markers at the start of a line, and how many. */
function quotes(text: string): { prefix: string; depth: number } {
  let prefix = "";
  let depth = 0;
  for (;;) {
    const match = QUOTE_MARKER.exec(text.slice(prefix.length));
    if (!match) return { prefix, depth };
    prefix += match[0];
    depth += 1;
  }
}

function indentation(text: string): string {
  return /^[ \t]*/.exec(text)![0];
}

function width(whitespace: string): number {
  let columns = 0;
  for (const c of whitespace) columns += c === "\t" ? 4 - (columns % 4) : 1;
  return columns;
}

/** Splits a line that is not code into its container prefix and content. */
function container(text: string): Omit<Line, "kind" | "suffix"> {
  const quoted = quotes(text);
  let prefix = quoted.prefix;
  let item = false;
  for (;;) {
    const rest = text.slice(prefix.length);
    const marker = LIST_MARKER.exec(rest);
    if (!marker || THEMATIC_BREAK.test(rest.trim())) break;
    prefix += marker[0];
    item = true;
  }
  if (item) {
    const box = TASK_BOX.exec(text.slice(prefix.length));
    if (box) prefix += box[0];
  }
  prefix += indentation(text.slice(prefix.length));
  return { text, prefix, content: text.slice(prefix.length), quote: quoted.depth, item };
}

interface Fence {
  marker: string;
  quote: number;
}

/**
 * The lines of markdown, each placed. With `indentedCode`, a line indented four columns past
 * its container after a blank line is code, as CommonMark reads it; Neon's writer never writes
 * one, so reading its markdown does without.
 */
export function classify(texts: readonly string[], indentedCode = true): Line[] {
  const out: Line[] = [];
  let fence: Fence | null = null;
  let listIndent = -1;
  texts.forEach((text, index) => {
    if (fence) {
      const quoted = quotes(text);
      const rest = text.slice(quoted.prefix.length);
      if (quoted.depth >= fence.quote) {
        const close = new RegExp(
          `^[ \\t]*${fence.marker[0] === "`" ? "`" : "~"}{${fence.marker.length},}[ \\t]*$`,
        );
        const kind: LineKind = close.test(rest) ? "fence" : "code";
        if (kind === "fence") fence = null;
        out.push({
          text,
          prefix: quoted.prefix,
          content: rest,
          suffix: "",
          quote: quoted.depth,
          item: false,
          kind,
        });
        return;
      }
      fence = null;
    }
    const line = container(text);
    const previous = out[index - 1];
    const blankBefore = previous === undefined || previous.kind === "blank";
    const content = line.content;
    let kind: LineKind = "text";
    let prefix = line.prefix;
    let body = content;
    let suffix = "";
    const opening = FENCE.exec(content);
    const indent = width(indentation(text.slice(quotes(text).prefix.length)));
    if (line.item) listIndent = width(line.prefix.slice(quotes(text).prefix.length));
    if (content.trim() === "" && !line.item) {
      kind = "blank";
    } else if (
      indentedCode &&
      !line.item &&
      indent >= Math.max(listIndent, 0) + 4 &&
      (blankBefore || previous?.kind === "code")
    ) {
      kind = "code";
      prefix = quotes(text).prefix;
      body = text.slice(prefix.length);
    } else if (opening && !(opening[1]!.startsWith("`") && opening[2]!.includes("`"))) {
      kind = "fence";
      fence = { marker: opening[1]!, quote: line.quote };
    } else if (HEADING.test(content)) {
      kind = "heading";
      const hashes = HEADING.exec(content)![0];
      prefix += hashes;
      body = content.slice(hashes.length);
      const closing = CLOSING_SEQUENCE.exec(body);
      if (closing) {
        suffix = closing[0];
        body = body.slice(0, closing.index);
      }
    } else if (
      SETEXT.test(content) &&
      !line.item &&
      previous?.kind === "text" &&
      previous.quote === line.quote
    ) {
      kind = "setext";
    } else if (THEMATIC_BREAK.test(content.trim())) {
      kind = "break";
    } else if (content.startsWith(":::")) {
      kind = "extension";
    } else if (
      content.startsWith("|") ||
      (content.includes("|") &&
        DELIMITER_ROW.test(texts[index + 1] ? container(texts[index + 1]!).content : ""))
    ) {
      kind = "table";
    } else if (
      previous?.kind === "table" &&
      content.includes("|") &&
      previous.quote === line.quote
    ) {
      kind = "table";
    }
    // Text at the left edge after a blank line ends the list it followed.
    if (kind !== "blank" && !line.item && indent === 0 && blankBefore) listIndent = -1;
    out.push({ text, prefix, content: body, suffix, quote: line.quote, item: line.item, kind });
  });
  return out;
}

/** The line written back from its parts. */
export function render(line: Line): string {
  return line.prefix + line.content + line.suffix;
}

/**
 * Whether `next` continues the paragraph `line` is text of, so the line ending between them is
 * a soft line break: both are text, `next` opens no list item, and it is in no more quotes. A
 * list item with nothing after its marker holds no paragraph yet: the line after it starts one.
 */
export function continues(line: Line | undefined, next: Line | undefined): boolean {
  if (!line || !next) return false;
  if (line.kind !== "text" || next.kind !== "text") return false;
  if (next.item || line.content.trim() === "") return false;
  return next.quote <= line.quote;
}
