import { normalizePath, type DataAdapter } from "obsidian";

import type { StateFiles } from "../sync/state";

/**
 * The sync's state files in a folder of the plugin's own, through the vault's adapter: the
 * plugin's folder is in the vault's settings folder, which the Vault API does not reach.
 */
export class PluginFolderFiles implements StateFiles {
  constructor(
    private readonly adapter: DataAdapter,
    private readonly folder: string,
  ) {}

  private path(name: string): string {
    return normalizePath(`${this.folder}/${name}`);
  }

  async read(name: string): Promise<string | null> {
    const path = this.path(name);
    return (await this.adapter.exists(path)) ? this.adapter.read(path) : null;
  }

  async write(name: string, text: string): Promise<void> {
    const folder = normalizePath(this.folder);
    if (!(await this.adapter.exists(folder))) await this.adapter.mkdir(folder);
    await this.adapter.write(this.path(name), text);
  }
}
