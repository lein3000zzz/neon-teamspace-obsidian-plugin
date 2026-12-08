/**
 * The inline transforms, one line of content at a time, in both directions.
 *
 * Pulling turns Neon's markdown into a note: page mentions become wikilinks, file URLs become
 * paths in the vault, and the Obsidian syntax Neon keeps as plain text (wikilinks to notes it
 * does not know, embeds, math, footnotes, tags, block references) loses the escapes Neon's
 * writer gave it, so Obsidian reads it again. Pushing does the reverse, escaping that syntax
 * exactly as Neon's writer would, so a line that went out and came back is written the same.
 * Everything else is left as it was written.
 */

import { escapeLineStart, escapeText } from "./escape";
import {
  basename,
  decodeLinkPath,
  encodeLinkPath,
  fitsWikilink,
  fitsWikilinkPath,
  formatNeonEmbed,
  formatWikilink,
  isFileUrl,
  isLocalPath,
  mentionTarget,
  parseWikilink,
} from "./links";
import { decode, htmlTag, pieces, type CharPiece, type LinkPiece, type Piece } from "./pieces";
import type { CodecOptions } from "./types";

/** Where a line of content stands. */
export interface InlineContext {
  /** In a heading. */
  heading: boolean;
  /** A table row. */
  table: boolean;
  /** In a quote, where a line may open a callout. */
  quote: boolean;
  /** Neon escapes what would open a block at the start of this content. */
  lineStart: boolean;
  /** In no quote or list item, so a lone image is a block of its own. */
  topLevel: boolean;
  /**
   * A callout's first line, in dialect 2: `[!kind]`, then the title, which Neon keeps as plain
   * text, so its wikilinks, embeds and links stay as they are written.
   */
  calloutTitle: boolean;
  /**
   * A paragraph of its one line, where Neon reads one: at the top level, under a list item
   * or a toggle, or in a callout past its first paragraph. Neon reads an embed alone there,
   * written as Obsidian writes it, as an embed of whichever page has its title.
   */
  paragraph: boolean;
}

type Direction = "pull" | "push";

/** Replacements of runs of pieces, which never overlap. */
class Rewrite {
  private readonly taken: boolean[];
  private readonly edits = new Map<number, { end: number; raw: string }>();

  constructor(readonly list: readonly Piece[]) {
    this.taken = list.map(() => false);
  }

  free(start: number, end: number): boolean {
    if (start < 0 || end > this.list.length) return false;
    for (let index = start; index < end; index += 1) if (this.taken[index]) return false;
    return true;
  }

  replace(start: number, end: number, raw: string): void {
    for (let index = start; index < end; index += 1) this.taken[index] = true;
    this.edits.set(start, { end, raw });
  }

  /** Takes a run so that no later transform touches it, changing nothing. */
  keep(start: number, end: number): void {
    for (let index = start; index < end; index += 1) this.taken[index] = true;
  }

  text(): string {
    let out = "";
    let index = 0;
    while (index < this.list.length) {
      const edit = this.edits.get(index);
      if (edit) {
        out += edit.raw;
        index = edit.end;
      } else {
        out += this.list[index]!.raw;
        index += 1;
      }
    }
    return out;
  }
}

function charAt(list: readonly Piece[], index: number): CharPiece | null {
  const piece = list[index];
  return piece?.kind === "char" ? piece : null;
}

/**
 * Whether the piece at `index` is the character `ch`, as a delimiter of the direction: when
 * pulling, Neon's escaped form counts, since its writer escapes the brackets of the literal
 * text it holds; when pushing, an escape in the note means the character is not syntax.
 */
function is(list: readonly Piece[], index: number, ch: string, direction: Direction): boolean {
  const piece = charAt(list, index);
  return piece !== null && piece.ch === ch && (direction === "pull" || !piece.escaped);
}

/** Whether the piece at `index` ends a table cell: an unescaped `|` in a row. */
function separator(list: readonly Piece[], index: number, table: boolean): boolean {
  return table && is(list, index, "|", "push");
}

function space(piece: CharPiece | null): boolean {
  return piece !== null && /^\s$/u.test(piece.ch);
}

