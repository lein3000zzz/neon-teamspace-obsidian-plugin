import { PathLinks, matchLink } from "../../src/sync/links";
import { applyChanges } from "../../src/sync/text-diff";
import type { FolderListing, OpenNote, TextChange, VaultAdapter } from "../../src/sync/vault";

/** A note open in the memory vault's editor, whose text is unsaved until `save`. */
export class MemoryEditor implements OpenNote {
  /** Each set of changes applied through the editor, as the sync made them. */
  readonly applied: TextChange[][] = [];
  /** Whether it tells that it has not loaded the note yet, as Obsidian's may as it starts. */
  loading = false;
  /** The text it last read from the file or wrote to it. */
  stored: string;
  /** Whether it is writing `stored` to the file, between `beginSave` and `endSave`. */
  writing = false;

  constructor(
    private readonly vault: MemoryVault,
    readonly path: string,
    public buffer: string,
    stored = buffer,
  ) {
    this.stored = stored;
  }

  text(): string | null {
    return this.loading ? null : this.buffer;
  }

  saved(): string | null {
    return this.loading ? null : this.stored;
  }

  saving(): boolean {
    return !this.loading && this.writing;
  }

  apply(changes: readonly TextChange[]): boolean {
    if (this.loading) return false;
    this.applied.push([...changes]);
    this.buffer = applyChanges(this.buffer, changes);
    return true;
  }

  /** The person types: the editor's text changes, the file not yet. */
  type(text: string): void {
    this.buffer = text;
  }

  /** The editor saves its text to the file, as Obsidian does 2 s after its last change. */
  save(): void {
    this.beginSave();
    this.endSave();
  }

  /** The editor starts saving: as Obsidian's, it takes its text as written, the file not yet. */
  beginSave(): void {
    this.stored = this.buffer;
    this.writing = true;
    this.vault.underway.set(this.path, this.stored);
  }

  /** The file has the text the editor saves. */
  endSave(): void {
    this.vault.land(this.path);
    this.writing = false;
  }
}

/**
 * A vault in memory, for the sync engine's tests. Folders exist when something is in them or
 * they were made. Notes may be opened in an editor, and every write and move is counted.
 */
export class MemoryVault implements VaultAdapter {
  readonly files = new Map<string, string | ArrayBuffer>();
  readonly folders = new Set<string>();
  readonly trashed: string[] = [];
  readonly editors = new Map<string, MemoryEditor>();
  /** The paths written through `write`, in order. */
  readonly writes: string[] = [];
  /** Called before each write and move, to make one fail as a crash would. */
  beforeChange: ((what: string, path: string) => void) | null = null;
  /** The writes under way, as Obsidian's of a note it saves: the text each leaves in its file. */
  readonly underway = new Map<string, string>();

  private parents(path: string): void {
    const parts = path.split("/");
    for (let at = 1; at < parts.length; at += 1) this.folders.add(parts.slice(0, at).join("/"));
  }

  /** Opens a note in an editor, with the file's text. */
  open(path: string): MemoryEditor {
    const text = this.files.get(path);
    const editor = new MemoryEditor(this, path, typeof text === "string" ? text : "");
    this.editors.set(path, editor);
    return editor;
  }

  close(path: string): void {
    this.editors.get(path)?.save();
    this.editors.delete(path);
  }

  /**
   * Closes the editor open on a note as Obsidian closes a tab: the tab leaves the workspace, and
   * the note's write is under way until `land`.
   */
  closeSaving(path: string): void {
    this.editors.get(path)?.beginSave();
    this.editors.delete(path);
  }

  /**
   * The saves that wait for the vault to be done with what it had before they mark their note and
   * write it, as Obsidian's of a tab closed while its vault is busy: the text each leaves in its
   * file once the vault is free.
   */
  readonly queued = new Map<string, string>();
  /** Whether the vault stays busy, too long for a write to wait for it. */
  crowded = false;

