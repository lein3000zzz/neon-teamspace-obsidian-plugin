/**
 * The vault's events as a real Obsidian gives them: for the sync's own writes, for a folder
 * renamed, and for edits made outside Obsidian; and what the engine makes of them.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

import { browser } from "@wdio/globals";
import { after, before, describe, it } from "mocha";

import { listing, renameTeamspace, seed, text, type Seed } from "../support/neon";
import {
  connect,
  inside,
  localChanges,
  openPanel,
  panelRows,
  read,
  record,
  recorded,
  sync,
  until,
  write,
} from "../support/obsidian";
import { NeonProxy } from "../support/proxy";

/** The vault's folder on disk, in the container. */
function basePath(): Promise<string> {
  return browser.executeObsidian(({ app }) =>
    (app.vault.adapter as unknown as { getBasePath(): string }).getBasePath(),
  );
}

/** A file's size and time of change as Obsidian's TFile has them. */
function stat(path: string): Promise<{ size: number; mtime: number } | null> {
  return browser.executeObsidian(({ app }, path) => {
    const file = app.vault.getFileByPath(path);
    return file === null ? null : { size: file.stat.size, mtime: file.stat.mtime };
  }, path);
}

describe("the vault's events, from a real Obsidian", function () {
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

  it("fires a create for each file the sync writes, and the sync takes each as its own", async function () {
    await record();
    const outcome = await sync();
    assert.deepEqual(outcome.errors, []);
    const events = await recorded();
    console.log(`The first pull's events: ${JSON.stringify(events)}`);
    const created = new Set(events.filter((e) => e.event === "create").map((e) => e.path));
    for (const path of Object.values(neon.paths).filter((path) => path !== neon.paths.root))
      assert.ok(created.has(path), `No create event for ${path}: ${JSON.stringify(events)}`);
    const engine = await inside();
    assert.deepEqual(engine.expected, [], "The sync still expects events that never came.");
    assert.deepEqual(engine.events, [], "The sync's own writes were taken for the person's.");
    assert.deepEqual((await localChanges()).changes, []);
  });

  it("cancels a delete when the person puts the note back where the sync wrote it", async function () {
    const path = neon.paths.handbook;
    const before = (await read(path))!;
    await browser.executeObsidian(
      async ({ app }, path, before) => {
        const file = app.vault.getFileByPath(path)!;
        await app.fileManager.trashFile(file);
        await app.vault.create(path, before);
      },
      path,
      before,
    );
    await until(async () => (await read(path)) === before, "The note did not come back.");
    await browser.pause(300);
    const engine = await inside();
    assert.deepEqual(
      engine.events.filter((event) => event.kind === "delete"),
      [],
      "The note put back still has a delete waiting.",
    );
    const outcome = await sync();
    assert.deepEqual(outcome.errors, []);
    assert.deepEqual(outcome.pushed, []);
    const page = (await listing(neon.mate, neon.workspace)).find(
      (entry) => entry.id === neon.pages.handbook,
    );
    assert.equal(page?.trashed_at ?? null, null);
  });

  it("tells of a folder renamed with its note, in an order the sync follows", async function () {
    const folder = `${neon.paths.root}/General/Roadmap`;
    await record();
    await browser.executeObsidian(async ({ app }, folder) => {
      await app.fileManager.renameFile(
        app.vault.getFileByPath(`${folder}.md`)!,
        `${folder.replace(/Roadmap$/, "Plan")}.md`,
      );
      await app.fileManager.renameFile(
        app.vault.getFolderByPath(folder)!,
        folder.replace(/Roadmap$/, "Plan"),
      );
    }, folder);
    await browser.pause(300);
    const events = (await recorded()).filter((e) => e.event === "rename");
    console.log(`A folder renamed in Obsidian: ${JSON.stringify(events)}`);
    const plan = folder.replace(/Roadmap$/, "Plan");
    const renamed = events.map((e) => `${e.from} -> ${e.path}`);
    for (const [from, to] of [
      [`${folder}.md`, `${plan}.md`],
      [folder, plan],
      [`${folder}/Q1.md`, `${plan}/Q1.md`],
      [`${folder}/Q1/January.md`, `${plan}/Q1/January.md`],
    ])
      assert.ok(
        renamed.includes(`${from} -> ${to}`),
        `No rename ${from} -> ${to}: ${JSON.stringify(renamed)}`,
      );

    const pagesBefore = (await listing(neon.mate, neon.workspace)).length;
    const outcome = await sync();
    assert.deepEqual(outcome.errors, []);
    assert.deepEqual(
      outcome.pushed.map((change) => change.kind),
      ["renamed"],
    );
    const pages = await listing(neon.mate, neon.workspace);
    assert.equal(pages.length, pagesBefore, "The rename made or lost pages.");
    assert.equal(pages.find((page) => page.id === neon.pages.roadmap)?.title, "Plan");
    assert.equal(pages.find((page) => page.id === neon.pages.q1)?.parent_id, neon.pages.roadmap);
    assert.equal(pages.find((page) => page.id === neon.pages.january)?.parent_id, neon.pages.q1);
  });

  it("takes the folder renames of a page Neon renamed as the sync's own", async function () {
    await neon.mate.client.renamePage(neon.pages.roadmap, "Strategy");
    await record();
    const outcome = await sync();
    assert.deepEqual(outcome.errors, []);
    const events = (await recorded()).filter((e) => e.event === "rename");
    console.log(`The sync renaming a page's folder: ${JSON.stringify(events)}`);
    const strategy = `${neon.paths.root}/General/Strategy`;
    assert.equal(await read(`${strategy}/Q1/January.md`), "Month one.\n");
    const engine = await inside();
    assert.deepEqual(engine.events, [], "The sync's own renames were taken for the person's.");
    assert.deepEqual(
      engine.expected.filter((entry) => entry.folder !== true),
      [],
      "The sync still expects renames that never came.",
    );
    assert.deepEqual((await localChanges()).changes, []);
    const again = await sync();
    assert.deepEqual([again.pulled, again.pushed, again.errors], [[], [], []]);
  });

  it("takes the folder rename of a teamspace Neon renamed as the sync's own", async function () {
    await renameTeamspace(neon.mate, neon.workspace, neon.design, "Brand");
    await record();
    const outcome = await sync();
    assert.deepEqual(outcome.errors, []);
    const events = (await recorded()).filter((e) => e.event === "rename");
    console.log(`The sync renaming a teamspace's folder: ${JSON.stringify(events)}`);
    assert.ok(
      (await read(`${neon.paths.root}/Brand/Palette.md`)) !== null,
      "Palette did not move.",
    );
    const engine = await inside();
    assert.deepEqual(engine.events, [], "The sync's own renames were taken for the person's.");
    assert.deepEqual((await localChanges()).changes, []);
    const again = await sync();
    assert.deepEqual([again.pulled, again.pushed, again.errors], [[], [], []]);
    assert.equal(
      (await listing(neon.mate, neon.workspace)).find((page) => page.id === neon.pages.palette)
        ?.title,
      "Palette",
    );
  });

  it("keeps TFile.stat in step with edits made in Obsidian and outside it", async function () {
    const path = `${neon.paths.root}/Brand/Palette.md`;
    await openPanel();
    const first = (await stat(path))!;
    await browser.pause(1100);
    await browser.executeObsidian(async ({ app }, path) => {
      await app.vault.process(app.vault.getFileByPath(path)!, (text) => `${text}\nMore colour.\n`);
    }, path);
    const edited = (await stat(path))!;
    assert.ok(edited.size > first.size, `The size did not grow: ${first.size} -> ${edited.size}`);
    assert.ok(
      edited.mtime > first.mtime,
      `The time did not move: ${first.mtime} -> ${edited.mtime}`,
    );
    await sync();
    assert.ok((await text(neon.mate, neon.pages.palette)).includes("More colour."));

    // Outside Obsidian: the shell appends to the file, then changes a letter, keeping the size.
    const file = `${await basePath()}/${path}`;
    await browser.pause(1100);
    execFileSync("sh", ["-c", 'printf "Outside.\\n" >> "$1"', "sh", file]);
    const grown = edited.size + "Outside.\n".length;
    await until(
      async () => (await stat(path))?.size === grown,
      `TFile.stat.size never became ${grown}: ${JSON.stringify(await stat(path))}`,
    );
    const outside = (await stat(path))!;
    assert.ok(outside.mtime > edited.mtime, "TFile.stat.mtime did not move for an outside edit.");
    await until(
      async () =>
        (await panelRows("local")).some(
          (row) => row.name === "Palette" && row.tags.includes("changed"),
        ),
      `The panel did not list the outside edit: ${JSON.stringify(await panelRows("local"))}`,
    );
    await sync();
    assert.ok((await text(neon.mate, neon.pages.palette)).includes("Outside."));

    await browser.pause(1100);
    execFileSync("sh", ["-c", 'sed -i "s/Outside\\./Outsize./" "$1"', "sh", file]);
    await until(
      async () => ((await read(path)) ?? "").includes("Outsize."),
      "Obsidian did not read the outside edit.",
    );
    const same = (await stat(path))!;
    assert.equal(same.size, outside.size);
    assert.ok(same.mtime > outside.mtime, "TFile.stat.mtime did not move for a same-size edit.");
    await until(
      async () =>
        (await panelRows("local")).some(
          (row) => row.name === "Palette" && row.tags.includes("changed"),
        ),
      `The panel did not list a same-size outside edit: ${JSON.stringify(await panelRows("local"))}`,
    );
  });

  it("rewrites the person's own links to a page Neon renamed, outside Neon's folder", async function () {
    await sync();
    const palette = `${neon.paths.root}/Brand/Palette.md`;
    await write("Daily.md", "Colours: [[Palette|the palette]]\n");
    await until(
      () =>
        browser.executeObsidian(
          ({ app }, palette) => app.metadataCache.resolvedLinks["Daily.md"]?.[palette] === 1,
          palette,
        ),
      "Obsidian did not resolve the link.",
    );
    await neon.mate.call("PATCH", `/api/v1/pages/${neon.pages.palette}`, { title: "Colours" });

    const outcome = await sync();

    assert.deepEqual(outcome.errors, []);
    assert.ok(
      (await read(`${neon.paths.root}/Brand/Colours.md`)) !== null,
      "The note was not renamed.",
    );
    assert.equal(await read("Daily.md"), "Colours: [[Colours|the palette]]\n");
  });
});