/** The pieces as written. */
function rawOf(list: readonly Piece[], start: number, end: number): string {
  return list
    .slice(start, end)
    .map((piece) => piece.raw)
    .join("");
}

/** The text the pieces stand for. */
function textOf(list: readonly Piece[], start: number, end: number): string {
  return list
    .slice(start, end)
    .map((piece) => (piece.kind === "char" ? piece.ch : piece.raw))
    .join("");
}

/** Whether the pieces in `start..end` hold a `|`, escaped or not. */
function holdsPipe(list: readonly Piece[], start: number, end: number): boolean {
  return list.slice(start, end).some((piece) => piece.kind === "char" && piece.ch === "|");
}

/** Whether every piece but those in `start..end` is white space. */
function alone(list: readonly Piece[], start: number, end: number): boolean {
  return list.every(
    (piece, index) =>
      (index >= start && index < end) || (piece.kind === "char" && /^\s$/u.test(piece.ch)),
  );
}

/** The end of the math that opens at `index`, `$…$` or `$$…$$`, or null. */
function findMath(
  list: readonly Piece[],
  index: number,
  direction: Direction,
  table: boolean,
): number | null {
  if (!is(list, index, "$", direction) || is(list, index - 1, "$", direction)) return null;
  if (is(list, index + 1, "$", direction)) {
    for (let at = index + 2; at + 1 < list.length; at += 1) {
      if (separator(list, at, table)) return null;
      if (is(list, at, "$", direction) && is(list, at + 1, "$", direction)) {
        return at > index + 2 ? at + 2 : null;
      }
    }
    return null;
  }
  const first = charAt(list, index + 1);
  if (first === null || space(first)) return null;
  for (let at = index + 1; at < list.length; at += 1) {
    if (separator(list, at, table)) return null;
    if (!is(list, at, "$", direction)) continue;
    const before = charAt(list, at - 1);
    const after = charAt(list, at + 1);
    if (
      at > index + 1 &&
      before !== null &&
      !space(before) &&
      !(after !== null && /^[0-9]$/.test(after.ch))
    ) {
      return at + 1;
    }
  }
  return null;
}

/**
 * The end of the math that opens at `index` in content that may run over several lines, as
 * Neon's writer finds it there: `$…$` or `$$…$$` up to the next `$`, which closes inline math
 * after something other than white space and display math as `$$`, with the braces between
 * balanced. Display math may hold white space at its edges, line endings included.
 */
function spanningMath(list: readonly Piece[], index: number): number | null {
  if (!is(list, index, "$", "push")) return null;
  const display = is(list, index + 1, "$", "push");
  const open = index + (display ? 2 : 1);
  if (list[open] === undefined || (!display && space(charAt(list, open)))) return null;
  let close = open;
  while (close < list.length && !is(list, close, "$", "push")) close += 1;
  if (close >= list.length || close === open) return null;
  if (display ? !is(list, close + 1, "$", "push") : space(charAt(list, close - 1))) return null;
  let depth = 0;
  for (let at = open; at < close; at += 1) {
    const piece = charAt(list, at);
    if (piece === null || piece.escaped) continue;
    if (piece.ch === "{") depth += 1;
    if (piece.ch === "}" && --depth < 0) return null;
  }
  return depth === 0 ? close + (display ? 2 : 1) : null;
}

/**
 * Where math is in content that may run over several lines, joined by `\n`, as Neon's writer
 * finds it there: each span's start and end, in characters of the content.
 */
export function mathSpans(content: string): Array<[number, number]> {
  const list = pieces(content);
  const offsets: number[] = [];
  let offset = 0;
  for (const piece of list) {
    offsets.push(offset);
    offset += piece.raw.length;
  }
  offsets.push(offset);
  const spans: Array<[number, number]> = [];
  for (let index = 0; index < list.length; index += 1) {
    const end = spanningMath(list, index);
    if (end === null) continue;
    spans.push([offsets[index]!, offsets[end]!]);
    index = end - 1;
  }
  return spans;
}

interface Bracketed {
  end: number;
  innerStart: number;
  innerEnd: number;
}