  /**
   * Closes the editor open on a note as Obsidian closes a tab while the vault is busy: the tab
   * leaves the workspace, and its save waits for the vault, telling nothing of itself, until
   * `free`, or a write that waits for the vault.
   */
  closeQueued(path: string): void {
    const editor = this.editors.get(path);
    if (editor !== undefined) this.queued.set(path, editor.buffer);
    this.editors.delete(path);
  }

  /** The vault is done with what it had: the saves waiting for it write their notes. */
  free(): void {
    for (const [path, text] of this.queued) this.files.set(path, text);
    this.queued.clear();
  }

  /** How many times a write waited for the vault. */
  settles = 0;

  settle(): Promise<boolean> {
    this.settles += 1;
    if (this.crowded) return Promise.resolve(false);
    this.free();
    return Promise.resolve(true);
  }

  /**
   * The notes the vault marks as being written with no write under way that it can see, as
   * Obsidian 1.12 and earlier may leave a note after two writes of it at once.
   */
  readonly marked = new Set<string>();

  writing(path: string): boolean {
    return this.underway.has(path) || this.marked.has(path);
  }

  unsure(path: string): Promise<boolean> {
    return Promise.resolve(this.marked.has(path) && !this.underway.has(path));
  }

  /** The write under way of a note is done: its file has the text. */
  land(path: string): void {
    const text = this.underway.get(path);
    if (text === undefined) return;
    this.files.set(path, text);
    this.underway.delete(path);
  }

  text(path: string): string | null {
    const file = this.files.get(path);
    return typeof file === "string" ? file : null;
  }

  /** Every note's path under a folder, sorted. */
  notes(folder = ""): string[] {
    return [...this.files.keys()]
      .filter((path) => path.endsWith(".md") && (folder === "" || path.startsWith(`${folder}/`)))
      .sort();
  }

  /** The notes read through `read`, in order. */
  readonly reads: string[] = [];

  read(path: string): Promise<string | null> {
    this.reads.push(path);
    return Promise.resolve(this.text(path));
  }

  write(path: string, text: string, expected?: string | null): Promise<boolean> {
    this.beforeChange?.("write", path);
    const current = this.files.get(path);
    if (expected !== undefined && (current ?? null) !== expected) return Promise.resolve(false);
    this.parents(path);
    this.files.set(path, text);
    this.writes.push(path);
    return Promise.resolve(true);
  }

  readBinary(path: string): Promise<ArrayBuffer | null> {
    this.binaryReads.push(path);
    const file = this.files.get(path);
    return Promise.resolve(file instanceof ArrayBuffer ? file : null);
  }

  /** The paths whose bytes were read, in order. */
  readonly binaryReads: string[] = [];

  /** When each file last changed, by a counter: a change gives it a new one. */
  private readonly changed = new Map<string, number>();
  private clock = 0;
  /** The time now, which a file changed takes as its time, never the same as another's. */
  now: () => number = () => 0;

  private touch(path: string): void {
    this.clock = Math.max(this.clock + 1, this.now());
    this.changed.set(path, this.clock);
  }

  /** A file put back from a backup, which keeps the time it had then. */
  restore(path: string, text: string, mtime: number): void {
    this.parents(path);
    this.files.set(path, text);
    this.known.set(path, text);
    this.changed.set(path, mtime);
  }

  stat(path: string): Promise<{ size: number; mtime: number } | null> {
    const file = this.files.get(path);
    if (file === undefined) return Promise.resolve(null);
    // A file set without the vault, as a test does, counts as changed: its text is compared.
    const size =
      typeof file === "string" ? new TextEncoder().encode(file).byteLength : file.byteLength;
    const mtime = this.changed.get(path);
    if (mtime === undefined || this.known.get(path) !== file) {
      this.touch(path);
      this.known.set(path, file);
    }
    return Promise.resolve({ size, mtime: this.changed.get(path)! });
  }

  /** The content each file had when its time was last given, to tell a change made directly. */
  private readonly known = new Map<string, string | ArrayBuffer>();

  writeBinary(path: string, bytes: ArrayBuffer): Promise<void> {
    this.beforeChange?.("write", path);
    this.parents(path);
    this.files.set(path, bytes);
    return Promise.resolve();
  }

