/**
 * A plugin for the end-to-end tests alone, which saving.e2e.ts turns on. As plugins that keep a
 * note's "updated" property do, it stamps the note's front matter from the vault's 'modify'
 * event, as Obsidian writes the note: its write begins before Obsidian's is done. Up to Obsidian
 * 1.12, two writes of one file that overlap so leave it marked as being written. It stamps the
 * notes a spec names in `paths`, and none of its own writes. test/e2e/run.sh builds it into
 * main.js beside this file.
 */

import { Plugin, TFile } from "obsidian";

import type { StampPlugin } from "../../support/stamp";

export default class Stamp extends Plugin implements StampPlugin {
  paths = new Set<string>();
  stamp = "2026-12-12";
  stamped = 0;
  readonly stamping = new Set<string>();

  override onload(): void {
    this.registerEvent(
      this.app.vault.on("modify", (file) => {
        if (!(file instanceof TFile) || !this.paths.has(file.path)) return;
        if (this.stamping.has(file.path)) return;
        this.stamping.add(file.path);
        this.stamped += 1;
        const stamp = this.stamp;
        void this.app.fileManager
          .processFrontMatter(file, (front: Record<string, unknown>) => {
            front.updated = stamp;
          })
          .finally(() => this.stamping.delete(file.path));
      }),
    );
  }
}
