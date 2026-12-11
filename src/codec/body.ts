/**
 * The line-level transforms: each line goes through the inline transforms its kind calls for,
 * line endings inside a paragraph follow the note's line-break setting, and display math, whose
 * lines Neon would otherwise join, keeps them. Code, and every line the codec cannot place, is
 * left exactly as it was. Lines are never added or removed, so line `n` of one side is line `n`
 * of the other.
 */

import { hideCommentMarks, showCommentMarks } from "./comments";
import { escapeLineStart, escapeText } from "./escape";
import {
  mathSpans,
  pullInline,
  pullLinks,
  pushInline,
  pushLinks,
  type InlineContext,
} from "./inline";
import { classify, continues, joinLines, splitLines, type Line } from "./lines";
import { decode, pieces } from "./pieces";
import type { CodecOptions } from "./types";

/** Whether content ends in a hard line break: an odd number of backslashes. */
function hardBreak(content: string): boolean {
  const run = /\\+$/.exec(content);
  return run !== null && run[0].length % 2 === 1;
}

/**
 * Where the line at `index` stands, for the inline transforms; `inMath` holds the lines whose
 * line ending falls inside math, after which a line starts inside it, where nothing escapes.
 */
function context(
  placed: readonly Line[],
  index: number,
  options: CodecOptions,
  inMath: ReadonlySet<number>,
): InlineContext {
  const line = placed[index]!;
  return {
    heading: line.kind === "heading",
    table: line.kind === "table",
    quote: line.quote > 0,
    lineStart: line.kind === "text" && !inMath.has(index - 1),
    topLevel: line.prefix === "",
    calloutTitle: calloutTitle(placed, index, options),
    paragraph: paragraph(placed, index),
  };
}

/**
 * Whether the line at `index` is a paragraph of its own where Neon reads one: text in no list
 * item's first line, neither going on from the line before nor into the next, at the top
 * level, under a list item or a toggle, or in a callout past its first paragraph. A plain
 * quote's text is no paragraph to Neon.
 */
function paragraph(placed: readonly Line[], index: number): boolean {
  const line = placed[index]!;
  if (line.kind !== "text" || line.item) return false;
  if (continues(placed[index - 1], line) || continues(line, placed[index + 1])) return false;
  if (line.quote === 0) return true;
  let first = index;
  while (first > 0 && placed[first - 1]!.quote >= line.quote) first -= 1;
  return first < index && placed[first]!.quote === line.quote && calloutHeader(placed[first]);
}

const QUOTE_PREFIX = /^(?:[ \t]{0,3}>[ \t]?)*[ \t]*/;
const CALLOUT = /^\[![\p{L}\p{N}_-]+\][+-]?(?:[ \t]|$)/u;

function calloutHeader(line: Line | undefined): boolean {
  return line !== undefined && line.kind === "text" && line.quote > 0 && CALLOUT.test(line.content);
}

/**
 * Whether the line at `index` opens a callout, in dialect 2: `[!kind]` on the first line of
 * its quote. Further down a quote, after a line of the quote, it is text.
 */
function calloutTitle(placed: readonly Line[], index: number, options: CodecOptions): boolean {
  const line = placed[index];
  const before = placed[index - 1];
  return (
    options.dialect >= 2 &&
    calloutHeader(line) &&
    (before === undefined || before.quote < line!.quote)
  );
}

const TOGGLE = /^:::toggle /;
const TOGGLE_HEADING = /^#{1,6}(?: |$)/;

/**
 * One of Neon's `:::` lines. A toggle's title is inline text like a paragraph's, or a heading's
 * for a toggleable heading; the other blocks take one link, whose form they need.
 */
function extension(
  content: string,
  options: CodecOptions,
  inline: (content: string, context: InlineContext, options: CodecOptions) => string,
  links: (content: string, options: CodecOptions) => string,
): string {
  if (!TOGGLE.test(content)) return links(content, options);
  const title = content.slice(":::toggle ".length);
  const hashes = TOGGLE_HEADING.exec(title)?.[0] ?? "";
  const context: InlineContext = {
    heading: hashes !== "",
    table: false,
    quote: false,
    lineStart: hashes === "",
    topLevel: false,
    calloutTitle: false,
    paragraph: false,
  };
  return `:::toggle ${hashes}${inline(title.slice(hashes.length), context, options)}`;
}

/** The HTML tags a note's body holds outside code, as written. */
export function htmlTags(body: string): Set<string> {
  const tags = new Set<string>();
  const { lines } = splitLines(body);
  for (const line of classify(lines, true)) {
    if (line.kind === "code" || line.kind === "fence") continue;
    for (const piece of pieces(line.content)) {
      if (piece.kind === "opaque" && piece.tag !== undefined) tags.add(piece.raw);
    }
  }
  return tags;
}