  exists(path: string): Promise<boolean> {
    return Promise.resolve(this.files.has(path) || this.folders.has(path));
  }

  list(folder: string): Promise<FolderListing | null> {
    const prefix = folder === "" ? "" : `${folder}/`;
    if (folder !== "" && !this.folders.has(folder)) return Promise.resolve(null);
    const direct = (path: string): boolean =>
      path.startsWith(prefix) && !path.slice(prefix.length).includes("/");
    return Promise.resolve({
      files: [...this.files.keys()].filter(direct),
      folders: [...this.folders].filter(direct),
    });
  }

  createFolder(path: string): Promise<void> {
    this.parents(`${path}/x`);
    return Promise.resolve();
  }

  rename(from: string, to: string): Promise<void> {
    this.beforeChange?.("rename", from);
    if (this.files.has(to) || (this.folders.has(to) && from.toLowerCase() !== to.toLowerCase())) {
      return Promise.reject(new Error(`Something is at ${to} already.`));
    }
    const file = this.files.get(from);
    if (file !== undefined) {
      this.files.delete(from);
      this.parents(to);
      this.files.set(to, file);
      const editor = this.editors.get(from);
      if (editor !== undefined) {
        this.editors.delete(from);
        this.editors.set(to, new MemoryEditor(this, to, editor.buffer, editor.stored));
      }
      return Promise.resolve();
    }
    if (!this.folders.has(from)) return Promise.reject(new Error(`Nothing to move at ${from}.`));
    for (const [path, value] of [...this.files]) {
      if (!path.startsWith(`${from}/`)) continue;
      this.files.delete(path);
      const moved = `${to}${path.slice(from.length)}`;
      this.parents(moved);
      this.files.set(moved, value);
    }
    for (const folder of [...this.folders]) {
      if (folder === from || folder.startsWith(`${from}/`)) {
        this.folders.delete(folder);
        this.folders.add(`${to}${folder.slice(from.length)}`);
      }
    }
    this.parents(`${to}/x`);
    return Promise.resolve();
  }

  trash(path: string): Promise<void> {
    this.beforeChange?.("trash", path);
    if (this.files.delete(path)) {
      this.trashed.push(path);
      this.editors.delete(path);
    } else if (this.folders.has(path)) {
      for (const file of [...this.files.keys()]) {
        if (file.startsWith(`${path}/`)) {
          this.files.delete(file);
          this.trashed.push(file);
        }
      }
      for (const folder of [...this.folders]) {
        if (folder === path || folder.startsWith(`${path}/`)) this.folders.delete(folder);
      }
      this.trashed.push(path);
    }
    return Promise.resolve();
  }

  openNote(path: string): OpenNote | null {
    return this.editors.get(path) ?? null;
  }

  /** The person deletes a note. */
  remove(path: string): void {
    this.files.delete(path);
  }

  /** The wikilinks of a note, as Obsidian reads them: their paths, without heading or alias. */
  private static readonly WIKILINK = /(!?)\[\[([^\]|#]*)(#[^\]|]*)?(\|[^\]]*)?\]\]/g;

  linkersOf(path: string): string[] {
    const files = [...this.files.keys()];
    return this.notes().filter((source) =>
      [...(this.text(source) ?? "").matchAll(MemoryVault.WIKILINK)].some(
        (match) => matchLink(match[2]!, files) === path,
      ),
    );
  }

  /** The links rewritten, as `source from to`. */
  readonly relinked: string[] = [];

  relink(source: string, from: string, to: string): Promise<void> {
    this.relinked.push(`${source} ${from} ${to}`);
    const text = this.text(source);
    if (text === null) return Promise.resolve();
    const files = [...this.files.keys()];
    const links = new PathLinks(() => files);
    this.files.set(
      source,
      text.replace(
        MemoryVault.WIKILINK,
        (whole, bang: string, link: string, sub?: string, alias?: string) =>
          matchLink(link, files) === null && matchLink(link, [from]) !== null
            ? `${bang}[[${links.linkText(to)}${sub ?? ""}${alias ?? ""}]]`
            : whole,
      ),
    );
    return Promise.resolve();
  }
}
