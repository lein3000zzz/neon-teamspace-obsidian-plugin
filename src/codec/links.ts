/** Wikilinks, mentions and file links, as text. */

/** A wikilink's parts: `[[target#subpath|alias]]`. */
export interface Wikilink {
  /** The note or file it names, without `#subpath`. */
  target: string;
  /** What follows `#`, a heading or a `^block`, or the empty string. */
  subpath: string;
  alias: string | null;
}

/** The parts of what stands between `[[` and `]]`. */
export function parseWikilink(inner: string): Wikilink {
  const bar = inner.indexOf("|");
  const link = bar < 0 ? inner : inner.slice(0, bar);
  const alias = bar < 0 ? null : inner.slice(bar + 1);
  const hash = link.indexOf("#");
  return {
    target: hash < 0 ? link : link.slice(0, hash),
    subpath: hash < 0 ? "" : link.slice(hash + 1),
    alias,
  };
}

/** The last part of a link's path, without a `.md` extension: what Obsidian shows for it. */
export function basename(link: string): string {
  const name = link.slice(link.lastIndexOf("/") + 1);
  return name.toLowerCase().endsWith(".md") ? name.slice(0, -3) : name;
}

/**
 * Whether text can stand in a wikilink, as its link or its alias: nothing that would end it
 * early or run into its brackets, and no `%%`, which Obsidian would read as a comment.
 */
export function fitsWikilink(text: string): boolean {
  return (
    text !== "" &&
    !/\[\[|\]\]|\||%%|[\r\n]/.test(text) &&
    !text.startsWith("[") &&
    !text.endsWith("]")
  );
}

/**
 * Whether a path can stand as a wikilink's link: as `fitsWikilink`, and without a `#`, which
 * would start a heading or block the link names in the note. An alias may hold one.
 */
export function fitsWikilinkPath(path: string): boolean {
  return fitsWikilink(path) && !path.includes("#");
}

/**
 * A wikilink to `link`, with `alias` when it says something else than the link's name.
 * In a table cell the `|` before the alias is escaped, as Obsidian needs there.
 */
export function formatWikilink(
  link: string,
  alias: string | null,
  options: { embed?: boolean; table?: boolean } = {},
): string {
  const bang = options.embed === true ? "!" : "";
  const bar = options.table === true ? "\\|" : "|";
  const shown = alias === null || alias === basename(link) ? "" : `${bar}${alias}`;
  return `${bang}[[${link}${shown}]]`;
}

const FILE_URL = /^\/api\/v1\/files\/[0-9A-Za-z-]+$/;

/** Whether a destination is a file uploaded to Neon. */
export function isFileUrl(destination: string): boolean {
  return FILE_URL.test(destination);
}

/** A mention's target, `page:<id>` or `user:<id>`, split; null for any other destination. */
export function mentionTarget(destination: string): { kind: "page" | "user"; id: string } | null {
  const match = /^(page|user):([^\s()<>]+)$/.exec(destination);
  if (!match) return null;
  return { kind: match[1] as "page" | "user", id: match[2]! };
}

/**
 * A path as a markdown link's destination: percent-encoded where markdown or a URL would
 * read a character otherwise, its slashes kept.
 */
export function encodeLinkPath(path: string): string {
  return path
    .split("/")
    .map((part) =>
      encodeURIComponent(part).replace(
        /[()!'*]/g,
        (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
      ),
    )
    .join("/");
}

/** A markdown link's destination as a path: angle brackets and percent-encoding undone. */
export function decodeLinkPath(destination: string): string {
  const bare =
    destination.startsWith("<") && destination.endsWith(">")
      ? destination.slice(1, -1)
      : destination;
  try {
    return decodeURIComponent(bare);
  } catch {
    return bare;
  }
}

/** Whether a destination is a path in the vault rather than a URL or an anchor. */
export function isLocalPath(destination: string): boolean {
  const bare = decodeLinkPath(destination);
  return (
    bare !== "" &&
    !bare.startsWith("#") &&
    !bare.startsWith("/") &&
    !/^[A-Za-z][A-Za-z0-9+.-]*:/.test(bare)
  );
}

/**
 * An embedded page as Neon's markdown of dialect 2 writes it: the embed Obsidian reads, its
 * title's `\`, `[`, `]` and `|` escaped, then the page's id, so the link survives a rename.
 */
export function formatNeonEmbed(title: string, id: string): string {
  return `![[${title.replace(/[\\[\]|]/g, (c) => `\\${c}`)}]]{page:${id}}`;
}

const NEON_EMBED = /!\[\[((?:\\.|[^\]\\\n])*)\]\]\{page:([0-9A-Za-z-]+)\}/g;

/** The titles of the pages a page's markdown embeds, by page id, as written there. */
export function embedTitles(markdown: string): Map<string, string> {
  const titles = new Map<string, string>();
  for (const match of markdown.matchAll(NEON_EMBED)) titles.set(match[2]!, match[1]!);
  return titles;
}
