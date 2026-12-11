/**
 * The codec as the sync uses it: a page's markdown as a note, a note as the markdown to send,
 * and whether a note says anything other than its base, compared as Neon reads them, so a
 * formatting change, a moved link or an edit to front matter or `%%comments%%` sends nothing.
 */

import { pull, push, stripBlockIds, type Dialect, type LineBreaks } from "../codec";
import type { IndexStore } from "./index-store";
import { IndexLinks, type LinkResolver } from "./links";

export interface NoteCodec {
  dialect: Dialect;
  lineBreaks: LineBreaks;
  index: IndexStore;
  resolver: LinkResolver;
}

/** A page's markdown, block ids included, as the note at `path`, keeping `previous`'s own parts. */
export function pullNote(
  codec: NoteCodec,
  markdown: string,
  previous: string | null,
  path: string,
  pageId?: string,
): string {
  return pull({
    markdown,
    previous,
    dialect: codec.dialect,
    lineBreaks: codec.lineBreaks,
    path,
    index: new IndexLinks(codec.index, codec.resolver, pageId === undefined ? {} : { pageId }),
  }).note;
}

/**
 * A note as Neon's markdown to send, without block ids, comments or its own front matter. Each
 * local file it links to that the page has no copy of in Neon yet goes to `missing`.
 */
export function pushNote(
  codec: NoteCodec,
  note: string,
  base: string | null,
  path: string,
  pageId: string,
  missing?: Set<string>,
): string {
  return push({
    note,
    base,
    dialect: codec.dialect,
    lineBreaks: codec.lineBreaks,
    path,
    index: new IndexLinks(codec.index, codec.resolver, {
      pageId,
      ...(missing === undefined ? {} : { missingFile: (file: string) => missing.add(file) }),
    }),
  }).markdown;
}

/**
 * What a comment left open in a note hides from Neon, the comment's opener to the note's end,
 * that the page holds: blocks of `base` a push would remove for it. Empty when every comment is
 * closed, or what one hides is the note's own.
 */
export function hiddenByOpenComment(
  codec: NoteCodec,
  note: string,
  base: string,
  path: string,
  pageId: string,
): string[] {
  const pushed = push({
    note,
    base,
    dialect: codec.dialect,
    lineBreaks: codec.lineBreaks,
    path,
    index: new IndexLinks(codec.index, codec.resolver, { pageId }),
  });
  const open = pushed.comments.filter((comment) => !comment.closed);
  if (open.length === 0) return [];
  const words = (text: string): string => text.replace(/\\/g, "").replace(/\s+/g, " ").trim();
  const hidden = words(open.map((comment) => comment.cut).join("\n"));
  const kept = new Set(pushed.markdown.split(/\n\s*\n/).map(words));
  return stripBlockIds(base.replace(/\r\n?/g, "\n"))
    .body.split(/\n\s*\n/)
    .map(words)
    .filter((block) => block !== "" && !kept.has(block) && hidden.includes(block));
}

/**
 * A lone `![[Title]]` paragraph unescaped: Neon writes such text as Obsidian has it, and a push
 * escapes it again so that Neon embeds no page the note did not, which is the same text.
 */
function loneEmbedsUnescaped(markdown: string): string {
  return markdown.replace(/^([ \t>]*)!\\\[\\\[([^\n]*?)\\\]\\\]$/gm, "$1![[$2]]");
}

/** Whether a note's markdown says what a base does, block ids aside. */
export function sameAsBase(pushed: string, base: string): boolean {
  const body = stripBlockIds(base.replace(/\r\n?/g, "\n")).body;
  return pushed === body || loneEmbedsUnescaped(pushed) === loneEmbedsUnescaped(body);
}
