/**
 * What the plugin keeps between runs: its state files in the plugin's folder and its base texts
 * in IndexedDB, through turning the plugin off and on and restarting Obsidian; and a sync that
 * is running as the plugin unloads, which must change nothing after.
 */

import assert from "node:assert/strict";

import { browser } from "@wdio/globals";
import { after, before, describe, it } from "mocha";

import { edit, seed, type Seed } from "../support/neon";
import {
  PLUGIN,
  connect,
  finished,
  pluginLoaded,
  startSync,
  sync,
  until,
} from "../support/obsidian";
import { NeonProxy, route } from "../support/proxy";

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
});
