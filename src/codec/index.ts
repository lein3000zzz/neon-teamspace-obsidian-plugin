/**
 * The codec between Neon's markdown and Obsidian notes. It is pure: no Obsidian, no I/O, so
 * every part of it runs under unit tests.
 *
 * `pull` turns the markdown `GET /api/v1/pages/{id}/markdown` gives into a note: the block-id
 * lines go to a sidecar map, page mentions become wikilinks, Obsidian syntax Neon holds as text
 * reads as syntax again, a row's properties become front matter, and the comments and front
 * matter the note already had are kept. `push` turns a note back into markdown to send: comments
 * and front matter stay behind, and the rest is written as Neon's writer writes it, so that
 * pulling a page and pushing it unchanged gives Neon's markdown back exactly.
 */

import { stripBlockIds, type BlockId } from "./block-ids";
import { htmlTags, pullBody, pushBody } from "./body";
import { embedTitles } from "./links";
import { extractComments, insertComments, type LocalComment } from "./comments";
import { EMPTY_FRONTMATTER, frontmatterBlock, splitFrontmatter, type Yaml } from "./frontmatter";
import { rowChanges, rowFrontmatter, type Row, type RowChanges } from "./properties";
import type { CodecOptions } from "./types";

export { blockOfLine, stripBlockIds, withBlockIds, type BlockId } from "./block-ids";
export { extractComments, insertComments, type LocalComment } from "./comments";
export {
  EMPTY_FRONTMATTER,
  frontmatterBlock,
  splitFrontmatter,
  type SplitNote,
  type Yaml,
} from "./frontmatter";
export {
  frontmatterValue,
  rowChanges,
  rowFrontmatter,
  writable,
  type Member,
  type PropertyOption,
  type Row,
  type RowChanges,
  type RowProperty,
} from "./properties";
export {
  DIALECTS,
  NO_LINKS,
  dialectOf,
  type CodecOptions,
  type Dialect,
  type FileTarget,
  type LineBreaks,
  type LinkIndex,
  type PageTarget,
} from "./types";

export interface PullInput extends CodecOptions {
  /** The page's markdown, block-id lines included. */
  markdown: string;
  /** The note as the vault holds it now, whose comments and own front matter are kept. */
  previous?: string | null;
  /** For a row: its properties, which become the note's front matter. */
  row?: Row | null;
  /** Needed with `row`, to read and write front matter. */
  yaml?: Yaml;
}

export interface PulledNote {
  /** The note to write. */
  note: string;
  /**
   * For a row: the note's front matter did not read as YAML keys, so it was kept as it was,
   * without the row's properties. The sync reports the row rather than overwrite it.
   */
  frontmatterProblem: boolean;
  /** Neon's markdown without its block-id lines: `withBlockIds(body, ids)` gives it back. */
  body: string;
  /** Where each block-id line stood in `body`. */
  ids: BlockId[];
}

function lf(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * A row note's front matter: its properties, then the keys the note had of its own; or null
 * when the note's front matter does not read as keys, which it keeps rather than lose them.
 */
function rowBlock(
  row: Row,
  previous: string | null,
  previousYaml: string | null,
  yaml: Yaml,
): string | null {
  const merged = rowFrontmatter(row);
  const names = new Set(Object.keys(merged));
  let parsed: unknown = {};
  if (previousYaml !== null && previousYaml.trim() !== "") {
    try {
      // Nothing but comments reads as null: no keys.
      parsed = yaml.parse(previousYaml) ?? {};
    } catch {
      return null;
    }
  }
  if (!isRecord(parsed)) return null;
  for (const [key, value] of Object.entries(parsed)) {
    if (!names.has(key)) merged[key] = value;
  }
  if (previous !== null && JSON.stringify(parsed) === JSON.stringify(merged)) return previous;
  return frontmatterBlock(yaml.stringify(merged));
}

/** A page's markdown as a note. */
export function pull(input: PullInput): PulledNote {
  const { body, ids } = stripBlockIds(lf(input.markdown));
  const previous =
    input.previous === undefined || input.previous === null
      ? null
      : splitFrontmatter(lf(input.previous));
  let note = pullBody(
    body,
    previous === null ? input : { ...input, noteTags: htmlTags(previous.body) },
  );
  let block: string | null = null;
  let yaml: string | null = null;
  if (previous !== null) {
    note = insertComments(note, extractComments(previous.body).comments);
    block = previous.block;
    yaml = previous.yaml;
  }
  let frontmatterProblem = false;
  if (input.row) {
    if (!input.yaml) throw new Error("a row's note needs YAML to write its properties");
    const rowFront = rowBlock(input.row, block, yaml, input.yaml);
    if (rowFront === null) frontmatterProblem = true;
    else block = rowFront;
  }
  // A page that starts with a divider gets empty front matter before it, or Obsidian, and the
  // next push, would read the divider as the start of front matter.
  if (block === null && /^---[ \t]*(?:\n|$)/.test(note)) block = EMPTY_FRONTMATTER;
  return { note: (block ?? "") + note, frontmatterProblem, body, ids };
}

export interface PushInput extends CodecOptions {
  /** The note as the vault holds it. */
  note: string;
  /** The page's markdown as last pulled, which what the note leaves unchanged is written as. */
  base?: string | null;
}

export interface PushedNote {
  /** The note's body as Neon's markdown, without block-id lines. */
  markdown: string;
  /** The comments, which stay in the vault. */
  comments: LocalComment[];
  /** The YAML of the note's front matter, or null; only a row's goes to Neon, as properties. */
  frontmatter: string | null;
}

/** A note as the markdown to send. */
export function push(input: PushInput): PushedNote {
  const split = splitFrontmatter(lf(input.note));
  const { text, comments } = extractComments(split.body);
  const options =
    input.base === undefined || input.base === null
      ? input
      : { ...input, embedTitles: embedTitles(input.base) };
  return { markdown: pushBody(text, options), comments, frontmatter: split.yaml };
}

/** What a row note's front matter changes in its properties. */
export function pushRow(frontmatter: string | null, row: Row, yaml: Yaml): RowChanges {
  if (frontmatter === null || frontmatter.trim() === "") return rowChanges({}, row);
  const parsed = yaml.parse(frontmatter);
  return rowChanges(isRecord(parsed) ? parsed : {}, row);
}
