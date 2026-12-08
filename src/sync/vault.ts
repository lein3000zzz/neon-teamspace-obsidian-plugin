/**
 * The vault as the sync engine sees it: notes and attachments by path, written so that the
 * plugin's own writes can be told from the person's. In Obsidian it goes through the Vault and
 * FileManager APIs; the tests use a vault in memory.
 */

export interface FolderListing {
  files: string[];
  folders: string[];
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
  writeBinary(path: string, bytes: ArrayBuffer): Promise<void>;
  exists(path: string): Promise<boolean>;
  /** The files and folders right inside a folder, or null when it does not exist. */
  list(folder: string): Promise<FolderListing | null>;
  createFolder(path: string): Promise<void>;
  /** Moves a file or folder; links to it are not rewritten, as the server's text has them. */
  rename(from: string, to: string): Promise<void>;
  /** Moves a file or folder to the trash the person chose in Obsidian's settings. */
  trash(path: string): Promise<void>;
}

/** Whether a folder is missing or holds nothing at all, as a root folder must at first connect. */
export async function isEmptyFolder(vault: VaultAdapter, path: string): Promise<boolean> {
  const listing = await vault.list(path);
  return listing === null || (listing.files.length === 0 && listing.folders.length === 0);
}
