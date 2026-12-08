/**
 * What a device knows of each synced page: where its note is, and the revision of the page the
 * note was last written from or sent as. The sync engine keeps it per vault, server and person,
 * in the plugin's folder; the base texts a merge needs go in a store of their own.
 */

import type { PageKind } from "../api/types";

/** One page, as this device last synced it. */
export interface PageRecord {
  id: string;
  workspaceId: string;
  kind: PageKind;
  /** The note's path in the vault, `.md` included. */
  path: string;
  /** The page's title, which the note's name follows. */
  title: string;
  /** The revision of the page the note matches. */
  revision: string;
  /** The content sequence of the page at that revision, when the server gives one. */
  contentSeq: number | null;
  /**
   * The revision written into the note last, so a stale editor buffer saved over a newer
   * pull is told apart from a deliberate edit.
   */
  stamp: string;
}

/** An attachment, as this device last synced it. */
export interface FileRecord {
  /** Its URL on the server, `/api/v1/files/<id>`. */
  url: string;
  pageId: string;
  path: string;
  sha256: string;
}

/** The index of what is synced, by id and by path. Paths compare exactly, case included. */
export interface IndexStore {
  page(id: string): PageRecord | null;
  pageAt(path: string): PageRecord | null;
  pages(): PageRecord[];
  putPage(record: PageRecord): void;
  removePage(id: string): void;
  file(url: string): FileRecord | null;
  fileAt(path: string): FileRecord | null;
  putFile(record: FileRecord): void;
  removeFile(url: string): void;
}

/** The text of each page as it was last synced, the base of a three-way merge. */
export interface BaseStore {
  get(pageId: string): Promise<string | null>;
  put(pageId: string, markdown: string): Promise<void>;
  delete(pageId: string): Promise<void>;
}

/** What the index saves, to restore it at the next start. */
export interface IndexSnapshot {
  version: 1;
  pages: PageRecord[];
  files: FileRecord[];
}

/** The index in memory, saved and loaded as a snapshot. */
export class MemoryIndex implements IndexStore {
  private readonly byId = new Map<string, PageRecord>();
  private readonly byPath = new Map<string, string>();
  private readonly files = new Map<string, FileRecord>();
  private readonly filePaths = new Map<string, string>();

  constructor(snapshot?: IndexSnapshot | null) {
    for (const record of snapshot?.pages ?? []) this.putPage(record);
    for (const record of snapshot?.files ?? []) this.putFile(record);
  }

  page(id: string): PageRecord | null {
    return this.byId.get(id) ?? null;
  }

  pageAt(path: string): PageRecord | null {
    const id = this.byPath.get(path);
    return id === undefined ? null : this.page(id);
  }

  pages(): PageRecord[] {
    return [...this.byId.values()];
  }

  putPage(record: PageRecord): void {
    const previous = this.byId.get(record.id);
    if (previous && this.byPath.get(previous.path) === record.id) this.byPath.delete(previous.path);
    const holder = this.byPath.get(record.path);
    if (holder !== undefined && holder !== record.id) {
      throw new Error(`Two pages cannot share the note ${record.path}.`);
    }
    this.byId.set(record.id, { ...record });
    this.byPath.set(record.path, record.id);
  }

  removePage(id: string): void {
    const previous = this.byId.get(id);
    if (!previous) return;
    this.byId.delete(id);
    if (this.byPath.get(previous.path) === id) this.byPath.delete(previous.path);
  }

  file(url: string): FileRecord | null {
    return this.files.get(url) ?? null;
  }

  fileAt(path: string): FileRecord | null {
    const url = this.filePaths.get(path);
    return url === undefined ? null : this.file(url);
  }

  putFile(record: FileRecord): void {
    const previous = this.files.get(record.url);
    if (previous && this.filePaths.get(previous.path) === record.url)
      this.filePaths.delete(previous.path);
    const holder = this.filePaths.get(record.path);
    if (holder !== undefined && holder !== record.url) {
      throw new Error(`Two attachments cannot share the file ${record.path}.`);
    }
    this.files.set(record.url, { ...record });
    this.filePaths.set(record.path, record.url);
  }

  removeFile(url: string): void {
    const previous = this.files.get(url);
    if (!previous) return;
    this.files.delete(url);
    if (this.filePaths.get(previous.path) === url) this.filePaths.delete(previous.path);
  }

  snapshot(): IndexSnapshot {
    return { version: 1, pages: this.pages(), files: [...this.files.values()] };
  }
}
