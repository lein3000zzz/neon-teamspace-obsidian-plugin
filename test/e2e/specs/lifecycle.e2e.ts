/**
 * What the plugin keeps between runs: its state files in the plugin's folder and its base texts
 * in IndexedDB, through turning the plugin off and on and restarting Obsidian, and the conflicts
 * it lists; a sync that is running as the plugin unloads, which must change nothing after; and a
 * note in an editor that has not read it yet, which is not the editor's text: reopened as
 * Obsidian restarts, the editor is empty, and opened in a tab that showed another note, it still
 * holds that note's text.
 */

import assert from "node:assert/strict";

import { browser } from "@wdio/globals";
import { after, before, describe, it } from "mocha";

import { edit, seed, text, type Seed } from "../support/neon";
import {
  PLUGIN,
  connect,
  editorText,
  finished,
  lastOutcome,
  localChanges,
  openNote,
  openPanel,
  panelRows,
  pluginLoaded,
  startSync,
  sync,
  until,
  write,
} from "../support/obsidian";
import { NeonProxy, route } from "../support/proxy";
import {
  SLOW_OPEN,
  SLOW_OPEN_SETTINGS,
  type SlowOpenSeen,
  type SlowOpenSettings,
} from "../support/slow-open";

/** What the plugin keeps on this device: its id, its state files, and its base texts' keys. */
interface Kept {
  device: string;
  lastSync: number | null;
  stateFiles: Record<string, string>;
  bases: string[];
}

async function kept(known?: string): Promise<Kept> {
  return await browser.executeObsidian(
    async ({ app, plugins }, id, known): Promise<Kept> => {
      // Read without the plugin, too, once it is turned off.
      const plugin = plugins.neonTeamspace as typeof plugins.neonTeamspace | undefined;
      const device = known ?? plugin!.store.device.id;
      const folder = `${app.vault.configDir}/plugins/${id}/sync`;
      const stateFiles: Record<string, string> = {};
      if (await app.vault.adapter.exists(folder)) {
        for (const file of (await app.vault.adapter.list(folder)).files)
          stateFiles[file.slice(folder.length + 1)] = await app.vault.adapter.read(file);
      }
      const bases = await new Promise<string[]>((resolve, reject) => {
        const request = indexedDB.open(`neon-teamspace-bases-${device}`);
        request.onerror = () => reject(request.error ?? new Error("IndexedDB refused."));
        request.onsuccess = () => {
          const db = request.result;
          if (!db.objectStoreNames.contains("bases")) {
            db.close();
            resolve([]);
            return;
          }
          const keys = db.transaction("bases", "readonly").objectStore("bases").getAllKeys();
          keys.onsuccess = () => {
            db.close();
            resolve(keys.result.map((key) => JSON.stringify(key)).sort());
          };
          keys.onerror = () => reject(keys.error ?? new Error("IndexedDB refused."));
        };
      });
      return { device, lastSync: plugin?.engine?.lastSync ?? null, stateFiles, bases };
    },
    PLUGIN,
    known,
  );
}

/** A file's text, read from the disk, as the vault's own reads may be held back. */
async function fileText(path: string): Promise<string> {
  return await browser.executeObsidian(({ app }, path) => app.vault.adapter.read(path), path);
}

/** How long the editor Obsidian reopens on a note stays empty, in milliseconds. */
const HELD = 5_000;

/**
 * Restarts Obsidian as the person left it, with the Neon panel open and the note at `path` open
 * in the editor. As it starts, the plugin slow-open holds back the editor's read of the note, so
 * that the editor is empty for HELD milliseconds; with `sync`, it starts a sync as soon as the
 * editor exists. What it saw.
 */
async function restartWithNoteOpen(path: string, sync: boolean): Promise<SlowOpenSeen> {
  await openNote(path);
  await openPanel();
  const settings: SlowOpenSettings = { path, delay: HELD, sync };
  await browser.executeObsidian(
    async ({ app }, file, settings) => {
      await app.vault.adapter.write(file, JSON.stringify(settings));
      // The layout Obsidian reopens, as it keeps it when it quits.
      const save = app.workspace.requestSaveLayout;
      save();
      await save.run();
    },
    SLOW_OPEN_SETTINGS,
    settings,
  );
  await browser.reloadObsidian({ plugins: [PLUGIN, SLOW_OPEN] });
  await pluginLoaded();
  const seen = await browser.execute(
    () => (window as unknown as { neonSlowOpen?: SlowOpenSeen }).neonSlowOpen ?? null,
  );
  await browser.executeObsidian(
    async ({ app }, file) => app.vault.adapter.remove(file),
    SLOW_OPEN_SETTINGS,
  );
  if (seen === null) throw new Error("The plugin slow-open did not run.");
  return seen;
}

/** The conflicts the panel lists: each one's kind, note and copy. */
async function conflictsListed(): Promise<string[]> {
  return await browser.executeObsidian(({ plugins }) =>
    (plugins.neonTeamspace.ui?.state.conflicts ?? []).map(
      (conflict) =>
        `${conflict.kind} ${conflict.path} ${conflict.kind === "copy" ? (conflict.copy ?? "") : ""}`,
    ),
  );
}

