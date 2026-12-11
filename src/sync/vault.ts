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
 * editor, so the cursor, the selection and folded sections stay where they were.
 */
export interface OpenNote {
  /** The text in the editor now. */
  text(): string;
  /** Makes the changes in one step; each names a range of the text `text()` gives. */
  apply(changes: readonly TextChange[]): void;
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
  /** The note at the path when an editor has it open, or null. */
  openNote(path: string): OpenNote | null;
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
