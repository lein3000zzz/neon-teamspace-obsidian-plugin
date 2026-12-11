/**
 * What a device knows of each synced page: where its note is, where the page is in Neon, and
 * the revision of the page the note was last written from or sent as. The sync engine keeps it
 * per device in the plugin's folder (see `state.ts`); the base texts a merge needs go in a store
 * of their own, by page and revision.
 */

import type { PageAccess, PageKind } from "../api/types";

/**
 * Where a page is in Neon: under a page, `page:<id>`; at the top of a teamspace,
 * `teamspace:<id>`; or among the person's private pages, `private`.
 */
export type ParentKey = `page:${string}` | `teamspace:${string}` | "private";

/** One page, as this device last synced it. */
export interface PageRecord {
  id: string;
  workspaceId: string;
  kind: PageKind;
  /** The note's path in the vault, `.md` included, as the vault's events left it. */
  path: string;
  /**
   * The path the sync last put the note at or found it at. When `path` differs, the person
   * renamed or moved the note since, which the next sync sends to Neon.
   */
  syncedPath: string;
  /** The page's title in Neon as last synced. */
  title: string;
  /** Where the page is in Neon as last synced. */
  parent: ParentKey;
  /** What the person may do with the page. */
  access: PageAccess;
  /** The revision of the page the note matches: its base. */
  revision: string;
  /** The content sequence of the page at that revision, when the listing gave one. */
  contentSeq: number | null;
  /**
   * The fingerprint of the note's text as the sync last wrote or checked it. A note with
   * another is read again to find whether it changed.
   */
  stamp: string;
  /**
   * The fingerprints of texts the note held before a change from Neon reached it, newest
   * first, the first 16 hex digits of each: a note that holds one of them again is an older
   * copy come back, from a backup or a stale editor, which would undo that change, and is never
   * sent. Going back on the person's own change is not among them.
   */
  previousStamps: string[];
  /**
   * When the sync last wrote the note, or took its text in as synced. A note changed since whose
   * file is older than that is an older copy come back, from a backup that keeps files' times.
   */
  syncedAt?: number;
  /** The paths the note had before, newest first, which links written before still name. */
  formerPaths: string[];
}

/** An attachment, as this device last synced it. */
export interface FileRecord {
  /** Its URL on the server, `/api/v1/files/<id>`. */
  url: string;
  /** The page it belongs to, whose access it follows. */
  pageId: string;
  /** The file in the vault. Several pages' copies of one local file share it. */
  path: string;
  sha256: string;
  /** Whether the sync downloaded it; false for a file of the person's own it uploaded. */
  downloaded: boolean;
  /** The file's size and time as the sync last wrote, uploaded or checked it. */
  size?: number;
  mtime?: number;
  /**
   * Whether the file changed in the vault since: the page's copy in Neon is the old one, and
   * the file is uploaded again, as a new one, at the note's next merge.
   */
  changed?: boolean;
}

/** The index of what is synced, by id and by path. Paths compare exactly, case included. */
export interface IndexStore {
  page(id: string): PageRecord | null;
  pageAt(path: string): PageRecord | null;
  pages(): PageRecord[];
  putPage(record: PageRecord): void;
  removePage(id: string): void;
  file(url: string): FileRecord | null;
  /** The first attachment at a path, or null. */
  fileAt(path: string): FileRecord | null;
  /** Every attachment at a path: a local file uploaded to several pages has one for each. */
  filesAt(path: string): FileRecord[];
  files(): FileRecord[];
  putFile(record: FileRecord): void;
  removeFile(url: string): void;
}

/** The text of each page as it was last synced, at a revision: the base of a three-way merge. */
export interface BaseStore {
  get(pageId: string, revision: string): Promise<string | null>;
  put(pageId: string, revision: string, markdown: string): Promise<void>;
  /** Deletes the page's bases but the one at `keep`, or all of them when it is null. */
  prune(pageId: string, keep: string | null): Promise<void>;
  /**
   * The revisions of the page's bases kept: one, but for a sync cut short, whose newer bases
   * outlive it until a save names them.
   */
  revisions(pageId: string): Promise<string[]>;
}

/** Base texts in memory, for the tests. */
export class MemoryBases implements BaseStore {
  readonly texts = new Map<string, string>();

  private static key(pageId: string, revision: string): string {
    return `${pageId} ${revision}`;
  }