/** The requests sent since the `since`th, that change something in Neon. */
function sent(proxy: NeonProxy, since: number): string[] {
  return proxy.seen.slice(since).filter((request) => !request.startsWith("GET "));
}

/** Every file under the root folder, with its text. */
async function vaultTexts(root: string): Promise<Record<string, string>> {
  return await browser.executeObsidian(async ({ app }, root): Promise<Record<string, string>> => {
    const texts: Record<string, string> = {};
    for (const file of app.vault.getFiles())
      if (file.path.startsWith(`${root}/`)) texts[file.path] = await app.vault.cachedRead(file);
    return texts;
  }, root);
}

describe("the plugin's state, kept between runs", function () {
  let neon: Seed;
  let proxy: NeonProxy;
  let first: Kept;

  before(async function () {
    neon = await seed();
    proxy = await NeonProxy.start();
    await connect(proxy.url, neon.bea.token, [neon.workspace]);
    const outcome = await sync();
    assert.deepEqual(outcome.errors, []);
  });

  after(async function () {
    await proxy.close();
  });

  it("keeps its state files in the plugin's folder and its base texts in IndexedDB", async function () {
    first = await kept();
    const names = Object.keys(first.stateFiles);
    assert.ok(
      names.some((name) => name.startsWith(first.device)),
      `No state file for device ${first.device}: ${JSON.stringify(names)}`,
    );
    assert.ok(first.lastSync !== null);
    assert.equal(first.bases.length, neon.plan.notes, JSON.stringify(first.bases));
  });

  it("keeps them through turning the plugin off and on", async function () {
    await browser.executeObsidian(async ({ app }, id) => {
      const plugins = (
        app as unknown as {
          plugins: {
            disablePlugin(id: string): Promise<void>;
            enablePlugin(id: string): Promise<void>;
          };
        }
      ).plugins;
      await plugins.disablePlugin(id);
      await plugins.enablePlugin(id);
    }, PLUGIN);
    await pluginLoaded();
    const again = await kept();
    assert.deepEqual(again, first);
    const outcome = await sync();
    assert.deepEqual(
      [outcome.errors, outcome.pulled, outcome.pushed, outcome.conflicts],
      [[], [], [], []],
    );
  });

  it("keeps them through restarting Obsidian", async function () {
    const before = await kept();
    await browser.reloadObsidian();
    await pluginLoaded();
    const again = await kept();
    assert.equal(again.device, before.device);
    assert.equal(again.lastSync, before.lastSync);
    assert.deepEqual(again.bases, before.bases);
    assert.deepEqual(Object.keys(again.stateFiles).sort(), Object.keys(before.stateFiles).sort());
    const outcome = await sync();
    assert.deepEqual(
      [outcome.errors, outcome.pulled, outcome.pushed, outcome.conflicts],
      [[], [], [], []],
    );
  });

  it("changes nothing after unloading in the middle of a sync", async function () {
    await edit(neon.mate, neon.pages.handbook, "How the team works.", "How the team works now.");
    await edit(neon.mate, neon.pages.q1, "Quarter one.", "Quarter one, planned.");
    const late = proxy.hold(route("GET", /\/api\/v1\/pages\/[^/]+\/markdown/));
    await startSync("sync");
    await until(async () => late.count() > 0, "The sync did not read a page.");
    const keptBefore = await kept();
    const textsBefore = await vaultTexts(neon.paths.root);
    await browser.executeObsidian(async ({ app }, id) => {
      await (
        app as unknown as { plugins: { disablePlugin(id: string): Promise<void> } }
      ).plugins.disablePlugin(id);
    }, PLUGIN);
    late.release();
    await browser.pause(3000);
    const keptAfter = await kept(keptBefore.device);
    assert.deepEqual(
      await vaultTexts(neon.paths.root),
      textsBefore,
      "The vault changed after the plugin unloaded.",
    );
    assert.deepEqual(
      keptAfter.stateFiles,
      keptBefore.stateFiles,
      "The state changed after the plugin unloaded.",
    );
    assert.deepEqual(
      keptAfter.bases,
      keptBefore.bases,
      "The base texts changed after the plugin unloaded.",
    );
    assert.equal(keptAfter.lastSync, null, "The plugin is still loaded.");

    await browser.executeObsidian(async ({ app }, id) => {
      await (
        app as unknown as { plugins: { enablePlugin(id: string): Promise<void> } }
      ).plugins.enablePlugin(id);
    }, PLUGIN);
    await pluginLoaded();
    const outcome = await sync();
    assert.deepEqual([outcome.errors, outcome.conflicts, outcome.pushed], [[], [], []]);
    assert.deepEqual(
      outcome.pulled.map((change) => change.path).sort(),
      [neon.paths.handbook, neon.paths.q1].sort(),
    );
    await finished();
  });

  it("lists no change for a note an editor reopens as Obsidian restarts", async function () {
    const path = neon.paths.handbook;
    const note = await fileText(path);
    const page = await text(neon.mate, neon.pages.handbook);
    const since = proxy.seen.length;
    const seen = await restartWithNoteOpen(path, false);
    await until(
      () => browser.executeObsidian(({ plugins }) => plugins.neonTeamspace.ui?.state.local != null),
      "The panel did not look at the vault.",
    );
    await until(
      async () => (await editorText(path)) === note,
      "The editor did not show the note.",
      HELD * 3,
    );
    assert.deepEqual(
      {
        opened: seen.opened,
        panel: await panelRows("local"),
        local: (await localChanges()).changes,
        sent: sent(proxy, since),
        note: await fileText(path),
        page: await text(neon.mate, neon.pages.handbook),
      },
      { opened: "", panel: [], local: [], sent: [], note, page },
    );
  });

  it("sends nothing from a sync started before a reopened editor shows its note", async function () {
    const path = neon.paths.handbook;
    const note = await fileText(path);
    const page = await text(neon.mate, neon.pages.handbook);
    const since = proxy.seen.length;
    const seen = await restartWithNoteOpen(path, true);
    const outcome = await finished();
    await until(
      async () => ((await editorText(path)) ?? "") !== "",
      "The editor did not show the note.",
      HELD * 3,
    );
    assert.deepEqual(
      {
        opened: seen.opened,
        synced: seen.synced,
        errors: outcome.errors,
        pushed: outcome.pushed,
        sent: sent(proxy, since),
        note: await fileText(path),
        page: await text(neon.mate, neon.pages.handbook),
        local: (await localChanges()).changes,
      },
      { opened: "", synced: true, errors: [], pushed: [], sent: [], note, page, local: [] },
    );
  });

  it("takes no other note's text for a note a tab opens in place of another", async function () {
    // Handbook is the note a look or a sync takes in first, before it reads any other file.
    const from = neon.paths.q1;
    const path = neon.paths.handbook;
    const before = await fileText(from);
    const note = await fileText(path);
    const page = await text(neon.mate, neon.pages.handbook);
    await openNote(from);
    await until(
      async () => (await editorText(from)) === before,
      "The editor did not show the note.",
    );
    const since = proxy.seen.length;
    // The tab on one note opens another, whose reads are held back for a while, as a slow disk
    // would hold them: the vault is looked at and synced meanwhile.
    const seen = await browser.executeObsidian(
      async ({ app, obsidian, plugins }, from, path, delay) => {
        const vault = app.vault;
        const read = vault.read.bind(vault);
        const until = Date.now() + delay;
        vault.read = async (file) => {
          const left = until - Date.now();
          if (file.path === path && left > 0)
            await new Promise((done) => window.setTimeout(done, left));
          return read(file);
        };
        try {
          const leaf = app.workspace
            .getLeavesOfType("markdown")
            .find(
              (each) => each.view instanceof obsidian.MarkdownView && each.view.file?.path === from,
            );
          if (leaf === undefined) throw new Error(`No editor open on ${from}.`);
          const opening = leaf.openFile(vault.getFileByPath(path)!);
          let shown: string | null = null;
          for (let tries = 0; shown === null && tries < 2000; tries += 1) {
            const view = leaf.view;
            if (view instanceof obsidian.MarkdownView && view.file?.path === path)
              shown = view.editor.getValue();
            else await new Promise((done) => window.setTimeout(done, 1));
          }
          const neon = plugins.neonTeamspace;
          const [local] = await Promise.all([neon.engine!.localChanges(), neon.sync("sync")]);
          await opening;
          return { shown, local: local.changes.map((change) => change.path) };
        } finally {
          delete (vault as { read?: unknown }).read;
        }
      },
      from,
      path,
      HELD,
    );
    const outcome = await lastOutcome();
    assert.deepEqual(
      {
        shown: seen.shown,
        local: seen.local,
        errors: outcome.errors,
        pushed: outcome.pushed,
        sent: sent(proxy, since),
        note: await fileText(path),
        page: await text(neon.mate, neon.pages.handbook),
      },
      { shown: before, local: [], errors: [], pushed: [], sent: [], note, page },
    );
  });

  it("lists the conflicts it kept after restarting Obsidian", async function () {
    const path = neon.paths.january;
    const older = await fileText(path);
    await edit(neon.mate, neon.pages.january, "Month one.", "Month one, planned.");
    assert.deepEqual((await sync()).errors, []);
    // The older text comes back, as from a backup: the sync keeps it as a copy.
    await write(path, older);
    const outcome = await sync();
    assert.deepEqual(
      outcome.conflicts.map((conflict) => [conflict.kind, conflict.path, conflict.reason]),
      [["copy", path, "stale"]],
    );
    const kept = await conflictsListed();
    assert.equal(kept.length, 1);
    await browser.reloadObsidian();
    await pluginLoaded();
    // The conflicts are read with the time of the last sync.
    await until(
      () =>
        browser.executeObsidian(({ plugins }) => plugins.neonTeamspace.ui?.state.lastSync != null),
      "The panel did not read the state.",
    );
    assert.deepEqual(await conflictsListed(), kept);
  });
});
