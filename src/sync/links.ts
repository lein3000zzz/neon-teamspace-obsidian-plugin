/**
 * The codec's view of the index: which note is a page, and which file an attachment. Resolving
 * a link the way Obsidian does, by the shortest path that names one file, is Obsidian's work,
 * which the caller passes in; this module maps paths to pages and files and back, and resolves
 * a link the vault no longer resolves by the paths a page's note had before, so a link written
 * before a rename still names its page.
 */

import type { FileTarget, LinkIndex, PageTarget } from "../codec/types";
import type { FileRecord, IndexStore } from "./index-store";

/** How the vault resolves and writes links. In Obsidian: its metadata cache and file manager. */
export interface LinkResolver {
  /** The path of the file a link from `from` names, or null when it names none. */
  resolve(link: string, from: string): string | null;
  /** The link text that names the file at `path` from `from`, as the vault's settings write it. */
  linkText(path: string, from: string): string;
}

const withoutMd = (path: string): string =>
  path.toLowerCase().endsWith(".md") ? path.slice(0, -3) : path;
const nameOf = (path: string): string => path.slice(path.lastIndexOf("/") + 1);

/**
 * Which of `paths` a link names, as Obsidian reads it: the path itself, with or without `.md`,
 * else the one file of that name, case aside. Null for none, and for a name several share.
 */
export function matchLink(link: string, paths: readonly string[]): string | null {
  const target = link.replace(/^\/+/, "");
  const lower = target.toLowerCase();
  const exact = paths.find(
    (path) => path.toLowerCase() === lower || withoutMd(path).toLowerCase() === lower,
  );
  if (exact !== undefined) return exact;
  if (target.includes("/")) {
    const tail = paths.filter((path) => {
      const bare = withoutMd(path).toLowerCase();
      return bare.endsWith(`/${lower}`) || path.toLowerCase().endsWith(`/${lower}`);
    });
    return tail.length === 1 ? tail[0]! : null;
  }
  const named = paths.filter((path) => {
    const name = nameOf(path).toLowerCase();
    return name === lower || withoutMd(name) === lower;
  });
  if (named.length === 0) return null;
  // Obsidian takes the shortest path of several that share the name.
  return [...named].sort((a, b) => a.length - b.length || (a < b ? -1 : 1))[0]!;
}

/**
 * Links over a list of the vault's files, as Obsidian writes them with its "Shortest path when
 * possible" format: a file's name alone when no other has it, else its whole path. The tests'
 * vaults use it; the plugin uses Obsidian's own.
 */
export class PathLinks implements LinkResolver {
  constructor(private readonly files: () => readonly string[]) {}

  resolve(link: string): string | null {
    return matchLink(link, this.files());
  }

  linkText(path: string): string {
    const name = nameOf(path).toLowerCase();
    const shared = this.files().filter((other) => nameOf(other).toLowerCase() === name).length > 1;
    return path.toLowerCase().endsWith(".md")
      ? withoutMd(shared ? path : nameOf(path))
      : shared
        ? path
        : nameOf(path);
  }
}

/** What a link index knows beside the index: whose note it reads, for its attachments. */
export interface LinkContext {
  /** The page whose note the codec reads or writes, whose copy of a shared file wins. */
  pageId?: string;
  /** Called with each local file a link names that the page has no copy of in Neon yet. */
  missingFile?: (path: string) => void;
}

/** A link index over the sync index and the vault's own link resolution. */
export class IndexLinks implements LinkIndex {
  constructor(
    private readonly index: IndexStore,
    private readonly resolver: LinkResolver,
    private readonly context: LinkContext = {},
  ) {}

  pageLink(id: string, from: string): string | null {
    const record = this.index.page(id);
    return record === null ? null : this.resolver.linkText(record.path, from);
  }

  resolvePage(link: string, from: string): PageTarget | null {
    const path = this.resolver.resolve(link, from);
    const record = path === null ? null : this.index.pageAt(path);
    if (record !== null) return { id: record.id, title: record.title };
    if (path !== null) return null;
    // Nothing in the vault answers to it: a link written before its note was renamed.
    const former = new Map<string, string>();
    for (const page of this.index.pages()) {
      for (const old of page.formerPaths) if (!former.has(old)) former.set(old, page.id);
    }
    const matched = matchLink(link, [...former.keys()]);
    const page = matched === null ? null : this.index.page(former.get(matched)!);
    return page === null ? null : { id: page.id, title: page.title };
  }

  fileLink(url: string, from: string): string | null {
    const record = this.index.file(url);
    return record === null ? null : this.resolver.linkText(record.path, from);
  }

  resolveFile(link: string, from: string): FileTarget | null {
    const path = this.resolver.resolve(link, from);
    if (path === null || path.toLowerCase().endsWith(".md")) return null;
    const records = this.index.filesAt(path);
    const pageId = this.context.pageId;
    // A copy of the file as it was before it changed in the vault is no copy of it.
    const own: FileRecord | undefined = records.find(
      (record) => record.changed !== true && (pageId === undefined || record.pageId === pageId),
    );
    if (own === undefined) {
      this.context.missingFile?.(path);
      return null;
    }
    return { url: own.url, name: nameOf(path) };
  }
}
