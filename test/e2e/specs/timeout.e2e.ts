/**
 * A server that takes the request and never answers: the sync ends, with an error that says so,
 * once the plugin's limit of a minute passes, rather than running until Obsidian restarts.
 */

import assert from "node:assert/strict";
import { createServer, type Server, type Socket } from "node:net";

import { browser, expect } from "@wdio/globals";
import { after, before, describe, it } from "mocha";

import {
  connect,
  finished,
  openPanel,
  panelButton,
  panelStatus,
  statusBar,
  syncing,
} from "../support/obsidian";

describe("a request that never answers", function () {
  let stub: Server;
  let server: string;
  const sockets: Socket[] = [];
  let taken = 0;

  before(async function () {
    stub = createServer((socket) => {
      taken += 1;
      sockets.push(socket);
      socket.on("error", () => undefined);
    });
    await new Promise<void>((done) => stub.listen(0, "127.0.0.1", done));
    const address = stub.address();
    server = `http://127.0.0.1:${typeof address === "object" && address !== null ? address.port : 0}`;
    await connect(server, "nw_never_answered", ["00000000-0000-7000-8000-000000000000"]);
  });

  after(async function () {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((done) => stub.close(() => done()));
  });

  it("ends the sync with a clear error once the limit passes", async function () {
    this.timeout(150_000);
    await openPanel();
    // Until the panel reads the settings connect() just saved, it draws Sync as blocked.
    const button = panelButton("Sync: pull, then push");
    await button.waitForEnabled({ timeout: 15_000, timeoutMsg: "Sync stayed disabled." });
    const started = Date.now();
    await button.click();
    await browser.waitUntil(syncing, { timeout: 5_000 }).catch(async () => {
      const state = await browser.executeObsidian(({ plugins }) => {
        const ui = plugins.neonTeamspace.ui?.state;
        return { blocker: ui?.blocker ?? null, last: ui?.last ?? null };
      });
      throw new Error(`The sync did not start: ${JSON.stringify(state)}`);
    });
    const outcome = await finished(120_000);
    const seconds = (Date.now() - started) / 1000;
    console.log(
      `A sync whose request never answered ended after ${seconds.toFixed(1)} s: ${JSON.stringify(outcome.errors)}`,
    );
    assert.ok(taken >= 1, "The stub took no request.");
    assert.equal(outcome.ran, false);
    assert.ok(seconds >= 59 && seconds <= 90, `It ended after ${seconds} s.`);
    assert.match(outcome.errors[0] ?? "", /no answer within 60 seconds/);
    assert.ok(
      (outcome.errors[0] ?? "").includes(server),
      `The error does not name the server: ${outcome.errors[0]}`,
    );
    await expect(panelStatus()).toHaveText(expect.stringContaining("The last sync did not run:"));
    assert.equal((await statusBar()).text, "Neon: not synced");
    await expect(panelButton("Sync: pull, then push")).toBeEnabled();
  });
});
