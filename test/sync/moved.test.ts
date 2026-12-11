/** Notes moved while Obsidian was closed, found again by what they hold, and only when sure. */

import { describe, expect, it } from "vitest";

import { DELETE_GRACE } from "../../src/sync/engine";
import { harness, settle } from "../fixtures/sync";

const GENERAL = "Neon/Acme/General";

describe("notes moved while Obsidian was closed", () => {
  it("pairs no empty note with another empty page's record by its text alone", async () => {
    const h = harness();
    const one = h.neon.addPage(h.workspace, { teamspace_id: h.teamspace }, "One", "");
    const two = h.neon.addPage(h.workspace, { teamspace_id: h.teamspace }, "Two", "");
    await h.engine.sync();
    await h.vault.rename(`${GENERAL}/One.md`, `${GENERAL}/Uno.md`);
    await h.vault.rename(`${GENERAL}/Two.md`, `${GENERAL}/Dos.md`);

    const result = await h.engine.sync();

    expect(h.neon.count("renamePage")).toBe(0);
    expect(h.neon.count("createPage")).toBe(0);
    expect(result.ask.map((item) => item.pageId).sort()).toEqual([one, two].sort());
    expect(result.waiting.sort()).toEqual([`${GENERAL}/Dos.md`, `${GENERAL}/Uno.md`]);
  });

  it("follows a folder renamed with its empty sub-page notes, each by its name", async () => {
    const h = harness();
    const folder = h.neon.addPage(h.workspace, { teamspace_id: h.teamspace }, "Folder", "Top");
    const a = h.neon.addPage(h.workspace, { parent_id: folder }, "A", "");
    const b = h.neon.addPage(h.workspace, { parent_id: folder }, "B", "");
    await h.engine.sync();
    await h.vault.rename(`${GENERAL}/Folder.md`, `${GENERAL}/Renamed.md`);
    await h.vault.rename(`${GENERAL}/Folder`, `${GENERAL}/Renamed`);

    const result = await h.engine.sync();

    expect(result.errors).toEqual([]);
    expect(result.ask).toEqual([]);
    expect(h.neon.count("createPage")).toBe(0);
    expect(h.neon.pages.get(folder)!.title).toBe("Renamed");
    expect(h.neon.pages.get(a)).toEqual(expect.objectContaining({ title: "A", parentId: folder }));
    expect(h.neon.pages.get(b)).toEqual(expect.objectContaining({ title: "B", parentId: folder }));
  });

  it("pairs notes of one text by their names when the text alone is not enough", async () => {
    const h = harness();
    const folder = h.neon.addPage(h.workspace, { teamspace_id: h.teamspace }, "Folder", "Top");
    const a = h.neon.addPage(h.workspace, { parent_id: folder }, "A", "TODO");
    const b = h.neon.addPage(h.workspace, { parent_id: folder }, "B", "TODO");
    await h.engine.sync();
    await h.vault.rename(`${GENERAL}/Folder/A.md`, `${GENERAL}/A.md`);
    await h.vault.rename(`${GENERAL}/Folder/B.md`, `${GENERAL}/B.md`);

    await h.engine.sync();

    expect(h.neon.count("createPage")).toBe(0);
    expect(h.neon.pages.get(a)!.parentId).toBeNull();
    expect(h.neon.pages.get(b)!.parentId).toBeNull();
  });
});

describe("a note made just after one was deleted", () => {
  it("is no move of an empty note deleted, which is trashed, and the new one made", async () => {
    const h = harness();
    const old = h.neon.addPage(h.workspace, { teamspace_id: h.teamspace }, "Old", "");
    h.neon.addPage(h.workspace, { teamspace_id: h.teamspace }, "Other", "x");
    await h.engine.sync();
    h.vault.remove(`${GENERAL}/Old.md`);
    h.engine.noteDeleted(`${GENERAL}/Old.md`);
    await settle();
    await h.vault.write(`${GENERAL}/Fresh.md`, "");
    h.engine.noteCreated(`${GENERAL}/Fresh.md`);
    await settle();
    h.timers.advance(DELETE_GRACE);
    await settle();

    const result = await h.engine.sync();

    expect(result.errors).toEqual([]);
    expect(h.neon.pages.get(old)!.trashed).toBe(true);
    expect(h.neon.pages.get(old)!.title).toBe("Old");
    expect(h.neon.pageByTitle("Fresh")).toBeDefined();
  });

  it("is no move when the text could be either of two notes deleted", async () => {
    const h = harness();
    const one = h.neon.addPage(h.workspace, { teamspace_id: h.teamspace }, "One", "Same");
    const two = h.neon.addPage(h.workspace, { teamspace_id: h.teamspace }, "Two", "Same");
    await h.engine.sync();
    for (const path of [`${GENERAL}/One.md`, `${GENERAL}/Two.md`]) {
      h.vault.remove(path);
      h.engine.noteDeleted(path);
    }
    await settle();
    await h.vault.write(`${GENERAL}/Three.md`, "Same\n");
    h.engine.noteCreated(`${GENERAL}/Three.md`);
    await settle();
    h.timers.advance(DELETE_GRACE);
    await settle();

    await h.engine.sync();

    expect(h.neon.count("renamePage")).toBe(0);
    expect(h.neon.pages.get(one)!.title).toBe("One");
    expect(h.neon.pages.get(two)!.title).toBe("Two");
  });

  it("is a move of a note deleted with the same text, from outside Obsidian", async () => {
    const h = harness();
    const plan = h.neon.addPage(h.workspace, { teamspace_id: h.teamspace }, "Plan", "The plan");
    await h.engine.sync();
    const text = h.vault.text(`${GENERAL}/Plan.md`)!;
    h.vault.remove(`${GENERAL}/Plan.md`);
    h.engine.noteDeleted(`${GENERAL}/Plan.md`);
    await settle();
    await h.vault.write(`${GENERAL}/Plans/Plan.md`, text);
    h.engine.noteCreated(`${GENERAL}/Plans/Plan.md`);
    await settle();
    h.timers.advance(DELETE_GRACE);
    await settle();

    await h.engine.sync();

    expect(h.neon.pages.get(plan)!.trashed).toBe(false);
    expect(h.neon.pages.get(plan)!.parentId).toBe(h.neon.pageByTitle("Plans")!.id);
  });
});
