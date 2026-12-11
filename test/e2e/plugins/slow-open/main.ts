/**
 * A plugin for the end-to-end tests alone, which lifecycle.e2e.ts turns on for a restart of
 * Obsidian. As Obsidian starts, it holds back each read of one note for a while, so that the
 * editor Obsidian reopens on that note, as it restores its tabs, stays empty that long; on a real
 * start it is for a moment. If asked, it starts a sync of everything the moment that editor
 * exists. Without its settings, which the spec writes at the vault's root, it does nothing.
 * test/e2e/run.sh builds it into main.js beside this file.
 */

import { MarkdownView, Plugin, type Editor, type TFile } from "obsidian";

import {
  SLOW_OPEN_SETTINGS,
  type SlowOpenSeen,
  type SlowOpenSettings,
} from "../../support/slow-open";

/** How long after the plugin loads it holds reads back: while Obsidian starts, and no more. */
const STARTING = 30_000;

/** The Neon plugin, as far as this one starts its syncs. */
interface Neon {
  sync(mode: "sync"): Promise<void>;
}

export default class SlowOpen extends Plugin {
  override async onload(): Promise<void> {
    const { vault, workspace } = this.app;
    if (!(await vault.adapter.exists(SLOW_OPEN_SETTINGS))) return;
    const settings = JSON.parse(await vault.adapter.read(SLOW_OPEN_SETTINGS)) as SlowOpenSettings;
    const seen: SlowOpenSeen = { opened: null, synced: false };
    (window as unknown as { neonSlowOpen: SlowOpenSeen }).neonSlowOpen = seen;

    // An editor reads its note through the vault as it loads it, and so does the Neon plugin.
    const until = Date.now() + STARTING;
    const read = vault.read.bind(vault);
    vault.read = async (file: TFile): Promise<string> => {
      if (file.path === settings.path && Date.now() < until)
        await new Promise((done) => window.setTimeout(done, settings.delay));
      return read(file);
    };
    this.register(() => {
      delete (vault as { read?: unknown }).read;
    });

    const watch = window.setInterval(() => {
      for (const leaf of workspace.getLeavesOfType("markdown")) {
        const view = leaf.view;
        if (!(view instanceof MarkdownView) || view.file?.path !== settings.path) continue;
        const editor = view.editor as Editor | undefined;
        if (editor === undefined) return;
        window.clearInterval(watch);
        seen.opened = editor.getValue();
        if (settings.sync) {
          const neon = (this.app as unknown as { plugins: { plugins: Record<string, Neon> } })
            .plugins.plugins["neon-teamspace"];
          if (neon !== undefined) {
            void neon.sync("sync");
            seen.synced = true;
          }
        }
        return;
      }
    }, 1);
    this.register(() => window.clearInterval(watch));
  }
}
