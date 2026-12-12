/**
 * The Neon panel in a real Obsidian: behind another sidebar tab and revealed, its tags in the
 * light and dark themes, a stale conflict's "Send my version", and the status bar as a sync runs.
 */

import assert from "node:assert/strict";

import { browser, expect } from "@wdio/globals";
import { after, before, describe, it } from "mocha";

import { edit, seed, text, type Seed } from "../support/neon";
import {
  PANEL_VIEW,
  connect,
  finished,
  notices,
  openPanel,
  panelRows,
  read,
  record,
  recorded,
  screenshot,
  startSync,
  statusBar,
  sync,
  theme,
  until,
  write,
} from "../support/obsidian";
import { NeonProxy, route } from "../support/proxy";

/** Whether the panel's view is shown, as the plugin asks Obsidian. */
function panelShown(): Promise<boolean> {
  return browser.executeObsidian(({ app }, type) => {
    const leaf = app.workspace.getLeavesOfType(type)[0];
    return leaf?.view.containerEl.isShown() ?? false;
  }, PANEL_VIEW);
}

/** Whether the panel's controller waits to look at the vault until a panel is shown. */
function stale(): Promise<boolean> {
  return browser.executeObsidian(
    ({ plugins }) => (plugins.neonTeamspace.ui as unknown as { stale: boolean }).stale,
  );
}

