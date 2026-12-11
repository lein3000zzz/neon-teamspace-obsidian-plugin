/**
 * A vault on the file system, for the integration test: a folder of notes and files as a vault
 * keeps them, with a trash folder beside it, as Obsidian's "Move to system trash" leaves files.
 */

import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative } from "node:path";

import type { FolderListing, OpenNote, VaultAdapter } from "../../src/sync/vault";

export class FsVault implements VaultAdapter {
  /** The paths sent to the trash, in order. */
  readonly trashed: string[] = [];

  constructor(
    readonly dir: string,
    private readonly trashDir: string,
  ) {
    mkdirSync(dir, { recursive: true });
    mkdirSync(trashDir, { recursive: true });
  }

  private full(path: string): string {
    return join(this.dir, path);
  }

  /** Every file in the vault, by its vault path. */
  allFiles(): string[] {
    const out: string[] = [];
    const visit = (folder: string): void => {
      for (const entry of readdirSync(folder, { withFileTypes: true })) {
        const full = join(folder, entry.name);
        if (entry.isDirectory()) visit(full);
        else out.push(relative(this.dir, full).split("\\").join("/"));
      }
    };
    visit(this.dir);
    return out.sort();
  }

  /** The notes under a folder of the vault. */
  notes(folder = ""): string[] {
    return this.allFiles().filter(
      (path) => path.endsWith(".md") && (folder === "" || path.startsWith(`${folder}/`)),
    );
  }

  text(path: string): string | null {
    const full = this.full(path);
    return existsSync(full) && statSync(full).isFile() ? readFileSync(full, "utf8") : null;
  }

  read(path: string): Promise<string | null> {
    return Promise.resolve(this.text(path));
  }

  write(path: string, text: string, expected?: string | null): Promise<boolean> {
    if (expected !== undefined && this.text(path) !== expected) return Promise.resolve(false);
    mkdirSync(dirname(this.full(path)), { recursive: true });
    writeFileSync(this.full(path), text);
    return Promise.resolve(true);
  }

  readBinary(path: string): Promise<ArrayBuffer | null> {
    const full = this.full(path);
    if (!existsSync(full) || !statSync(full).isFile()) return Promise.resolve(null);
    const bytes = readFileSync(full);
    return Promise.resolve(
      bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    );
  }

  stat(path: string): Promise<{ size: number; mtime: number } | null> {
    const full = this.full(path);
    if (!existsSync(full) || !statSync(full).isFile()) return Promise.resolve(null);
    const stat = statSync(full);
    return Promise.resolve({ size: stat.size, mtime: stat.mtimeMs });
  }

  writeBinary(path: string, bytes: ArrayBuffer): Promise<void> {
    mkdirSync(dirname(this.full(path)), { recursive: true });
    writeFileSync(this.full(path), new Uint8Array(bytes));
    return Promise.resolve();
  }

  exists(path: string): Promise<boolean> {
    return Promise.resolve(existsSync(this.full(path)));
  }

  list(folder: string): Promise<FolderListing | null> {
    const full = this.full(folder);
    if (!existsSync(full) || !statSync(full).isDirectory()) return Promise.resolve(null);
    const listing: FolderListing = { files: [], folders: [] };
    for (const entry of readdirSync(full, { withFileTypes: true })) {
      const path = folder === "" ? entry.name : `${folder}/${entry.name}`;
      if (entry.isDirectory()) listing.folders.push(path);
      else listing.files.push(path);
    }
    return Promise.resolve(listing);
  }

  createFolder(path: string): Promise<void> {
    mkdirSync(this.full(path), { recursive: true });
    return Promise.resolve();
  }

  rename(from: string, to: string): Promise<void> {
    if (existsSync(this.full(to)) && from.toLowerCase() !== to.toLowerCase()) {
      return Promise.reject(new Error(`Something is at ${to} already.`));
    }
    mkdirSync(dirname(this.full(to)), { recursive: true });
    renameSync(this.full(from), this.full(to));
    return Promise.resolve();
  }

  trash(path: string): Promise<void> {
    const full = this.full(path);
    if (!existsSync(full)) return Promise.resolve();
    const target = join(this.trashDir, `${this.trashed.length}-${path.split("/").join("__")}`);
    renameSync(full, target);
    this.trashed.push(path);
    return Promise.resolve();
  }

  openNote(): OpenNote | null {
    return null;
  }

  /** Removes the vault and its trash. */
  dispose(): void {
    rmSync(this.dir, { recursive: true, force: true });
    rmSync(this.trashDir, { recursive: true, force: true });
  }
}