/** Neon's markdown, without block-id lines, as a note's body. */
export function pullBody(body: string, options: CodecOptions): string {
  const { lines, final } = splitLines(body);
  const placed = classify(lines, false);
  const out = [...lines];
  const done = new Set<number>();
  const inMath = breaksInMath(placed, options);
  // Display math, which a push sent as lines ending in hard breaks: `$$\`, …, `$$`. Dialect 2
  // writes it so only as text, its `$` escaped: `$$\` as it stands is math, whose backslashes
  // are TeX.
  for (let start = 0; start < placed.length; start += 1) {
    const line = placed[start]!;
    if (line.kind !== "text" || !hardBreak(line.content)) continue;
    const opening = line.content.slice(0, -1).trim();
    if (decode(opening) !== "$$" || (options.dialect >= 2 && opening === "$$")) continue;
    let end = -1;
    for (let at = start + 1; at < placed.length && continues(placed[at - 1], placed[at]); at += 1) {
      const content = placed[at]!.content;
      if (hardBreak(content)) continue;
      if (decode(content).trimEnd().endsWith("$$")) end = at;
      break;
    }
    if (end < 0) continue;
    for (let at = start; at <= end; at += 1) {
      const content = placed[at]!.content;
      out[at] =
        placed[at]!.prefix + hideCommentMarks(decode(at < end ? content.slice(0, -1) : content));
      done.add(at);
    }
    start = end;
  }
  placed.forEach((line, index) => {
    if (done.has(index)) return;
    switch (line.kind) {
      case "text":
      case "heading":
      case "table": {
        let content = pullInline(line.content, context(placed, index, options, inMath), options);
        // A push ends a callout's first line in a hard break for dialect 1, whatever the setting.
        const header = options.dialect === 1 && line.quote > 0 && CALLOUT.test(content);
        if (
          line.kind === "text" &&
          (options.lineBreaks === "hard" || header) &&
          continues(line, placed[index + 1]) &&
          !inMath.has(index) &&
          hardBreak(content)
        ) {
          content = content.slice(0, -1);
        }
        out[index] = line.prefix + hideCommentMarks(content) + line.suffix;
        break;
      }
      case "extension":
        out[index] =
          line.prefix + hideCommentMarks(extension(line.content, options, pullInline, pullLinks));
        break;
      default:
        break;
    }
  });
  return joinLines(out, final);
}

/** Display math on lines of its own: its first and last line, and each line's prefix. */
interface MathBlock {
  start: number;
  end: number;
  /** The prefix of each line, by its index in the note. */
  prefixes: Map<number, string>;
}

/**
 * The lines of display math in a note: a line whose content is `$$`, or opens with it, to the
 * line ending in `$$`. The opening line may be a list item's; the lines after it are TeX, read
 * past their quote markers and indentation alone.
 */
function mathBlocks(lines: readonly string[], placed: readonly Line[]): MathBlock[] {
  const found: MathBlock[] = [];
  for (let start = 0; start < lines.length; start += 1) {
    const opener = placed[start]!;
    if (opener.kind !== "text") continue;
    const opening = opener.content.trim();
    if (!opening.startsWith("$$") || opening.slice(2).includes("$$")) continue;
    let end = -1;
    for (let at = start + 1; at < lines.length; at += 1) {
      const rest = lines[at]!.replace(QUOTE_PREFIX, "");
      if (rest.trim() === "" || placed[at]!.quote !== opener.quote) break;
      if (rest.trimEnd().endsWith("$$")) {
        end = at;
        break;
      }
    }
    if (end < 0) continue;
    const prefixes = new Map([[start, opener.prefix]]);
    for (let at = start + 1; at <= end; at += 1) {
      prefixes.set(at, QUOTE_PREFIX.exec(lines[at]!)![0]);
    }
    found.push({ start, end, prefixes });
    start = end;
  }
  return found;
}

/** HTML that starts a block even where a paragraph goes on, as CommonMark reads it. */
const HTML_BLOCK = new RegExp(
  "^<(?:!--|\\?|![A-Za-z]|!\\[CDATA\\[|/?(?:" +
    "address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|" +
    "details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|" +
    "h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|" +
    "optgroup|option|p|param|pre|script|search|section|style|summary|table|tbody|td|" +
    "textarea|tfoot|th|thead|title|tr|track|ul)(?:[ \\t/>]|$))",
  "i",
);