/** The wikilink that opens at `index`, `[[…]]`, or null. */
function findWikilink(
  list: readonly Piece[],
  index: number,
  direction: Direction,
  table: boolean,
): Bracketed | null {
  if (!is(list, index, "[", direction) || !is(list, index + 1, "[", direction)) return null;
  for (let at = index + 2; at + 1 < list.length; at += 1) {
    if (list[at]!.kind === "link" || separator(list, at, table)) return null;
    if (is(list, at, "]", direction) && is(list, at + 1, "]", direction)) {
      return at > index + 2 ? { end: at + 2, innerStart: index + 2, innerEnd: at } : null;
    }
  }
  return null;
}

/** The footnote reference that opens at `index`, `[^label]`, or null. */
function findFootnote(
  list: readonly Piece[],
  index: number,
  direction: Direction,
  table: boolean,
): Bracketed | null {
  if (!is(list, index, "[", direction) || !is(list, index + 1, "^", direction)) return null;
  for (let at = index + 2; at < list.length; at += 1) {
    const piece = charAt(list, at);
    if (piece === null || space(piece) || separator(list, at, table)) return null;
    if (is(list, at, "]", direction)) {
      return at > index + 2 ? { end: at + 1, innerStart: index + 2, innerEnd: at } : null;
    }
  }
  return null;
}

/** The callout header that opens the content, `[!type]` and its fold sign, or null. */
function findCallout(list: readonly Piece[], direction: Direction): Bracketed | null {
  if (!is(list, 0, "[", direction) || !is(list, 1, "!", "pull")) return null;
  for (let at = 2; at < list.length; at += 1) {
    const piece = charAt(list, at);
    if (piece === null) return null;
    if (is(list, at, "]", direction))
      return at > 2 ? { end: at + 1, innerStart: 2, innerEnd: at } : null;
    if (!/^[\p{L}\p{N}_-]$/u.test(piece.ch)) return null;
  }
  return null;
}

/** An embedded page as dialect 2 writes it, `![[Title]]{page:<id>}`, opening at `index`. */
function findNeonEmbed(
  list: readonly Piece[],
  index: number,
): { end: number; inner: string; id: string } | null {
  if (!is(list, index, "!", "pull")) return null;
  const link = findWikilink(list, index + 1, "pull", false);
  if (!link) return null;
  const rest = textOf(list, link.end, Math.min(list.length, link.end + 80));
  const match = /^\{page:([0-9A-Za-z-]+)\}/.exec(rest);
  if (!match) return null;
  let end = link.end;
  let consumed = 0;
  while (consumed < match[0].length) {
    consumed += (list[end]!.kind === "char" ? (list[end] as CharPiece).ch : list[end]!.raw).length;
    end += 1;
  }
  return { end, inner: textOf(list, link.innerStart, link.innerEnd), id: match[1]! };
}

function hasWordBefore(list: readonly Piece[], index: number): boolean {
  return index === 0 || space(charAt(list, index - 1));
}

/** The HTML tags Neon reads as styles and line breaks; any other stays text in Neon. */
const NEON_TAGS = new Set(["u", "strong", "em", "del", "br"]);
/** Dialect 2 reads these too, as bold, italic, strikethrough and a highlight. */
const NEON_TAGS_2 = new Set([...NEON_TAGS, "b", "i", "s", "mark"]);

function neonTags(options: CodecOptions): ReadonlySet<string> {
  return options.dialect === 1 ? NEON_TAGS : NEON_TAGS_2;
}

/**
 * HTML elements a note may use for what markdown has no syntax for, which Obsidian shows. Neon
 * holds them as text; pulled, they are HTML again. A tag of another name stays text in the note
 * too, so text that only looks like a tag never vanishes into the page's HTML.
 */
const NOTE_TAGS = new Set(
  (
    "a abbr b bdi bdo big blockquote center cite code dd details div dl dt figcaption figure font " +
    "h1 h2 h3 h4 h5 h6 hr i img ins kbd li mark ol p pre q s samp small span strike sub summary " +
    "sup table tbody td th thead time tr tt ul var wbr"
  ).split(" "),
);

/** A tag without attributes: opening, closing or self-closing. */
const BARE_TAG = /^<\/?[A-Za-z][A-Za-z0-9-]*\s*\/?>$/;

