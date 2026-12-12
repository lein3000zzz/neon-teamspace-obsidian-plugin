import {
  MarkdownView,
  TFile,
  TFolder,
  normalizePath,
  type App,
  type CachedMetadata,
  type Editor,
  type EventRef,
  type MetadataCache,
} from "obsidian";

import { matchLink, type LinkResolver } from "../sync/links";
import type { FolderListing, OpenNote, TextChange, VaultAdapter } from "../sync/vault";
import type { SavingMarks, Timers } from "./saving";

/** How long a rewrite of a note's links waits for Obsidian to read the note again. */
const REREAD = 5_000;
/** How many times it reads the note to rewrite them, the note written meanwhile each time. */
const RELINK_TRIES = 3;

/** A link to rewrite: where it is in the note's text, as Obsidian read it. */
interface LinkEdit {
  from: number;
  to: number;
  original: string;
  text: string;
}

/** The vault through Obsidian's Vault and FileManager APIs, and open notes through their editors. */
export class ObsidianVault implements VaultAdapter {
  /**
   * @param marks Obsidian's marks on the files it writes, as the plugin judges them; without,
   *   every mark set is heeded.
   * @param timers The window's timers, unless a test gives its own.
   */
  constructor(
    private readonly app: App,
    private readonly marks?: SavingMarks,
    private readonly timers: Timers = {
      setTimeout: (callback, ms) => window.setTimeout(callback, ms),
      clearTimeout: (id) => window.clearTimeout(id),
    },
  ) {}

  private file(path: string): TFile | null {
    return this.app.vault.getFileByPath(normalizePath(path));
  }

  async read(path: string): Promise<string | null> {
    const file = this.file(path);
    if (file === null) return null;
    if (this.marks === undefined) return this.app.vault.read(file);
    return this.marks.read(file, () => this.app.vault.read(file));
  }

  async write(path: string, text: string, expected?: string | null): Promise<boolean> {
    const file = this.file(path);
    if (file === null) {
      if (expected !== undefined && expected !== null) return false;
      await this.createFolder(parentOf(path));
      await this.app.vault.create(normalizePath(path), text);
      return true;
    }
    let written = true;
    await this.app.vault.process(file, (data) => {
      if (expected !== undefined && data !== expected) {
        written = false;
        return data;
      }
      return text;
    });
    return written;
  }

  async readBinary(path: string): Promise<ArrayBuffer | null> {
    const file = this.file(path);
    return file === null ? null : this.app.vault.readBinary(file);
  }

  stat(path: string): Promise<{ size: number; mtime: number } | null> {
    const file = this.file(path);
    return Promise.resolve(file === null ? null : { size: file.stat.size, mtime: file.stat.mtime });
  }

  async writeBinary(path: string, bytes: ArrayBuffer): Promise<void> {
    const file = this.file(path);
    if (file !== null) {
      await this.app.vault.modifyBinary(file, bytes);
      return;
    }
    await this.createFolder(parentOf(path));
    await this.app.vault.createBinary(normalizePath(path), bytes);
  }

  exists(path: string): Promise<boolean> {
    return Promise.resolve(this.app.vault.getAbstractFileByPath(normalizePath(path)) !== null);
  }

  list(folder: string): Promise<FolderListing | null> {
    const path = normalizePath(folder);
    const found =
      path === "/" || path === "" ? this.app.vault.getRoot() : this.app.vault.getFolderByPath(path);
    if (found === null) return Promise.resolve(null);
    const listing: FolderListing = { files: [], folders: [] };
    for (const child of found.children) {
      if (child instanceof TFile) listing.files.push(child.path);
      else if (child instanceof TFolder) listing.folders.push(child.path);
    }
    return Promise.resolve(listing);
  }

  async createFolder(path: string): Promise<void> {
    const parts = normalizePath(path)
      .split("/")
      .filter((part) => part !== "");
    let current = "";
    for (const part of parts) {
      current = current === "" ? part : `${current}/${part}`;
      if (this.app.vault.getAbstractFileByPath(current) === null)
        await this.app.vault.createFolder(current);
    }
  }

  async rename(from: string, to: string): Promise<void> {
    const found = this.app.vault.getAbstractFileByPath(normalizePath(from));
    if (found === null) throw new Error(`Nothing to move at ${from}.`);
    await this.createFolder(parentOf(to));
    // A rename that came from Neon: the notes that link to it get their new text from Neon too.
    await this.app.vault.rename(found, normalizePath(to));
  }

  async trash(path: string): Promise<void> {
    const found = this.app.vault.getAbstractFileByPath(normalizePath(path));
    if (found !== null) await this.app.fileManager.trashFile(found);
  }

  linkersOf(path: string): string[] {
    const target = normalizePath(path);
    return Object.entries(this.app.metadataCache.resolvedLinks)
      .filter(([, targets]) => targets[target] !== undefined)
      .map(([source]) => source);
  }

