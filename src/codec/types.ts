/** The markdown dialects of Neon's server this codec reads and writes. */
export const DIALECTS = [1, 2] as const;

/**
 * A version of Neon's markdown, as `GET /api/v1/whoami` reports it in `markdown_dialect`.
 * 1 is Neon 0.2.2's, which servers that report none speak; 2 adds callouts, `==highlights==`
 * and embedded pages.
 */
export type Dialect = (typeof DIALECTS)[number];

/** The dialect a server speaks, from what it reports, or null for one this codec does not know. */
export function dialectOf(reported: number | null | undefined): Dialect | null {
  const value = reported ?? 1;
  return (DIALECTS as readonly number[]).includes(value) ? (value as Dialect) : null;
}

/** A page a note links to, as the index knows it. */
export interface PageTarget {
  id: string;
  title: string;
}

/** An attachment a note links to, as the index knows it. */
export interface FileTarget {
  /** Its URL on the server, `/api/v1/files/<id>`. */
  url: string;
  /** Its file name. */
  name: string;
}

/**
 * Where pages and files are in the vault, for the links between them. The sync engine answers
 * from its index and Obsidian's link resolution; the codec only asks.
 */
export interface LinkIndex {
  /** The link text that names page `id` from the note at `from`, or null without a note. */
  pageLink(id: string, from: string): string | null;
  /** The page a link from the note at `from` names, or null for none that syncs. */
  resolvePage(link: string, from: string): PageTarget | null;
  /** The link text that names the attachment at `url` from the note at `from`, or null. */
  fileLink(url: string, from: string): string | null;
  /** The attachment a link from the note at `from` names, or null for none that syncs. */
  resolveFile(link: string, from: string): FileTarget | null;
}

/** An index that knows no page and no file, so every link stays as it is written. */
export const NO_LINKS: LinkIndex = {
  pageLink: () => null,
  resolvePage: () => null,
  fileLink: () => null,
  resolveFile: () => null,
};

/**
 * How line endings inside a paragraph are read. Obsidian shows each one as a line break unless
 * its "Strict line breaks" setting is on; Neon reads them as spaces, CommonMark's soft breaks.
 * With `"hard"`, the codec sends each as a hard break and turns Neon's hard breaks back into
 * plain line endings; with `"soft"`, it leaves them as they are.
 */
export type LineBreaks = "hard" | "soft";

/** What both directions of the codec need. */
export interface CodecOptions {
  /** The dialect of the server. */
  dialect: Dialect;
  /** Where pages and files are in the vault. */
  index: LinkIndex;
  /** The note's path in the vault, which links are resolved from. */
  path: string;
  lineBreaks: LineBreaks;
  /**
   * For a push: the titles embedded pages have in the page's markdown as last pulled, by page
   * id, as written there, so an embed the note did not change goes back the same.
   */
  embedTitles?: ReadonlyMap<string, string>;
  /**
   * For a pull: the HTML tags the note held as HTML before, as written. Neon holds them as
   * text; one with attributes is HTML again in the pulled note only if it is one of these.
   */
  noteTags?: ReadonlySet<string>;
}