/**
 * The end of an escaped HTML tag that opens at `index`, `\<kbd>`, and the tag as text: one
 * Obsidian shows and Neon does not read, which a pull makes HTML again. A tag with attributes,
 * which could restyle or cover the note, only where the note held it as HTML before: Neon's
 * text from anyone else stays text.
 */
function findEscapedTag(
  list: readonly Piece[],
  index: number,
  options: CodecOptions,
): { end: number; text: string } | null {
  const first = charAt(list, index);
  if (first === null || first.ch !== "<" || !first.escaped) return null;
  let text = "";
  for (let at = index; at < list.length && at < index + 400; at += 1) {
    const piece = list[at]!;
    if (piece.kind !== "char") return null;
    text += piece.ch;
    if (piece.ch === ">" && !piece.escaped) {
      const tag = htmlTag(text);
      const shown = tag !== null && NOTE_TAGS.has(tag.name) && !neonTags(options).has(tag.name);
      if (!shown || tag.raw !== text) return null;
      return BARE_TAG.test(text) || options.noteTags?.has(text) === true
        ? { end: at + 1, text }
        : null;
    }
  }
  return null;
}

/** Text for a note's table cell, where a `|` that is not a separator is escaped. */
function cellText(text: string, context: InlineContext): string {
  return context.table ? text.replace(/\|/g, "\\|") : text;
}

// Pulling: Neon's markdown to a note.

function pullLink(
  link: LinkPiece,
  context: InlineContext,
  options: CodecOptions,
  lone: boolean,
  wikilinks = true,
): string {
  if (link.mention) {
    if (!wikilinks) return link.raw;
    const target = mentionTarget(link.destination);
    if (target?.kind !== "page") return link.raw;
    const path = options.index.pageLink(target.id, options.path);
    const label = decode(link.text);
    if (path === null || !fitsWikilinkPath(path) || !fitsWikilink(label)) return link.raw;
    return formatWikilink(path, label, { table: context.table });
  }
  if (!isFileUrl(link.destination)) return link.raw;
  const path = options.index.fileLink(link.destination, options.path);
  if (path === null) return link.raw;
  const text = decode(link.text);
  const plain =
    wikilinks && link.title === null && text === basename(path) && fitsWikilinkPath(path);
  if (plain && (!link.image || (lone && context.topLevel))) {
    return formatWikilink(path, null, { embed: link.image, table: context.table });
  }
  return link.head + encodeLinkPath(path) + link.tail;
}

