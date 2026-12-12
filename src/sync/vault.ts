/**
 * The vault as the sync engine sees it: notes and attachments by path, written so that the
 * plugin's own writes can be told from the person's. In Obsidian it goes through the Vault and
 * FileManager APIs, and a note open in an editor through the Editor API; the tests use a vault
 * in memory and one on the file system.
 */

export interface FolderListing {
  files: string[];
  folders: string[];
}

/** A change to a text: the characters from `from` to `to` replaced by `text`. */
export interface TextChange {
  from: number;
  to: number;
  text: string;
}

/**
 * A note open in an editor. Its text is the editor's, saved or not, and changes go through the
 * editor, so the cursor, the selection and folded sections stay where they were. An editor that
 * has not loaded the note yet holds none of it: as Obsidian opens a note in a tab, or reopens its
 * tabs as it starts, the tab is on the note a moment before it has read it, its editor empty or
 * still holding the note it showed before. Nor does an editor Obsidian emptied to leave the note,
 * whose write failed, which leaves the tab on the note, empty. Its text is then not the note's,
 * and nothing goes through it: `editorText` tells.
 */
export interface OpenNote {
  /** The text in the editor now, or null while it holds none of the note's. */
  text(): string | null;
  /**
   * The text the editor last read from the note's file or wrote to it, or null before it has
   * read it. While it is what the file has, the editor holds the note.
   */
  saved(): string | null;
  /**
   * Whether the editor is writing a text to a file now. Not which: a tab that moves to another
   * note while a save is under way is on that note at once before Obsidian 1.15, still writing
   * the note it left, whose text its editor holds. And what goes into an editor as it saves may
   * never reach the file: Obsidian empties the editor once the write is done, as its tab moves
   * on. The note is left alone meanwhile: `busy` tells.
   */
  saving(): boolean;
  /**
   * Makes the changes in one step; each names a range of the text `text()` gives. False, with
   * nothing changed, when the editor holds none of the note's text.
   */
  apply(changes: readonly TextChange[]): boolean;
}

export interface VaultAdapter {
  /** A note's text, or null when no file is at the path. */
  read(path: string): Promise<string | null>;
  /**
   * Writes a note, creating it and its folders if needed. `expected`, when given, is the text
   * the caller last read: if the file changed since, nothing is written and false is returned.
   */
  write(path: string, text: string, expected?: string | null): Promise<boolean>;
  readBinary(path: string): Promise<ArrayBuffer | null>;
  /**
   * A file's size in bytes and when it last changed, without reading it, or null when no file
   * is at the path.
   */
  stat(path: string): Promise<{ size: number; mtime: number } | null>;
  writeBinary(path: string, bytes: ArrayBuffer): Promise<void>;
  exists(path: string): Promise<boolean>;
  /** The files and folders right inside a folder, or null when it does not exist. */
  list(folder: string): Promise<FolderListing | null>;
  createFolder(path: string): Promise<void>;
  /** Moves a file or folder; links to it are not rewritten, as the server's text has them. */
  rename(from: string, to: string): Promise<void>;
  /** Moves a file or folder to the trash the person chose in Obsidian's settings. */
  trash(path: string): Promise<void>;
  /**
   * The note at the path when an editor has it open to edit, or null: a note in no editor, or
   * shown to read alone, is all in its file.
   */
  openNote(path: string): OpenNote | null;
  /**
   * Whether the vault is writing the file at the path now, as Obsidian does as it saves a note,
   * its tab open or closed: what the file has is about to change. Absent in a vault whose writes
   * are done once they return.
   */
  writing?(path: string): boolean;
  /**
   * Waits until no write of the file at the path that Obsidian began can still come after a
   * write made now: Obsidian saves the note of a tab closed while the vault was busy only once
   * the vault is done with what it had, without telling of it before, and a write made meanwhile
   * would go first, and be lost under the save. True then, and `writing` tells of every write
   * under way; false when the vault stayed too busy to tell. The sync waits for it before it
   * writes into an existing file, then looks at `writing` and writes, awaiting nothing between.
   * Absent in a vault whose writes go in the order they are made.
   */
  settle?(path: string): Promise<boolean>;
  /**
   * Whether the vault cannot tell if it is writing the file at the path: it marks the file as
   * being written while it has nothing to do. Absent in a vault that always can.
   */
  unsure?(path: string): Promise<boolean>;
  /**
   * The notes whose links name the file at a path now, as the vault resolves them; absent in
   * a vault that keeps no links.
   */
  linkersOf?(path: string): string[];
  /**
   * Rewrites the links in the note `source` that named the file moved from `from`, and name
   * nothing now, to name it at `to`, as the vault writes links.
   */
  relink?(source: string, from: string, to: string): Promise<void>;
}

/**
 * The text of a note open in an editor, saved or not; or null while the editor holds none of
 * it, when the file's text is the note's, and nothing is to be written through the editor, nor
 * into the file under it. The editor holds the note once what it last read from the file, or
 * wrote to it, is what the file has: before, it may be empty, or hold the note it showed before,
 * and a file changed since is one it has not read yet. Once it holds the note, its text is the
 * note's, however it differs from the file's until Obsidian saves it: typed in, written through
 * by the sync, or emptied. A note that is `busy` is read neither way.
 */
export async function editorText(
  vault: VaultAdapter,
  path: string,
  open: OpenNote,
): Promise<string | null> {
  const file = await vault.read(path);
  const text = open.text();
  const saved = open.saved();
  if (text === null || file === null || saved === null) return null;
  return saved === file ? text : null;
}

/**
 * Whether Obsidian is writing a note now: the editor open on it is saving, or the vault is
 * writing its file, as when a tab closed, or moved to another note, a moment after the sync
 * wrote into its editor. Neither the editor's text nor the file's is surely the note's then: the
 * editor may hold another note's text, which it is writing to that note's file, and the file is
 * about to change. Nothing of the note is taken or sent, and nothing is written into it, through
 * its editor or into its file, until the write is done: the note waits for the next sync.
 */
export function busy(vault: VaultAdapter, path: string, open: OpenNote | null): boolean {
  return open?.saving() === true || vault.writing?.(path) === true;
}

/** Whether a folder is missing or holds nothing at all, as a root folder must at first connect. */
export async function isEmptyFolder(vault: VaultAdapter, path: string): Promise<boolean> {
  const listing = await vault.list(path);
  return listing === null || (listing.files.length === 0 && listing.folders.length === 0);
}

/** Every file and folder under a folder, at any depth; nothing when it does not exist. */
export async function walk(
  vault: VaultAdapter,
  folder: string,
): Promise<{ files: string[]; folders: string[] }> {
  const files: string[] = [];
  const folders: string[] = [];
  const queue = [folder];
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    const listing = await vault.list(next);
    if (listing === null) continue;
    files.push(...listing.files);
    folders.push(...listing.folders);
    queue.push(...listing.folders);
  }
  return { files, folders };
}
