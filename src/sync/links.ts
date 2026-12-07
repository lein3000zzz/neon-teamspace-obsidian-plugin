/**
 * The codec's view of the index: which note is a page, and which file an attachment. Resolving
 * a link the way Obsidian does, by the shortest path that names one file, is Obsidian's work,
 * which the caller passes in; this module only maps paths to pages and files and back.
 */

import type { FileTarget, LinkIndex, PageTarget } from "../codec/types";
import type { IndexStore } from "./index-store";

/** How the vault resolves and writes links. In Obsidian: its metadata cache and file manager. */
export interface LinkResolver {
  /** The path of the file a link from `from` names, or null when it names none. */
  resolve(link: string, from: string): string | null;
  /** The link text that names the file at `path` from `from`, as the vault's settings write it. */
  linkText(path: string, from: string): string;
}

/** A link index over the sync index and the vault's own link resolution. */
export class IndexLinks implements LinkIndex {
  constructor(
    private readonly index: IndexStore,
    private readonly resolver: LinkResolver,
  ) {}

  pageLink(id: string, from: string): string | null {
    const record = this.index.page(id);
    return record === null ? null : this.resolver.linkText(record.path, from);
  }

  resolvePage(link: string, from: string): PageTarget | null {
    const path = this.resolver.resolve(link, from);
    const record = path === null ? null : this.index.pageAt(path);
    return record === null ? null : { id: record.id, title: record.title };
  }

  fileLink(url: string, from: string): string | null {
    const record = this.index.file(url);
    return record === null ? null : this.resolver.linkText(record.path, from);
  }

  resolveFile(link: string, from: string): FileTarget | null {
    const path = this.resolver.resolve(link, from);
    const record = path === null ? null : this.index.fileAt(path);
    if (record === null) return null;
    return { url: record.url, name: record.path.slice(record.path.lastIndexOf("/") + 1) };
  }
}