/** A line of content from Neon's markdown, as a note holds it. */
export function pullInline(content: string, context: InlineContext, options: CodecOptions): string {
  const list = pieces(content);
  const rewrite = new Rewrite(list);
  list.forEach((piece, index) => {
    if (piece.kind === "link" && !context.calloutTitle) {
      rewrite.replace(
        index,
        index + 1,
        pullLink(piece, context, options, alone(list, index, index + 1)),
      );
    }
  });
  // A callout's title is plain text in Neon: what looks like an embed there is its text.
  if (options.dialect >= 2 && !context.calloutTitle) {
    for (let index = 0; index < list.length; index += 1) {
      const embed = findNeonEmbed(list, index);
      if (!embed || !rewrite.free(index, embed.end)) continue;
      const path = options.index.pageLink(embed.id, options.path);
      if (path === null || !fitsWikilinkPath(path)) {
        rewrite.keep(index, embed.end);
      } else {
        rewrite.replace(
          index,
          embed.end,
          formatWikilink(path, null, { embed: true, table: context.table }),
        );
      }
      index = embed.end - 1;
    }
  }
  // Dialect 1 holds Obsidian's syntax as text, escaped; dialect 2 writes it as Obsidian does,
  // but for math and wikilinks holding a `|` in a table cell, which it escapes as text.
  const legacy = options.dialect === 1;
  for (let index = 0; (legacy || context.table) && index < list.length; index += 1) {
    const end = findMath(list, index, "pull", context.table);
    if (end === null || !rewrite.free(index, end)) continue;
    if (legacy || (charAt(list, index)!.escaped && holdsPipe(list, index, end))) {
      rewrite.replace(index, end, cellText(textOf(list, index, end), context));
    }
    index = end - 1;
  }
  for (let index = 0; (legacy || context.table) && index < list.length; index += 1) {
    const link = findWikilink(list, index, "pull", context.table);
    if (!link) continue;
    const embed = is(list, index - 1, "!", "pull") && rewrite.free(index - 1, index);
    const start = embed ? index - 1 : index;
    if (!rewrite.free(start, link.end)) continue;
    const inner = cellText(textOf(list, link.innerStart, link.innerEnd), context);
    rewrite.replace(start, link.end, `${embed ? "!" : ""}[[${inner}]]`);
    index = link.end - 1;
  }
  for (let index = 0; legacy && index < list.length; index += 1) {
    const note = findFootnote(list, index, "pull", context.table);
    if (!note || !rewrite.free(index, note.end)) continue;
    rewrite.replace(
      index,
      note.end,
      cellText(`[^${textOf(list, note.innerStart, note.innerEnd)}]`, context),
    );
    index = note.end - 1;
  }
  for (let index = 0; index < list.length; index += 1) {
    // HTML Obsidian shows and Neon keeps as text, such as `<kbd>`.
    const tag = findEscapedTag(list, index, options);
    if (!tag || !rewrite.free(index, tag.end)) continue;
    rewrite.replace(index, tag.end, tag.text);
    index = tag.end - 1;
  }
  if (options.dialect === 1 && context.quote && context.lineStart) {
    const callout = findCallout(list, "pull");
    if (callout && rewrite.free(0, callout.end)) {
      rewrite.replace(0, callout.end, `[!${textOf(list, callout.innerStart, callout.innerEnd)}]`);
    }
  }
  list.forEach((piece, index) => {
    if (!legacy || piece.kind !== "char" || !piece.escaped || !rewrite.free(index, index + 1)) {
      return;
    }
    const next = charAt(list, index + 1);
    if (
      piece.ch === "#" &&
      hasWordBefore(list, index) &&
      next !== null &&
      !space(next) &&
      next.ch !== "#"
    ) {
      // A tag, which Neon escapes where a `#` could open or close a heading.
      rewrite.replace(index, index + 1, "#");
    } else if (piece.ch === "^" && hasWordBefore(list, index)) {
      // A block reference at the end of a line.
      const rest = textOf(list, index + 1, list.length);
      if (/^[A-Za-z0-9-]+\s*$/.test(rest)) rewrite.replace(index, index + 1, "^");
    }
  });
  if (context.lineStart && !context.table && !context.heading)
    pullLineStart(list, rewrite, options);
  return rewrite.text();
}

/**
 * Neon escapes `-`, `+`, `=` and `1.` at the start of every line of a block, whether or not
 * they would open one. The escape goes where nothing would: `-x`, `+1`, `=5`, `1.5`.
 */
function pullLineStart(list: readonly Piece[], rewrite: Rewrite, options: CodecOptions): void {
  const text = textOf(list, 0, list.length);
  const first = charAt(list, 0);
  if (first?.escaped && rewrite.free(0, 1)) {
    const next = charAt(list, 1);
    const opens = next === null || space(next);
    if ((first.ch === "-" && !opens && !/^-+\s*$/.test(text)) || (first.ch === "+" && !opens)) {
      rewrite.replace(0, 1, first.ch);
    }
    if (
      first.ch === "=" &&
      !opens &&
      !/^=+\s*$/.test(text) &&
      (options.dialect === 1 || next.ch !== "=")
    ) {
      rewrite.replace(0, 1, "=");
    }
    return;
  }
  let digits = 0;
  while (
    charAt(list, digits) !== null &&
    !charAt(list, digits)!.escaped &&
    /^[0-9]$/.test(charAt(list, digits)!.ch)
  ) {
    digits += 1;
  }
  const mark = charAt(list, digits);
  const after = charAt(list, digits + 1);
  if (
    digits >= 1 &&
    digits <= 9 &&
    mark?.escaped &&
    (mark.ch === "." || mark.ch === ")") &&
    after !== null &&
    !space(after) &&
    rewrite.free(digits, digits + 1)
  ) {
    rewrite.replace(digits, digits + 1, mark.ch);
  }
}

/**
 * A line of one of Neon's `:::` blocks other than a toggle: a file's link keeps the form the
 * block needs, and points at the file in the vault.
 */
