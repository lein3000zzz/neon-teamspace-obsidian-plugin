/**
 * Workspaces chosen after the first sync, and one Neon no longer lets the connection reach: the
 * "Sync X for the first time?" question with Leave out, and the toggle in the settings that
 * turns an out-of-reach workspace off.
 */

import assert from "node:assert/strict";

import { browser, expect } from "@wdio/globals";
import { after, before, describe, it } from "mocha";

import { admin, general, removeMember, seed, workspace, type Seed } from "../support/neon";
import {
  connect,
  finished,
  firstSyncModal,
  modalButton,
  notices,
  openPanel,
  panelButton,
  read,
  screenshot,
  sync,
  until,
} from "../support/obsidian";
import { NeonProxy } from "../support/proxy";
import { closeSettings, openSettings, setting, toggle } from "../support/settings";

describe("workspaces chosen later, and one out of reach", function () {
  let neon: Seed;
  let proxy: NeonProxy;
  let beta: string;
  let betaName: string;

  before(async function () {
    neon = await seed();
    const boss = await admin();
    betaName = `Beta ${neon.run}`;
    beta = await workspace(boss, betaName, [neon.bea, neon.mate]);
    await neon.mate.client.createPage(
      beta,
      { teamspace_id: await general(neon.mate, beta) },
      { title: "Notes", markdown: "Beta's notes.\n" },
    );
    proxy = await NeonProxy.start();
    await connect(proxy.url, neon.bea.token, [neon.workspace]);
    const outcome = await sync();
    assert.deepEqual(outcome.errors, []);
  });

  after(async function () {
    await proxy.close();
  });

  it("asks before the first sync of a workspace chosen later, and Leave out skips it once", async function () {
    await openSettings();
    await setting(betaName).waitForExist({ timeout: 10_000 });
    await toggle(betaName, true);
    await closeSettings();
    await openPanel();
    await panelButton("Sync: pull, then push").click();
    await firstSyncModal().waitForExist({ timeout: 20_000 });
    await expect(browser.$(".modal-container .modal-title")).toHaveText(
      `Sync ${betaName} for the first time?`,
    );
    await expect(modalButton("Leave out")).toBeDisplayed();
    await expect(modalButton("Sync")).toBeDisplayed();
    await screenshot("first-sync-later");
    await modalButton("Leave out").click();
    const left = await finished();
    assert.deepEqual(left.errors, []);
    assert.deepEqual(left.skipped, [betaName]);
    assert.equal(await read(`Neon/${betaName}/General/Notes.md`), null);
    const told = await notices();
    assert.ok(
      told.some((notice) => notice.includes(`Left out ${betaName}; the next sync asks again.`)),
      JSON.stringify(told),
    );

    const synced = await sync();
    assert.deepEqual(synced.errors, []);
    assert.equal(await read(`Neon/${betaName}/General/Notes.md`), "Beta's notes.\n");
  });

  it("names a workspace out of reach in the settings, whose toggle turns it off", async function () {
    await removeMember(await admin(), beta, neon.bea);
    const outcome = await sync();
    assert.ok(
      outcome.errors.some((error) =>
        error.includes(`Neon no longer lets this connection reach ${betaName}.`),
      ),
      JSON.stringify(outcome.errors),
    );
    await openSettings();
    const row = setting(`${betaName} (out of reach)`);
    await row.waitForExist({ timeout: 10_000 });
    await expect(row.$(".setting-item-description")).toHaveText(
      "Neon no longer lets this connection reach it. Turn it off to stop syncing it.",
    );
    await row.scrollIntoView({ block: "center" });
    await screenshot("settings-out-of-reach");
    await toggle(`${betaName} (out of reach)`, false);
    await until(
      async () => !(await setting(`${betaName} (out of reach)`).isExisting()),
      "The workspace out of reach is still listed once turned off.",
    );
    await closeSettings();
    assert.deepEqual(
      await browser.executeObsidian(
        ({ plugins }) => plugins.neonTeamspace.store.settings.workspaces,
      ),
      [neon.workspace],
    );
    const after = await sync();
    assert.deepEqual(after.errors, []);
  });
});
