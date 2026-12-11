/**
 * The plugin on Obsidian's mobile emulation: Platform.isMobile turns on the phone's limits for
 * attachments, and a file over them is left out, with a reason, and never read or sent.
 */

import assert from "node:assert/strict";

import { browser } from "@wdio/globals";
import { after, before, describe, it } from "mocha";

import { seed, type Seed } from "../support/neon";
import { connect, files, openPanel, screenshot, sync, write } from "../support/obsidian";
import { NeonProxy } from "../support/proxy";

describe("the plugin on a phone", function () {
  let neon: Seed;
  let proxy: NeonProxy;

  before(async function () {
    neon = await seed();
    proxy = await NeonProxy.start();
    await connect(proxy.url, neon.bea.token, [neon.workspace]);
  });

  after(async function () {
    await proxy.close();
  });

  it("turns the phone's attachment limits on", async function () {
    const limits = await browser.executeObsidian(({ obsidian, plugins }) => {
      const engine = plugins.neonTeamspace.engine as unknown as {
        options: { settings(): { maxFileBytes?: number; strictFileSizes?: boolean } };
      };
      const settings = engine.options.settings();
      return {
        mobile: obsidian.Platform.isMobile,
        max: settings.maxFileBytes ?? null,
        strict: settings.strictFileSizes ?? null,
      };
    });
    assert.deepEqual(limits, { mobile: true, max: 50 * 1024 * 1024, strict: true });
  });

  it("leaves an attachment over 50 MB out, without sending it", async function () {
    const first = await sync();
    console.log(
      `The phone's first sync: ${JSON.stringify(first)}; files: ${JSON.stringify(await files(neon.paths.root))}`,
    );
    assert.deepEqual(first.errors, []);
    const big = `${neon.paths.root}/_attachments/big.bin`;
    await browser.executeObsidian(async ({ app }, path) => {
      await app.vault.createBinary(path, new ArrayBuffer(51 * 1024 * 1024));
    }, big);
    await write(`${neon.paths.root}/General/Big.md`, "A big file:\n\n![[big.bin]]\n");
    const outcome = await sync();
    console.log(`Phone sync with a 51 MB file: ${JSON.stringify(outcome.errors)}`);
    assert.ok(
      outcome.errors.some(
        (error) =>
          error.startsWith("Left big.bin (") && error.includes("larger than this device uploads"),
      ),
      JSON.stringify(outcome.errors),
    );
    assert.deepEqual(
      outcome.pushed.map((change) => change.kind),
      ["created"],
    );
    assert.ok(
      !proxy.seen.some((request) => request.startsWith("POST") && request.includes("/files")),
      `A file was sent: ${JSON.stringify(proxy.seen.filter((request) => request.includes("/files")))}`,
    );
    await openPanel();
    await browser
      .$(".workspace-drawer.mod-right.is-pinned, .workspace-drawer.mod-right")
      .waitForDisplayed();
    await browser.pause(800);
    await screenshot("panel-phone");
  });
});