export function pullLinks(content: string, options: CodecOptions): string {
  const context: InlineContext = {
    heading: false,
    table: false,
    quote: false,
    lineStart: false,
    topLevel: false,
    calloutTitle: false,
    paragraph: false,
  };
  return pieces(content)
    .map((piece) =>
      piece.kind === "link" ? pullLink(piece, context, options, false, false) : piece.raw,
    )
    .join("");
}

// Pushing: a note to Neon's markdown.

function pushLink(link: LinkPiece, options: CodecOptions): string {
  if (link.mention || !isLocalPath(link.destination)) return link.raw;
  const file = options.index.resolveFile(decodeLinkPath(link.destination), options.path);
  return file === null ? link.raw : link.head + file.url + link.tail;
}

/**
 * Neon's markdown for a wikilink or an embed, given its text between the brackets. `alone`
 * says it is all its line holds, and `lone`, that the line is in no quote or list item too.
 */
function pushWikilink(
  inner: string,
  embed: boolean,
  alone: boolean,
  lone: boolean,
  context: InlineContext,
  options: CodecOptions,
): string | null {
  const parts = parseWikilink(inner);
  const dialect = options.dialect;
  if (parts.subpath === "" && parts.target !== "") {
    if (embed && parts.alias === null) {
      const page = dialect >= 2 ? options.index.resolvePage(parts.target, options.path) : null;
      // Neon reads an embed of a page only alone on a line of text: among other text, it
      // would keep the page's id as text, so there the embed goes as it is written.
      const block = alone && !context.heading && !context.table;
      const written = page === null ? undefined : options.embedTitles?.get(page.id);
      if (page && block && written !== undefined) return `![[${written}]]{page:${page.id}}`;
      if (page && block) return formatNeonEmbed(page.title, page.id);
      const file = lone ? options.index.resolveFile(parts.target, options.path) : null;
      if (file) return `![${escapeText(basename(parts.target), { dialect })}](${file.url})`;
    } else if (!embed) {
      const label = parts.alias ?? basename(parts.target);
      const page = options.index.resolvePage(parts.target, options.path);
      if (page) return `@[${escapeText(label, { dialect })}](page:${page.id})`;
      const file = options.index.resolveFile(parts.target, options.path);
      if (file) return `[${escapeText(label, { cell: context.table, dialect })}](${file.url})`;
    }
  }
  // Dialect 2 writes a wikilink as it stands, but in a table cell where it holds a `|`, which
  // would end the cell: there it is text, its outer brackets escaped and the pair inside them
  // kept. Dialect 1 holds every wikilink as text.
  const bang = embed ? "!" : "";
  if (dialect >= 2) {
    // Alone in a paragraph, an embed of no synced page would embed whichever page of its
    // title Neon holds, its alias lost: it goes as text, escaped, as Neon reads such text.
    if (embed && alone && context.paragraph) return escapeText(`![[${inner}]]`, { dialect });
    if (!context.table || !inner.includes("|")) return null;
    if (!/[[\]]/.test(inner)) return `${bang}\\[[${escapeText(inner, { cell: true, dialect })}]\\]`;
  }
  return escapeText(`${bang}[[${inner}]]`, {
    cell: context.table,
    heading: context.heading,
    dialect,
  });
}

