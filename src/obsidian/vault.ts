import { MarkdownView, TFile, TFolder, normalizePath, type App } from "obsidian";

import type { LinkResolver } from "../sync/links";
import type { FolderListing, OpenNote, TextChange, VaultAdapter } from "../sync/vault";

/** The vault through Obsidian's Vault and FileManager APIs, and open notes through their editors. */
export class ObsidianVault implements VaultAdapter {
  constructor(private readonly app: App) {}

  private file(path: string): TFile | null {
    return this.app.vault.getFileByPath(normalizePath(path));
  }

  async read(path: string): Promise<string | null> {
    const file = this.file(path);
    return file === null ? null : this.app.vault.read(file);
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

  openNote(path: string): OpenNote | null {
    const normal = normalizePath(path);
    for (const leaf of this.app.workspace.getLeavesOfType("markdown")) {
      const view = leaf.view;
      if (!(view instanceof MarkdownView) || view.file?.path !== normal) continue;
      const editor = view.editor;
      return {
        text: () => editor.getValue(),
        apply: (changes: readonly TextChange[]) => {
          if (changes.length === 0) return;
          // One transaction: its changes all name places in the text as it was before them.
          editor.transaction({
            changes: changes.map((change) => ({
              from: editor.offsetToPos(change.from),
              to: editor.offsetToPos(change.to),
              text: change.text,
            })),
          });
        },
      };
    }
    return null;
  }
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