  get(pageId: string, revision: string): Promise<string | null> {
    return Promise.resolve(this.texts.get(MemoryBases.key(pageId, revision)) ?? null);
  }

  put(pageId: string, revision: string, markdown: string): Promise<void> {
    this.texts.set(MemoryBases.key(pageId, revision), markdown);
    return Promise.resolve();
  }

  prune(pageId: string, keep: string | null): Promise<void> {
    const kept = keep === null ? null : MemoryBases.key(pageId, keep);
    for (const key of [...this.texts.keys()]) {
      if (key.startsWith(`${pageId} `) && key !== kept) this.texts.delete(key);
    }
    return Promise.resolve();
  }

  revisions(pageId: string): Promise<string[]> {
    const prefix = `${pageId} `;
    return Promise.resolve(
      [...this.texts.keys()]
        .filter((key) => key.startsWith(prefix))
        .map((key) => key.slice(prefix.length)),
    );
  }
}

/** What the index saves, to restore it at the next start. */
export interface IndexSnapshot {
  pages: PageRecord[];
  files: FileRecord[];
}

/** The index in memory, saved and loaded as a snapshot. */
export class MemoryIndex implements IndexStore {
  private readonly byId = new Map<string, PageRecord>();
  private readonly byPath = new Map<string, string>();
  private readonly byUrl = new Map<string, FileRecord>();
  private readonly filePaths = new Map<string, Set<string>>();

  constructor(snapshot?: IndexSnapshot | null) {
    for (const record of snapshot?.pages ?? []) this.putPage(record);
    for (const record of snapshot?.files ?? []) this.putFile(record);
  }

  page(id: string): PageRecord | null {
    const record = this.byId.get(id);
    return record === undefined ? null : copyPage(record);
  }

  pageAt(path: string): PageRecord | null {
    const id = this.byPath.get(path);
    return id === undefined ? null : this.page(id);
  }

  pages(): PageRecord[] {
    return [...this.byId.values()].map(copyPage);
  }

  putPage(record: PageRecord): void {
    const previous = this.byId.get(record.id);
    const holder = this.byPath.get(record.path);
    if (holder !== undefined && holder !== record.id) {
      throw new Error(`Two pages cannot share the note ${record.path}.`);
    }
    if (previous && this.byPath.get(previous.path) === record.id) this.byPath.delete(previous.path);
    this.byId.set(record.id, copyPage(record));
    this.byPath.set(record.path, record.id);
  }

  removePage(id: string): void {
    const previous = this.byId.get(id);
    if (!previous) return;
    this.byId.delete(id);
    if (this.byPath.get(previous.path) === id) this.byPath.delete(previous.path);
  }

  file(url: string): FileRecord | null {
    const record = this.byUrl.get(url);
    return record === undefined ? null : { ...record };
  }

  fileAt(path: string): FileRecord | null {
    return this.filesAt(path)[0] ?? null;
  }

  filesAt(path: string): FileRecord[] {
    return [...(this.filePaths.get(path) ?? [])].flatMap((url) => {
      const record = this.file(url);
      return record === null ? [] : [record];
    });
  }

  files(): FileRecord[] {
    return [...this.byUrl.values()].map((record) => ({ ...record }));
  }

  /** Whether an attachment is at a path, or in a folder there, without copying the records. */
  hasFileWithin(folder: string): boolean {
    if (folder === "") return this.byUrl.size > 0;
    const prefix = `${folder}/`;
    for (const [path, urls] of this.filePaths)
      if (urls.size > 0 && (path === folder || path.startsWith(prefix))) return true;
    return false;
  }

  putFile(record: FileRecord): void {
    const previous = this.byUrl.get(record.url);
    if (previous) this.filePaths.get(previous.path)?.delete(record.url);
    this.byUrl.set(record.url, { ...record });
    const urls = this.filePaths.get(record.path) ?? new Set<string>();
    urls.add(record.url);
    this.filePaths.set(record.path, urls);
  }

  removeFile(url: string): void {
    const previous = this.byUrl.get(url);
    if (!previous) return;
    this.byUrl.delete(url);
    this.filePaths.get(previous.path)?.delete(url);
  }

  snapshot(): IndexSnapshot {
    return { pages: this.pages(), files: this.files() };
  }
}

function copyPage(record: PageRecord): PageRecord {
  return {
    ...record,
    previousStamps: [...record.previousStamps],
    formerPaths: [...record.formerPaths],
  };
}