/** A line of content from a note, as Neon's markdown. */
export function pushInline(content: string, context: InlineContext, options: CodecOptions): string {
  const list = pieces(content);
  const rewrite = new Rewrite(list);
  const legacy = options.dialect === 1;
  const escape = (text: string): string =>
    escapeText(text, { cell: context.table, heading: context.heading, dialect: options.dialect });
  const cell = (raw: string): string => (context.table ? raw.replace(/\\\|/g, "|") : raw);
  // A callout's title is plain text in Neon, which reads a mention or a link there as its
  // label alone: its links, wikilinks and embeds go as they are written, and come back so.
  const title = context.calloutTitle;
  list.forEach((piece, index) => {
    if (piece.kind === "link") {
      if (title) rewrite.keep(index, index + 1);
      else rewrite.replace(index, index + 1, pushLink(piece, options));
    }
    if (piece.kind === "opaque" && piece.tag !== undefined && !neonTags(options).has(piece.tag)) {
      rewrite.replace(index, index + 1, escape(piece.raw));
    }
  });
  // Dialect 1 holds math and footnotes as text, escaped; dialect 2 reads them as they stand,
  // so they are only kept from the other transforms, but for math holding a `|` in a table
  // cell, which it holds as text.
  for (let index = 0; index < list.length; index += 1) {
    const end = findMath(list, index, "push", context.table);
    if (end === null || !rewrite.free(index, end)) continue;
    if (legacy || (context.table && holdsPipe(list, index, end))) {
      rewrite.replace(index, end, escape(cell(rawOf(list, index, end))));
    } else {
      rewrite.keep(index, end);
    }
    index = end - 1;
  }
  for (let index = 0; index < list.length; index += 1) {
    const link = findWikilink(list, index, "push", context.table);
    if (!link) continue;
    const embed = is(list, index - 1, "!", "push") && rewrite.free(index - 1, index);
    const start = embed ? index - 1 : index;
    if (!rewrite.free(start, link.end)) continue;
    const inner = cell(rawOf(list, link.innerStart, link.innerEnd));
    const single = alone(list, start, link.end);
    const lone = context.topLevel && single;
    const pushed = title ? null : pushWikilink(inner, embed, single, lone, context, options);
    if (pushed === null) rewrite.keep(start, link.end);
    else rewrite.replace(start, link.end, pushed);
    index = link.end - 1;
  }
  for (let index = 0; index < list.length; index += 1) {
    const note = findFootnote(list, index, "push", context.table);
    if (!note || !rewrite.free(index, note.end)) continue;
    if (legacy) rewrite.replace(index, note.end, escape(cell(rawOf(list, index, note.end))));
    else rewrite.keep(index, note.end);
    index = note.end - 1;
  }
  if (options.dialect === 1 && context.quote && context.lineStart) {
    const callout = findCallout(list, "push");
    if (callout && rewrite.free(0, callout.end)) {
      rewrite.replace(0, callout.end, escape(rawOf(list, 0, callout.end)));
    }
  }
  if (context.heading) {
    // A `#` after a space could close the heading: dialect 1 escapes every one, dialect 2 those
    // with nothing but `#` and white space after them.
    list.forEach((piece, index) => {
      const closes = legacy || /^#+\s*$/.test(textOf(list, index, list.length));
      if (
        piece.kind === "char" &&
        !piece.escaped &&
        piece.ch === "#" &&
        hasWordBefore(list, index) &&
        closes &&
        rewrite.free(index, index + 1)
      ) {
        rewrite.replace(index, index + 1, "\\#");
      }
    });
  }
  if (context.lineStart && !context.table && !context.heading)
    pushLineStart(list, rewrite, options);
  list.forEach((piece, index) => {
    if (piece.kind === "char" && piece.raw === "&#37;" && rewrite.free(index, index + 1)) {
      rewrite.replace(index, index + 1, "%");
    }
  });
  return rewrite.text();
}

/** Escapes what Neon's writer escapes at the start of a line of a block. */
function pushLineStart(list: readonly Piece[], rewrite: Rewrite, options: CodecOptions): void {
  const first = charAt(list, 0);
  if (first === null || first.escaped || !rewrite.free(0, 1)) return;
  let digits = 0;
  while (
    charAt(list, digits) !== null &&
    !charAt(list, digits)!.escaped &&
    /^[0-9]$/.test(charAt(list, digits)!.ch)
  ) {
    digits += 1;
  }
  const text = textOf(list, 0, list.length);
  if (escapeLineStart(text, options.dialect) === text) return;
  if (digits > 0) {
    if (rewrite.free(digits, digits + 1))
      rewrite.replace(digits, digits + 1, `\\${charAt(list, digits)!.ch}`);
  } else {
    rewrite.replace(0, 1, `\\${first.ch}`);
  }
}

/** A line of one of Neon's `:::` blocks: only its links change. */
export function pushLinks(content: string, options: CodecOptions): string {
  return pieces(content)
    .map((piece) => (piece.kind === "link" ? pushLink(piece, options) : piece.raw))
    .join("");
}