/**
 * Whether a line of display math would read as something other than more of its paragraph,
 * so Neon cannot hold it as written: a heading, a quote, a list item, a fence, a break or a
 * setext underline, HTML that opens a block, or one of Neon's `:::` lines.
 */
function startsBlock(content: string): boolean {
  return (
    /^(?:#{1,6}(?:[ \t]|$)|>|[-*+][ \t]+\S|1[.)][ \t]+\S|`{3,}|~{3,}|:::)/.test(content) ||
    /^(?:(?:\*[ \t]*){3,}|(?:_[ \t]*){3,}|=+[ \t]*|-+[ \t]*|(?:-[ \t]*){3,})$/.test(content) ||
    HTML_BLOCK.test(content)
  );
}

/**
 * The lines whose line ending falls inside math that goes on to the next line, `$…$` or
 * `$$…$$`, in the paragraphs of a note. Neon keeps such a line ending in the math, as it is:
 * a hard break there would put a backslash into the math.
 */
function breaksInMath(placed: readonly Line[], options: CodecOptions): Set<number> {
  const found = new Set<number>();
  for (let start = 0; options.dialect >= 2 && start < placed.length; start += 1) {
    let end = start;
    while (continues(placed[end], placed[end + 1])) end += 1;
    if (end === start) continue;
    const contents = placed.slice(start, end + 1).map((line) => line.content);
    const endings: number[] = [];
    let offset = 0;
    for (const content of contents.slice(0, -1)) {
      offset += content.length;
      endings.push(offset);
      offset += 1;
    }
    for (const [from, to] of mathSpans(contents.join("\n"))) {
      endings.forEach((ending, index) => {
        if (from <= ending && ending < to) found.add(start + index);
      });
    }
    start = end;
  }
  return found;
}

/** A note's body, without its comments and front matter, as Neon's markdown. */
export function pushBody(body: string, options: CodecOptions): string {
  const { lines, final } = splitLines(body);
  const placed = classify(lines, true);
  const out = [...lines];
  const legacy = options.dialect === 1;
  const blocks = mathBlocks(lines, placed);
  const math = new Map(blocks.flatMap((block) => [...block.prefixes]));
  const ends = new Set(blocks.map((block) => block.end));
  // Dialect 2 holds display math as it is written, but where a line of it would read as
  // another block: then, as in dialect 1, the whole is text, escaped.
  const asWritten = new Set(
    legacy
      ? []
      : blocks
          .filter((block) =>
            [...block.prefixes].every(
              ([at, prefix]) => !startsBlock(lines[at]!.slice(prefix.length)),
            ),
          )
          .flatMap((block) => [...block.prefixes.keys()]),
  );
  const inMath = breaksInMath(placed, options);
  const hard = (index: number): boolean =>
    options.lineBreaks === "hard" &&
    continues(placed[index], placed[index + 1]) &&
    !inMath.has(index);
  placed.forEach((line, index) => {
    const mathPrefix = math.get(index);
    if (mathPrefix !== undefined) {
      const content = showCommentMarks(lines[index]!.slice(mathPrefix.length).trimEnd());
      if (asWritten.has(index)) {
        // Its line endings are the math's own; after its last line, a line break as any.
        const breaks = ends.has(index) && hard(index) && !hardBreak(content);
        out[index] = mathPrefix + content + (breaks ? "\\" : "");
        return;
      }
      // Math is text to Neon: every character escaped, each line its own, kept by a hard break.
      const escaped = escapeLineStart(
        escapeText(content, { dialect: options.dialect }),
        options.dialect,
      );
      out[index] = mathPrefix + escaped + (math.has(index + 1) ? "\\" : "");
      return;
    }
    switch (line.kind) {
      case "text":
      case "heading":
      case "table": {
        const inline = context(placed, index, options, inMath);
        let content = pushInline(showCommentMarks(line.content), inline, options);
        const breaks =
          line.kind === "text" &&
          (legacy
            ? continues(line, placed[index + 1]) &&
              !math.has(index + 1) &&
              (options.lineBreaks === "hard" || calloutHeader(line))
            : hard(index) &&
              !inline.calloutTitle &&
              !(math.has(index + 1) && !asWritten.has(index + 1)));
        if (breaks && !hardBreak(content)) content = `${content.replace(/[ \t]+$/, "")}\\`;
        out[index] = line.prefix + content + line.suffix;
        break;
      }
      case "extension":
        out[index] =
          line.prefix + extension(showCommentMarks(line.content), options, pushInline, pushLinks);
        break;
      default:
        break;
    }
  });
  return joinLines(out, final);
}
