import type { FolderListing, VaultAdapter } from "../../src/sync/vault";

/** A vault in memory, for the sync engine's tests. Folders exist when something is in them or they were made. */
export class MemoryVault implements VaultAdapter {
  readonly files = new Map<string, string | ArrayBuffer>();
  readonly folders = new Set<string>();
  readonly trashed: string[] = [];

  private parents(path: string): void {
    const parts = path.split("/");
    for (let at = 1; at < parts.length; at += 1) this.folders.add(parts.slice(0, at).join("/"));
  }

  read(path: string): Promise<string | null> {
    const file = this.files.get(path);
    return Promise.resolve(typeof file === "string" ? file : null);
  }

  write(path: string, text: string, expected?: string | null): Promise<boolean> {
    const current = this.files.get(path);
    if (expected !== undefined && (current ?? null) !== expected) return Promise.resolve(false);
    this.parents(path);
    this.files.set(path, text);
    return Promise.resolve(true);
  }

  readBinary(path: string): Promise<ArrayBuffer | null> {
    const file = this.files.get(path);
    return Promise.resolve(file instanceof ArrayBuffer ? file : null);
  }

  writeBinary(path: string, bytes: ArrayBuffer): Promise<void> {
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
    const file = this.files.get(from);
    if (file === undefined) return Promise.reject(new Error(`Nothing to move at ${from}.`));
    this.files.delete(from);
    this.parents(to);
    this.files.set(to, file);
    return Promise.resolve();
  }

  trash(path: string): Promise<void> {
    if (this.files.delete(path)) this.trashed.push(path);
    return Promise.resolve();
  }
}