/** The relative luminance of a CSS rgb() colour. */
function luminance(colour: string): number {
  const [r, g, b] = (colour.match(/[\d.]+/g) ?? ["0", "0", "0"]).slice(0, 3).map((part) => {
    const c = Number(part) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: string, b: string): number {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (light + 0.05) / (dark + 0.05);
}

describe("the Neon panel", function () {
  let neon: Seed;
  let proxy: NeonProxy;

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

  it("is not shown behind another sidebar tab, and looks at the vault once its tab is revealed", async function () {
    await openPanel();
    assert.equal(await panelShown(), true);
    // Another view opens in the same tab group, in front of the panel.
    await browser.executeObsidian(async ({ app }, type) => {
      const panel = app.workspace.getLeavesOfType(type)[0]!;
      const leaf = app.workspace.createLeafInParent(panel.parent, 0);
      await leaf.setViewState({ type: "empty", active: true });
      await app.workspace.revealLeaf(leaf);
    }, PANEL_VIEW);
    await until(
      async () => !(await panelShown()),
      "The panel still says it is shown behind another tab.",
    );

    await write(neon.paths.handbook, "How the team works, changed behind the tab.\n");
    await until(stale, "The vault's change was not kept for a look once the panel shows.");

    await record();
    const tab = browser.$(`.workspace-tab-header[data-type="${PANEL_VIEW}"]`);
    await tab.click();
    await until(panelShown, "The panel's tab was clicked, but it says it is not shown.");
    // Obsidian fires them a moment after the tab shows, not as the click is handled: on a slower
    // machine the first look can come before them.
    const events: string[] = [];
    const told = () => events.includes("layout-change") || events.includes("active-leaf-change");
    await browser
      .waitUntil(
        async () => {
          events.push(...(await recorded()).map((entry) => entry.event));
          return told();
        },
        { timeout: 5_000, interval: 100 },
      )
      .catch(() => undefined);
    console.log(`Revealing the panel's tab: ${JSON.stringify(events)}`);
    assert.ok(
      told(),
      `Neither layout-change nor active-leaf-change came within 5 s: ${JSON.stringify(events)}`,
    );
    await until(
      async () => (await panelRows("local")).some((row) => row.name === "Handbook"),
      `The panel did not look at the vault once shown: ${JSON.stringify(await panelRows("local"))}`,
    );
    assert.equal(await stale(), false);
  });

  it("looks at the vault again once a collapsed sidebar opens, which fires neither layout-change nor active-leaf-change", async function () {
    // A collapsed sidebar hides the panel too, and opening the sidebar shows it again.
    await browser.executeObsidian(({ app }) => app.workspace.rightSplit.collapse());
    await until(
      async () => !(await panelShown()),
      "The panel says it is shown in a collapsed sidebar.",
    );
    await write(neon.paths.q1, "Quarter one, behind a collapsed sidebar.\n");
    await until(stale, "The change was not kept for a look once the sidebar opens.");
    await record();
    await browser.executeObsidian(({ app }) => app.workspace.rightSplit.expand());
    await until(panelShown, "The panel is not shown in the opened sidebar.");
    const opened = (await recorded()).map((entry) => entry.event);
    console.log(`Opening the sidebar: ${JSON.stringify(opened)}`);
    const local = () =>
      browser.executeObsidian(({ plugins }) =>
        (plugins.neonTeamspace.ui?.state.local?.changes ?? []).map((change) => change.path),
      );
    await browser.pause(3000);
    assert.ok(
      (await local()).includes(neon.paths.q1),
      `Opening the sidebar fired ${JSON.stringify(opened)}, and the panel, shown again, lists ${JSON.stringify(await local())}, without ${neon.paths.q1} changed meanwhile.`,
    );
  });

  it("offers Send my version for a note that went back to an older text, and sends it", async function () {
    await browser.executeObsidian(({ app }) => app.workspace.rightSplit.expand());
    await sync();
    const path = neon.paths.january;
    const older = (await read(path))!;
    await edit(neon.mate, neon.pages.january, "Month one.", "Month one, rewritten.");
    await sync();
    assert.equal(await read(path), "Month one, rewritten.\n");
    await write(path, older);
    const outcome = await sync();
    assert.deepEqual(
      outcome.conflicts.map((conflict) => [conflict.kind, conflict.reason]),
      [["copy", "stale"]],
    );
    await openPanel();
    const send = browser.$(
      '.neon-teamspace-panel button[aria-label="Send my version of January to Neon"]',
    );
    await expect(send).toBeDisplayed();
    await screenshot("panel-stale-conflict");
    // The note's name and folder wrap inside the row instead of running under its buttons.
    const overflow = await browser.execute(() => {
      const row = document
        .querySelector(".neon-teamspace-panel .neon-teamspace-row-actions")
        ?.closest(".neon-teamspace-row");
      const main = row?.querySelector(".neon-teamspace-row-main")?.getBoundingClientRect();
      const tools = row?.querySelector(".neon-teamspace-row-actions")?.getBoundingClientRect();
      if (row === null || row === undefined || main === undefined || tools === undefined)
        return "no conflict row";
      if (main.right > tools.left + 0.5)
        return `the row's text ends at ${main.right}, its buttons start at ${tools.left}`;
      for (const span of row.querySelectorAll(".neon-teamspace-row-main > span")) {
        const box = span.getBoundingClientRect();
        if (box.right > main.right + 0.5)
          return `"${span.textContent}" ends at ${box.right}, past its button's end at ${main.right}`;
      }
      return null;
    });
    assert.equal(overflow, null, `The conflict row's text runs under its buttons: ${overflow}`);
    await send.click();
    await until(
      async () => (await read(path)) === older,
      "The person's version did not come back.",
    );
    console.log(`Send my version: ${JSON.stringify(await notices())}`);
    const sent = await sync();
    assert.deepEqual(sent.errors, []);
    assert.equal((await text(neon.mate, neon.pages.january)).trim(), older.trim());
  });

  it("draws each change's tag with the text colour and a bar of its kind's colour, light and dark", async function () {
    await write(`${neon.paths.root}/General/Ideas.md`, "A new idea.\n");
    await write(neon.paths.handbook, "How the team works, changed again.\n");
    await browser.executeObsidian(
      async ({ app }, from, to) => {
        await app.fileManager.renameFile(app.vault.getFileByPath(from)!, to);
      },
      neon.paths.palette,
      `${neon.paths.root}/Design/Colours.md`,
    );
    await browser.executeObsidian(
      async ({ app }, from, to) => {
        await app.fileManager.renameFile(app.vault.getFileByPath(from)!, to);
      },
      neon.paths.q1,
      `${neon.paths.root}/General/Q1.md`,
    );
    await openPanel();
    await until(
      async () => {
        const tags = (await panelRows("local")).flatMap((row) => row.tags);
        return ["new", "changed", "renamed", "moved"].every((tag) => tags.includes(tag));
      },
      `The panel lacks a kind of change: ${JSON.stringify(await panelRows("local"))}`,
    );

    for (const scheme of ["light", "dark"] as const) {
      await theme(scheme);
      await browser.pause(300);
      const tags = await browser.execute(() =>
        [
          ...document.querySelectorAll<HTMLElement>(".neon-teamspace-panel .neon-teamspace-tag"),
        ].map((tag) => {
          const style = getComputedStyle(tag);
          const probe = document.createElement("span");
          probe.style.color = `var(--color-${tag.className.includes("-new") ? "green" : tag.className.includes("-changed") ? "orange" : tag.className.includes("renamed") || tag.className.includes("moved") ? "blue" : "red"})`;
          tag.append(probe);
          const kind = getComputedStyle(probe).color;
          probe.remove();
          const normal = document.createElement("span");
          normal.style.color = "var(--text-normal)";
          tag.append(normal);
          const textNormal = getComputedStyle(normal).color;
          normal.remove();
          return {
            text: tag.textContent ?? "",
            color: style.color,
            background: style.backgroundColor,
            shadow: style.boxShadow,
            kind,
            textNormal,
          };
        }),
      );
      console.log(`Tags, ${scheme}: ${JSON.stringify(tags)}`);
      assert.ok(tags.length >= 4);
      for (const tag of tags) {
        assert.equal(tag.color, tag.textNormal, `${tag.text}: not in the text colour (${scheme})`);
        assert.ok(
          tag.shadow.includes(tag.kind),
          `${tag.text}: no ${tag.kind} bar (${scheme}): ${tag.shadow}`,
        );
        const ratio = contrast(tag.color, tag.background);
        assert.ok(ratio >= 4.5, `${tag.text}: contrast ${ratio.toFixed(2)} in ${scheme}`);
      }
      await screenshot(`panel-${scheme}`);
    }
    await theme("light");
  });

  it("draws its rows and section headings without Obsidian's button background and shadow", async function () {
    await openPanel();
    await until(
      () =>
        browser.execute(
          () => document.querySelector(".neon-teamspace-panel .neon-teamspace-row-main") !== null,
        ),
      "The panel lists no row.",
    );
    for (const scheme of ["light", "dark"] as const) {
      await theme(scheme);
      await browser.execute(() => (document.activeElement as HTMLElement | null)?.blur());
      const looks = await browser.execute(() =>
        [".neon-teamspace-row-main", ".neon-teamspace-section-toggle"].map((selector) => {
          const element = document.querySelector<HTMLElement>(`.neon-teamspace-panel ${selector}`)!;
          const style = getComputedStyle(element);
          return { selector, background: style.backgroundColor, shadow: style.boxShadow };
        }),
      );
      assert.deepEqual(
        looks,
        [
          { selector: ".neon-teamspace-row-main", background: "rgba(0, 0, 0, 0)", shadow: "none" },
          {
            selector: ".neon-teamspace-section-toggle",
            background: "rgba(0, 0, 0, 0)",
            shadow: "none",
          },
        ],
        `In the ${scheme} theme, Obsidian's button styles win over the panel's.`,
      );
    }
    await theme("light");
  });

  it("keeps its status line one live region as it draws again", async function () {
    await openPanel();
    await browser.execute(() => {
      const status = document.querySelector(".neon-teamspace-panel .neon-teamspace-status");
      (status as unknown as { neonMark?: boolean }).neonMark = true;
    });
    await sync("pull");
    const after = await browser.execute(() => {
      const status = document.querySelector(".neon-teamspace-panel .neon-teamspace-status");
      return {
        same: (status as unknown as { neonMark?: boolean } | null)?.neonMark === true,
        role: status?.getAttribute("role") ?? null,
        live: status?.getAttribute("aria-live") ?? null,
      };
    });
    assert.deepEqual(after, { same: true, role: "status", live: "polite" });
  });

  it("gives the focus back to the Sync button a sync was started from, once it ends", async function () {
    await openPanel();
    const button = browser.$('.neon-teamspace-panel button[aria-label="Sync: pull, then push"]');
    await button.waitForEnabled();
    const before = await browser.executeObsidian(
      ({ plugins }) => plugins.neonTeamspace.ui?.state.last?.at ?? 0,
    );
    await browser.execute(() => {
      document
        .querySelector<HTMLElement>(
          '.neon-teamspace-panel button[aria-label="Sync: pull, then push"]',
        )
        ?.focus();
    });
    await browser.keys("Enter");
    await until(
      () =>
        browser.executeObsidian(
          ({ plugins }, before) =>
            plugins.neonTeamspace.ui?.state.running == null &&
            (plugins.neonTeamspace.ui?.state.last?.at ?? 0) > before,
          before,
        ),
      "Enter on the Sync button did not sync.",
    );
    await browser.pause(300);
    const focused = await browser.execute(() => ({
      key: document.activeElement?.getAttribute("data-neon-key") ?? null,
      tag: document.activeElement?.tagName ?? null,
      label: document.activeElement?.getAttribute("aria-label") ?? null,
    }));
    assert.equal(
      focused.key,
      "sync",
      `After the sync, the focus is on ${JSON.stringify(focused)}, not the Sync button it was pressed from.`,
    );
  });

  it("tells in the status bar what a sync does as it runs", async function () {
    const late = proxy.hold(route("GET", /\/api\/v1\/workspaces\/[^/]+\/pages/));
    await startSync("pull");
    await until(async () => late.count() > 0, "The pull did not list the pages.");
    const running = await statusBar();
    late.release();
    await finished();
    console.log(`The status bar as a pull lists Neon's pages: ${JSON.stringify(running)}`);
    assert.match(running.text, /^Neon: listing Neon's pages/);
    assert.match(running.label, /^Pulling: listing Neon's pages/);
    assert.match((await statusBar()).text, /^Neon: synced \d\d:\d\d/);
  });
});
