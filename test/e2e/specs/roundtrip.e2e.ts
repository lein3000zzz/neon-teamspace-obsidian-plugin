/**
 * A person's first day with the plugin: the panel before it is connected, signing in with a
 * pasted API token, the first sync's question, the pull of a teammate's pages and files, an edit
 * pushed from Obsidian, and the teammate's edit pulled into the note the person is typing in.
 */

import assert from "node:assert/strict";

import { browser, expect } from "@wdio/globals";
import { after, before, describe, it } from "mocha";

import { ROADMAP, SWATCHES, edit, seed, text, type Seed } from "../support/neon";
import {
  beforeCursor,
  cursorAfter,
  editorText,
  files,
  finished,
  firstSyncModal,
  clearNotices,
  modalButton,
  notices,
  openNote,
  openPanel,
  panelButton,
  panelStatus,
  pluginLoaded,
  read,
  screenshot,
  startSync,
  statusBar,
  sync,
  type,
  until,
} from "../support/obsidian";
import { NeonProxy, route } from "../support/proxy";
import { closeSettings, openSettings, setting, toggle, toggled } from "../support/settings";

describe("a round trip with Neon", function () {
  let neon: Seed;
  let proxy: NeonProxy;

  before(async function () {
    neon = await seed();
    proxy = await NeonProxy.start();
    await pluginLoaded();
  });

  after(async function () {
    await proxy.close();
  });

  it("shows a panel that says what to set up, and offers Connect once the device syncs", async function () {
    await openPanel();
    await expect(panelStatus()).toHaveText(
      expect.stringContaining("turn on 'This device syncs with Neon'"),
    );
    await expect(browser.$(".neon-teamspace-connect")).not.toExist();
    expect((await statusBar()).text).toBe("Neon: not syncing");

    await openSettings();
    await toggle("This device syncs with Neon", true);
    const server = setting("Server").$("input");
    await server.setValue(proxy.url);
    await browser.keys("Tab");
    await until(
      () =>
        browser.executeObsidian(
          ({ plugins }, url) => plugins.neonTeamspace.store.settings.serverUrl === url,
          proxy.url,
        ),
      "The server address was not kept.",
    );
    await closeSettings();

    const connect = browser.$("button.neon-teamspace-connect");
    await expect(connect).toBeDisplayed();
    await expect(connect).toHaveText("Connect");
    const push = panelButton("Push to Neon (after the first sync)");
    await expect(push).toExist();
    await expect(push).toBeDisabled();
    await screenshot("panel-connect");
  });

  it("opens Neon's consent page from the panel's Connect button", async function () {
    await browser.execute(() => {
      const opened: string[] = [];
      (window as unknown as { neonOpened: string[] }).neonOpened = opened;
      window.open = (url?: string | URL) => {
        opened.push(String(url));
        return null;
      };
    });
    await browser.$("button.neon-teamspace-connect").click();
    await until(
      () =>
        browser.execute(
          () => (window as unknown as { neonOpened: string[] }).neonOpened.length > 0,
        ),
      "Connect opened no page.",
    );
    const [opened] = await browser.execute(
      () => (window as unknown as { neonOpened: string[] }).neonOpened,
    );
    const url = new URL(opened!);
    expect(url.pathname).toMatch(/authorize/);
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("response_type")).toBe("code");
  });

  it("bug: pasting an API token leaves the workspaces list saying to connect until the settings are reopened", async function () {
    await openSettings();
    await setting("Sign in with")
      .$("select.dropdown:not(.is-measuring)")
      .selectByAttribute("value", "token");
    await setting("API token").$("input").waitForExist();
    await setting("API token").$("input").setValue(neon.bea.token);
    await browser.keys("Tab");
    await until(
      () => browser.executeObsidian(({ plugins }) => plugins.neonTeamspace.connected()),
      "The pasted token was not kept.",
    );
    const said = await browser.execute(() =>
      [...document.querySelectorAll(".vertical-tab-content p.setting-item-description")].map(
        (element) => element.textContent,
      ),
    );
    await expect(setting(neon.workspaceName)).toExist({
      wait: 5_000,
      message: `After the token was pasted, the workspaces list says ${JSON.stringify(said)}.`,
    });
    await closeSettings();
  });

  it("chooses a workspace in the settings", async function () {
    await openSettings();
    await setting(neon.workspaceName).waitForExist({ timeout: 10_000 });
    expect(await toggled(neon.workspaceName)).toBe(false);
    await toggle(neon.workspaceName, true);
    await until(
      () =>
        browser.executeObsidian(
          ({ plugins }, id) => plugins.neonTeamspace.store.settings.workspaces.includes(id),
          neon.workspace,
        ),
      "The workspace was not chosen.",
    );
    await setting(neon.workspaceName).scrollIntoView({ block: "center" });
    await screenshot("settings");
    await closeSettings();
  });

  it("asks before the first sync, with what it will write", async function () {
    await expect(panelStatus()).toHaveText("Not synced yet. Sync to bring Neon's pages in.");
    expect((await statusBar()).text).toBe("Neon: not synced yet");
    await panelButton("Sync: pull, then push").click();
    const modal = firstSyncModal();
    await modal.waitForExist({ timeout: 20_000 });
    await expect(browser.$(".modal-container .modal-title")).toHaveText("First sync with Neon");
    const rows = await browser.execute(() =>
      [...document.querySelectorAll(".neon-teamspace-plan dt")].map((dt) => [
        dt.textContent,
        dt.nextElementSibling?.textContent,
      ]),
    );
    assert.deepEqual(rows.slice(0, 2), [
      ["Notes to write", String(neon.plan.notes)],
      ["Attachments to download", String(neon.plan.attachments)],
    ]);
    assert.equal(rows.length, 3, JSON.stringify(rows));
    assert.equal(rows[2]![0], "Size");
    assert.match(rows[2]![1] ?? "", /^About \d+ (bytes|KB)$/);
    await screenshot("first-sync");
    await modalButton("Sync").click();
    const outcome = await finished();
    assert.deepEqual(outcome.errors, []);
    expect(outcome.pulled.filter((change) => change.kind === "created")).toHaveLength(
      neon.plan.notes,
    );
    expect(outcome.attachments.downloaded).toBe(neon.plan.attachments);
  });

  it("pulls the teammate's tree, its callout, highlight, embed and files", async function () {
    const { paths } = neon;
    assert.deepEqual(
      await files(paths.root),
      [
        paths.image,
        paths.file,
        paths.palette,
        paths.handbook,
        paths.roadmap,
        paths.q1,
        paths.january,
      ].sort(),
    );
    const roadmap = (await read(paths.roadmap))!;
    expect(roadmap).toContain("> [!tip] Keep it calm\n> The callout's text.");
    expect(roadmap).toContain("One ==bright== word.");
    expect(roadmap).toContain("![[Handbook]]");
    expect(roadmap).toContain("![[dot.png]]");
    expect(await read(paths.january)).toBe("Month one.\n");
    expect(await read(paths.palette)).toContain("swatches.txt");
    const sizes = await browser.executeObsidian(
      async ({ app }, paths) =>
        Promise.all(
          paths.map(async (path) => [
            app.vault.getFileByPath(path)?.stat.size ?? null,
            (await app.vault.adapter.stat(path))?.size ?? null,
          ]),
        ),
      [paths.image, paths.file],
    );
    const swatches = new TextEncoder().encode(SWATCHES).length;
    assert.deepEqual(sizes, [
      [70, 70],
      [swatches, swatches],
    ]);
    expect((await statusBar()).text).toMatch(/^Neon: synced \d\d:\d\d$/);
    await expect(panelButton("Push to Neon")).toBeEnabled();
  });

  it("pushes an edit made in Obsidian", async function () {
    await openNote(neon.paths.roadmap);
    await cursorAfter(neon.paths.roadmap, "The first goal is speed");
    await type(", above all");
    await until(
      async () => ((await read(neon.paths.roadmap)) ?? "").includes("speed, above all."),
      "Obsidian did not save the note.",
    );
    await panelButton("Push to Neon").click();
    const outcome = await finished();
    assert.deepEqual(outcome.errors, []);
    assert.deepEqual(outcome.pushed, [{ kind: "merged", path: neon.paths.roadmap }]);
    expect(await text(neon.mate, neon.pages.roadmap)).toContain(
      "The first goal is speed, above all.",
    );
  });

  it("pulls a teammate's edit into the note open in the editor, keeping the cursor", async function () {
    const path = neon.paths.roadmap;
    await edit(
      neon.mate,
      neon.pages.roadmap,
      "The second goal is calm.",
      "The second goal is calm, says the team.",
    );
    await cursorAfter(path, "speed, above all.");
    const outcome = await sync("pull");
    assert.deepEqual(outcome.errors, []);
    assert.deepEqual(outcome.pulled, [{ kind: "updated", path }]);
    expect(await editorText(path)).toContain("The second goal is calm, says the team.");
    expect(await beforeCursor(path)).toBe("The first goal is speed, above all.");
    await until(
      async () => ((await read(path)) ?? "").includes("says the team."),
      "The pulled text is not in the file.",
    );
  });

  it("says a note the person types in during a pull waits for the next sync", async function () {
    const path = neon.paths.roadmap;
    await edit(neon.mate, neon.pages.roadmap, "says the team.", "says the whole team.");
    // The page's text answers late, so the person types while the pull waits for it.
    const late = proxy.hold(route("GET", new RegExp(`/pages/${neon.pages.roadmap}/markdown`)));
    await cursorAfter(path, "speed, above all.");
    await clearNotices();
    await startSync("pull");
    await until(async () => late.count() > 0, "The pull did not ask for the page.");
    await type(" Then rest");
    late.release();
    await type(" too.", 80);
    const outcome = await finished();
    const told = await notices();
    assert.deepEqual(outcome.errors, []);
    expect(await beforeCursor(path)).toBe("The first goal is speed, above all. Then rest too.");
    const typed = (await editorText(path))!;
    expect(typed).toContain("The first goal is speed, above all. Then rest too.");
    // The teammate's edit is in the note, or the sync says the note waits for the next one.
    assert.ok(
      typed.includes("says the whole team.") ||
        told.some((notice) => notice.includes("1 note waits for the next sync")),
      `The pull left the teammate's edit out of the note, and told the person ${JSON.stringify(told)}. The note: ${JSON.stringify(typed)}`,
    );
  });

  it("brings the typed text and the teammate's edit together at the next sync", async function () {
    const path = neon.paths.roadmap;
    await until(
      async () => ((await read(path)) ?? "").includes("Then rest too."),
      "Obsidian did not save the note.",
    );
    const outcome = await sync("sync");
    assert.deepEqual(outcome.errors, []);
    assert.deepEqual(outcome.conflicts, []);
    const now = await text(neon.mate, neon.pages.roadmap);
    expect(now).toContain("The first goal is speed, above all. Then rest too.");
    expect(now).toContain("The second goal is calm, says the whole team.");
    expect(now).toContain(ROADMAP.split("\n")[0]!);
    const note = (await editorText(path))!;
    expect(note).toContain("The first goal is speed, above all. Then rest too.");
    expect(note).toContain("The second goal is calm, says the whole team.");
    expect((await statusBar()).text).toMatch(/^Neon: synced \d\d:\d\d$/);
  });
});
