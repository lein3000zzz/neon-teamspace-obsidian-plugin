/**
 * The line-level transforms: each line goes through the inline transforms its kind calls for,
 * line endings inside a paragraph follow the note's line-break setting, and display math, whose
 * lines Neon would otherwise join, keeps them. Code, and every line the codec cannot place, is
 * left exactly as it was. Lines are never added or removed, so line `n` of one side is line `n`
 * of the other.
 */

import { hideCommentMarks, showCommentMarks } from "./comments";
import { escapeLineStart, escapeText } from "./escape";
import { pullInline, pullLinks, pushInline, pushLinks, type InlineContext } from "./inline";
import { classify, continues, joinLines, splitLines, type Line } from "./lines";
import { decode, pieces } from "./pieces";
import type { CodecOptions } from "./types";

/** Whether content ends in a hard line break: an odd number of backslashes. */
function hardBreak(content: string): boolean {
  const run = /\\+$/.exec(content);
  return run !== null && run[0].length % 2 === 1;
}

/** Where the line at `index` stands, for the inline transforms. */
function context(placed: readonly Line[], index: number, options: CodecOptions): InlineContext {
  const line = placed[index]!;
  return {
    heading: line.kind === "heading",
    table: line.kind === "table",
    quote: line.quote > 0,
    lineStart: line.kind === "text",
    topLevel: line.prefix === "",
    calloutTitle: calloutTitle(placed, index, options),
  };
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
  // Display math, which a push sent as lines ending in hard breaks: `$$\`, …, `$$`.
  for (let start = 0; start < placed.length; start += 1) {
    const line = placed[start]!;
    if (line.kind !== "text" || !hardBreak(line.content)) continue;
    if (decode(line.content.slice(0, -1)).trim() !== "$$") continue;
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
        let content = pullInline(line.content, context(placed, index, options), options);
        // A push ends a callout's first line in a hard break for dialect 1, whatever the setting.
        const header = options.dialect === 1 && line.quote > 0 && CALLOUT.test(content);
        if (
          line.kind === "text" &&
          (options.lineBreaks === "hard" || header) &&
          continues(line, placed[index + 1]) &&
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

/**
 * The lines of display math in a note: a line whose content is `$$`, or opens with it, to the
 * line ending in `$$`. The opening line may be a list item's; the lines after it are TeX, read
 * past their quote markers and indentation alone.
 */
function mathBlocks(lines: readonly string[], placed: readonly Line[]): Map<number, string> {
  const found = new Map<number, string>();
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
    found.set(start, opener.prefix);
    for (let at = start + 1; at <= end; at += 1) {
      found.set(at, QUOTE_PREFIX.exec(lines[at]!)![0]);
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
  const math = mathBlocks(lines, placed);
  placed.forEach((line, index) => {
    const mathPrefix = math.get(index);
    if (mathPrefix !== undefined) {
      // Math is text to Neon: every character escaped, each line its own, kept by a hard break.
      const content = showCommentMarks(lines[index]!.slice(mathPrefix.length).trimEnd());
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
        const inline = context(placed, index, options);
        let content = pushInline(showCommentMarks(line.content), inline, options);
        const next = placed[index + 1];
        const breaks =
          line.kind === "text" &&
          continues(line, next) &&
          !math.has(index + 1) &&
          (options.dialect === 1
            ? options.lineBreaks === "hard" || calloutHeader(line)
            : options.lineBreaks === "hard" && !inline.calloutTitle);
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