  async relink(source: string, from: string, to: string): Promise<void> {
    const file = this.file(source);
    const target = this.file(to);
    if (file === null || target === null) return;
    const cache = this.app.metadataCache;
    if (this.linkEdits(source, from, target, cache.getFileCache(file)).length === 0) return;
    const readings = new Readings(cache, file, this.timers);
    try {
      for (let tries = 0; tries < RELINK_TRIES; tries += 1) {
        // As for any write into a note's file: once a save Obsidian began wrote it, else the save
        // would put its own text over the links. A write of the note that Obsidian 1.13 on still
        // counts then waits before the queue, as another plugin holds it back, and would do the
        // same. Up to 1.12 the mark may stay set with no write under way, until Obsidian
        // restarts, and the links are rewritten once only: they are rewritten.
        if (!(await this.settle(source)))
          throw new Error(
            "Obsidian was too busy to tell whether it was saving the note; its links are left as they are.",
          );
        if (counted(file))
          throw new Error("Obsidian is still writing the note; its links are left as they are.");
        const moved = await this.rewriteLinks(file, source, from, target, readings);
        if (moved === null) return;
        // Written since Obsidian read it, as by the save: where it read the links, they may no
        // longer be. Once it read the note again, it tells where they are.
        if (!(await readings.until(moved, REREAD))) break;
      }
    } finally {
      readings.stop();
    }
    throw new Error(
      "Obsidian has not read the note again since it changed; its links are left as they are.",
    );
  }

  /**
   * Rewrites the links in the note's file, where Obsidian read them: null once done, or, when a
   * link is not where Obsidian read it, the note's text, written meanwhile, and none is rewritten.
   */
  private async rewriteLinks(
    file: TFile,
    source: string,
    from: string,
    target: TFile,
    readings: Readings,
  ): Promise<string | null> {
    let moved: string | null = null;
    await this.app.vault.process(file, (data) => {
      // Obsidian reads a note without the byte-order mark it may begin with.
      const mark = data.startsWith("\uFEFF") ? 1 : 0;
      const text = data.slice(mark);
      const edits = this.linkEdits(source, from, target, readings.of(text));
      if (edits.some((edit) => text.slice(edit.from, edit.to) !== edit.original)) {
        moved = text;
        return data;
      }
      let out = text;
      for (const edit of edits.sort((a, b) => b.from - a.from))
        out = `${out.slice(0, edit.from)}${edit.text}${out.slice(edit.to)}`;
      return `${data.slice(0, mark)}${out}`;
    });
    return moved;
  }

  /** The wikilinks Obsidian found in a note that named the note moved, and name nothing now. */
  private linkEdits(
    source: string,
    from: string,
    target: TFile,
    found: CachedMetadata | null,
  ): LinkEdit[] {
    const cache = this.app.metadataCache;
    const edits: LinkEdit[] = [];
    for (const ref of [...(found?.links ?? []), ...(found?.embeds ?? [])]) {
      const wiki = /^(!?)\[\[[^\]]*?(\|[^\]]*)?\]\]$/.exec(ref.original);
      if (wiki === null) continue;
      const hash = ref.link.indexOf("#");
      const linkpath = hash < 0 ? ref.link : ref.link.slice(0, hash);
      const subpath = hash < 0 ? "" : ref.link.slice(hash);
      if (cache.getFirstLinkpathDest(linkpath, source) !== null) continue;
      if (matchLink(linkpath, [normalizePath(from)]) === null) continue;
      const text = `${wiki[1]}[[${cache.fileToLinktext(target, source, true)}${subpath}${wiki[2] ?? ""}]]`;
      edits.push({
        from: ref.position.start.offset,
        to: ref.position.end.offset,
        original: ref.original,
        text,
      });
    }
    return edits;
  }

  writing(path: string): boolean {
    // Not in Obsidian's API: true while the vault writes the file up to Obsidian 1.12, and how
    // many writes of it are under way from 1.13. Were it gone, a note whose tab closed as
    // Obsidian wrote it could be read from the file before the write is done.
    const file = this.file(path);
    if (file === null) return false;
    if (this.marks !== undefined) return this.marks.writing(file);
    const saving: unknown = (file as unknown as { saving?: unknown }).saving;
    return saving === true || (typeof saving === "number" && saving > 0);
  }

  async settle(path: string): Promise<boolean> {
    if (this.marks === undefined || this.file(path) === null) return true;
    return this.marks.quiet();
  }

  async unsure(path: string): Promise<boolean> {
    const file = this.file(path);
    return file !== null && this.marks !== undefined && (await this.marks.unsure(file));
  }

  openNote(path: string): OpenNote | null {
    const normal = normalizePath(path);
    let loading: OpenNote | null = null;
    for (const leaf of this.app.workspace.getLeavesOfType("markdown")) {
      const view = leaf.view;
      if (!(view instanceof MarkdownView) || view.file?.path !== normal) continue;
      // A note shown to read is all in its file: Obsidian saves the editor's text before it
      // shows the note so, and shows the file's text again whenever it changes.
      if (view.getMode() !== "source") continue;
      const note = editorNote(view, normal);
      // An editor that holds the note, before another still loading it.
      if (note.text() !== null) return note;
      loading ??= note;
    }
    return loading;
  }
}

