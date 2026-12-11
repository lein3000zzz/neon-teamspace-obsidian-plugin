/**
 * The vault's events for what the sync did itself, told apart from the person's: before it
 * moves, makes or trashes a file, the sync says so here, and the event that comes back for it
 * is dropped instead of being taken for the person's.
 */

interface Expected {
  kind: "rename" | "delete" | "create";
  path: string;
  /** For a rename, where to. */
  to?: string;
  /** For a folder renamed: kept for the run, as its files' events come in any order with its own. */
  folder?: boolean;
}

export class OwnOps {
  private expected: Expected[] = [];

  rename(from: string, to: string): void {
    this.expected.push({ kind: "rename", path: from, to });
  }

  /**
   * A folder the sync renames: its own event and each of its files', which come before it or
   * after it, until the run ends.
   */
  renameFolder(from: string, to: string): void {
    this.expected.push({ kind: "rename", path: from, to, folder: true });
  }

  delete(path: string): void {
    this.expected.push({ kind: "delete", path });
  }

  create(path: string): void {
    this.expected.push({ kind: "create", path });
  }

  /**
   * Whether a rename is one the sync made, and uses it up: the file itself, or, for a folder the
   * sync moved, a file in it, which some systems tell of one by one.
   */
  isRename(from: string, to: string): boolean {
    const index = this.expected.findIndex(
      (entry) =>
        entry.kind === "rename" &&
        entry.to !== undefined &&
        (entry.folder === true
          ? within(from, entry.path) && to === `${entry.to}${from.slice(entry.path.length)}`
          : entry.path === from ||
            (from.startsWith(`${entry.path}/`) &&
              to === `${entry.to}${from.slice(entry.path.length)}`)),
    );
    if (index < 0) return false;
    const entry = this.expected[index]!;
    if (entry.folder !== true && entry.path === from) this.expected.splice(index, 1);
    return true;
  }

  /** Forgets the folders renamed, as a run ends: what comes after is the person's. */
  endRun(): void {
    this.expected = this.expected.filter((entry) => entry.folder !== true);
  }

  isDelete(path: string): boolean {
    return this.take((entry) => entry.kind === "delete" && within(path, entry.path), path);
  }

  isCreate(path: string): boolean {
    return this.take((entry) => entry.kind === "create" && entry.path === path, path);
  }

  /** Forgets what no event came for, as before a sync. */
  clear(): void {
    this.expected = [];
  }

  private take(match: (entry: Expected) => boolean, path: string): boolean {
    const index = this.expected.findIndex(match);
    if (index < 0) return false;
    if (this.expected[index]!.path === path) this.expected.splice(index, 1);
    return true;
  }
}

function within(path: string, folder: string): boolean {
  return path === folder || path.startsWith(`${folder}/`);
}