/**
 * The note a view shows to edit, through its editor, while the view is on it. The view keeps the
 * text it last read from the file or wrote to it, as its `lastSavedData`, and none before it has
 * read it: as Obsidian reopens its tabs, a view is on its note a moment before it has read it,
 * its editor empty. As it saves, it takes the editor's text as written, and writes it to the file
 * after, its `saving` true until the file has it. Which note's text, `saving` does not tell:
 * before 1.15, a tab that moves to another note while a save is under way is on that note at
 * once, still writing the one it left, whose text its editor holds. The view's `data` is not that
 * text: Obsidian sets it to the editor's text 10 ms after each change to it, the person's or the
 * sync's, and saves it to the file only 2 s after the last. That data is null only before the
 * view has read its note, and once Obsidian emptied the editor to leave the note: as a tab moves
 * to another note, Obsidian 1.8.7 to 1.14 empties the editor and forgets what it read before it
 * writes the note, and should the write fail, puts back what it read and stays on the note, its
 * editor empty and its data null until the editor changes.
 */
function editorNote(view: MarkdownView, path: string): OpenNote {
  /** The text the view last read or wrote, while it is on the note and has read it. */
  const saved = (): string | null => {
    // Not in Obsidian's API: were it gone, no editor would count as holding its note, and open
    // notes would be read from their files, and written once closed.
    const last: unknown = (view as unknown as { lastSavedData?: unknown }).lastSavedData;
    return view.file?.path === path && typeof last === "string" ? last : null;
  };
  const holding = (): Editor | null => {
    const editor = view.editor as Editor | undefined;
    // Emptied to leave the note, and left on it as the write failed: the file still has the note.
    const emptied = (view.data as string | null) === null;
    return saved() === null || emptied || editor === undefined ? null : editor;
  };
  return {
    text: () => holding()?.getValue() ?? null,
    saved,
    // Not in Obsidian's API either: a field in Obsidian 1.8.7, a getter in 1.15.1.
    saving: () => (view as unknown as { saving?: unknown }).saving === true,
    apply: (changes: readonly TextChange[]) => {
      const editor = holding();
      if (editor === null) return false;
      if (changes.length === 0) return true;
      // One transaction: its changes all name places in the text as it was before them.
      editor.transaction({
        changes: changes.map((change) => ({
          from: editor.offsetToPos(change.from),
          to: editor.offsetToPos(change.to),
          text: change.text,
        })),
      });
      return true;
    },
  };
}

/**
 * What Obsidian read a note as, from the moment these are made: a moment after each write of the
 * note, it reads the file as it is then, and tells where the links are in the text it read
 * through its metadata cache's 'changed' event. Until it has, its cache has them where they were
 * in the text before.
 */
class Readings {
  private last: { text: string; found: CachedMetadata } | null = null;
  private heard: (() => void) | null = null;
  private readonly ref: EventRef;

  constructor(
    private readonly cache: MetadataCache,
    private readonly file: TFile,
    private readonly timers: Timers,
  ) {
    this.ref = cache.on("changed", (changed, text, found) => {
      if (changed !== file) return;
      this.last = { text, found };
      this.heard?.();
    });
  }

  /** Where the links are in the text: as Obsidian told it read the text, else as its cache has. */
  of(text: string): CachedMetadata | null {
    return this.last?.text === text ? this.last.found : this.cache.getFileCache(this.file);
  }

  /**
   * Whether Obsidian read the note as the text, or read it again, within `ms` milliseconds: as a
   * write after the text's comes before Obsidian reads it, it may never read the text itself.
   */
  until(text: string, ms: number): Promise<boolean> {
    if (this.last?.text === text) return Promise.resolve(true);
    return new Promise((resolve) => {
      const done = (read: boolean): void => {
        this.timers.clearTimeout(id);
        this.heard = null;
        resolve(read);
      };
      const id = this.timers.setTimeout(() => done(false), ms);
      this.heard = () => done(true);
    });
  }

  stop(): void {
    this.cache.offref(this.ref);
  }
}

/**
 * Whether Obsidian counts a write of the file under way: from 1.13, its mark, outside its API, is
 * how many there are. Up to 1.12 it is true or false, and may stay true with none.
 */
function counted(file: TFile): boolean {
  const saving: unknown = (file as unknown as { saving?: unknown }).saving;
  return typeof saving === "number" && saving > 0;
}

function parentOf(path: string): string {
  const normal = normalizePath(path);
  const slash = normal.lastIndexOf("/");
  return slash < 0 ? "" : normal.slice(0, slash);
}

/** Links resolved and written as Obsidian does, by its metadata cache. */
export class ObsidianLinks implements LinkResolver {
  constructor(private readonly app: App) {}

  resolve(link: string, from: string): string | null {
    return this.app.metadataCache.getFirstLinkpathDest(link, from)?.path ?? null;
  }

  linkText(path: string, from: string): string {
    const file = this.app.vault.getFileByPath(normalizePath(path));
    if (file === null) return path.endsWith(".md") ? path.slice(0, -3) : path;
    return this.app.metadataCache.fileToLinktext(file, from, true);
  }
}
