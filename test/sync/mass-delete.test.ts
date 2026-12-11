/** Many notes deleted at once, as a folder is: nothing is trashed in Neon without asking. */

import { describe, expect, it } from "vitest";

import { DELETE_GRACE } from "../../src/sync/engine";
import { askChoices, askText } from "../../src/ui/model";
import { harness, settle, type Harness } from "../fixtures/sync";

const GENERAL = "Neon/Acme/General";

async function pages(titles: string[]): Promise<{ h: Harness; ids: string[] }> {
  const h = harness();
  const ids = titles.map((title) =>
    h.neon.addPage(h.workspace, { teamspace_id: h.teamspace }, title, `${title}'s text`),
  );
  await h.engine.sync();
  return { h, ids };
}

async function remove(h: Harness, paths: string[], folder?: string): Promise<void> {
  for (const path of paths) h.vault.remove(path);
  // Obsidian tells of a folder, then of each file in it.
  if (folder !== undefined) {
    for (const path of [...h.vault.folders])
      if (path.startsWith(folder)) h.vault.folders.delete(path);
    h.engine.noteDeleted(folder);
  }
  for (const path of paths) h.engine.noteDeleted(path);
  await settle();
}

describe("many notes deleted at once", () => {
  it("asks about each note of a deleted teamspace folder, and trashes none", async () => {
    const { h, ids } = await pages(["One", "Two", "Three", "Four", "Five"]);
    await remove(
      h,
      ["One", "Two", "Three", "Four", "Five"].map((title) => `${GENERAL}/${title}.md`),
      GENERAL,
    );
    h.timers.advance(DELETE_GRACE);
    await settle();

    const result = await h.engine.sync();

    expect(h.neon.count("trashPage")).toBe(0);
    expect(result.ask.map((item) => [item.kind, item.pageId]).sort()).toEqual(
      ids.map((id) => ["deleted", id]).sort(),
    );

    // Answered one by one: one trashed, one back, one no longer synced.
    await h.engine.resolve(
      result.ask.find((item) => item.pageId === ids[0])!,
      "trash",
    );
    await h.engine.resolve(
      result.ask.find((item) => item.pageId === ids[1])!,
      "restore",
    );
    await h.engine.resolve(
      result.ask.find((item) => item.pageId === ids[2])!,
      "unlink",
    );
    expect(h.neon.pages.get(ids[0]!)!.trashed).toBe(true);
    expect(h.vault.text(`${GENERAL}/Two.md`)).toBe("Two's text\n");
    expect(h.neon.pages.get(ids[2]!)!.trashed).toBe(false);
  });

  it("trashes up to three deleted notes at the next sync, as one at a time", async () => {
    const { h, ids } = await pages(["One", "Two", "Three", "Four"]);
    await remove(
      h,
      ["One", "Two", "Three"].map((title) => `${GENERAL}/${title}.md`),
    );
    h.timers.advance(DELETE_GRACE);
    await settle();

    const result = await h.engine.sync();

    expect(result.ask).toEqual([]);
    expect(ids.slice(0, 3).map((id) => h.neon.pages.get(id)!.trashed)).toEqual([true, true, true]);
    expect(h.neon.pages.get(ids[3]!)!.trashed).toBe(false);
  });

  it("asks about the deletes past three within a minute, a sync between them or not", async () => {
    const { h, ids } = await pages(["One", "Two", "Three", "Four", "Five"]);
    await remove(h, [`${GENERAL}/One.md`, `${GENERAL}/Two.md`]);
    h.timers.advance(DELETE_GRACE);
    await settle();
    await h.engine.sync();
    expect(h.neon.count("trashPage")).toBe(2);
    await remove(h, [`${GENERAL}/Three.md`, `${GENERAL}/Four.md`]);
    h.timers.advance(DELETE_GRACE);
    await settle();

    const result = await h.engine.sync();

    expect(h.neon.count("trashPage")).toBe(2);
    expect(result.ask.map((item) => item.pageId).sort()).toEqual([ids[2], ids[3]].sort());
  });

  it("asks about a page whose sub-pages are deleted with it, whatever order the index has", async () => {
    const h = harness();
    const child = h.neon.addPage(h.workspace, { teamspace_id: h.teamspace }, "Child", "c");
    await h.engine.sync();
    // The parent is newer than the page Neon then moves under it.
    const parent = h.neon.addPage(h.workspace, { teamspace_id: h.teamspace }, "Parent", "p");
    h.neon.move(child, { parent_id: parent });
    await h.engine.sync();
    expect(h.vault.notes()).toEqual([`${GENERAL}/Parent.md`, `${GENERAL}/Parent/Child.md`]);
    await remove(h, [`${GENERAL}/Parent.md`, `${GENERAL}/Parent/Child.md`]);
    h.timers.advance(DELETE_GRACE);
    await settle();

    const result = await h.engine.sync();

    expect(h.neon.pages.get(parent)!.trashed).toBe(false);
    expect(result.ask).toEqual([
      expect.objectContaining({ kind: "deleted-parent", pageId: parent }),
    ]);
  });

  it("asks about each note of a deleted folder of two, the folder told of last or first", async () => {
    for (const folderFirst of [false, true]) {
      const h = harness();
      const box = h.neon.addPage(h.workspace, { teamspace_id: h.teamspace }, "Box", "b");
      const ids = ["A", "B"].map((title) =>
        h.neon.addPage(h.workspace, { parent_id: box }, title, title),
      );
      await h.engine.sync();
      const files = [`${GENERAL}/Box/A.md`, `${GENERAL}/Box/B.md`];
      for (const path of files) h.vault.remove(path);
      h.vault.folders.delete(`${GENERAL}/Box`);
      if (folderFirst) h.engine.noteDeleted(`${GENERAL}/Box`);
      for (const path of files) h.engine.noteDeleted(path);
      // Obsidian tells of each file, then of the folder.
      if (!folderFirst) h.engine.noteDeleted(`${GENERAL}/Box`);
      await settle();
      const { changes } = await h.engine.localChanges();
      expect(changes.map((change) => change.asks)).toEqual(["folder", "folder"]);
      h.timers.advance(DELETE_GRACE);
      await settle();

      const result = await h.engine.sync();

      expect(h.neon.count("trashPage")).toBe(0);
      expect(
        result.ask
          .map((item) => [item.kind, item.pageId, item.kind === "deleted" && item.why])
          .sort(),
      ).toEqual(ids.map((id) => ["deleted", id, "folder"]).sort());
      expect(askText(result.ask[0]!)).toMatch(/^You deleted this note with its folder\./);
    }
  });

  it("keeps the minute of deletes across a restart", async () => {
    const { h, ids } = await pages(["One", "Two", "Three", "Four", "Five"]);
    await remove(h, [`${GENERAL}/One.md`, `${GENERAL}/Two.md`]);
    h.timers.advance(DELETE_GRACE);
    await settle();
    await h.engine.sync();
    expect(h.neon.count("trashPage")).toBe(2);
    h.restart();
    await h.engine.load();
    await remove(h, [`${GENERAL}/Three.md`, `${GENERAL}/Four.md`]);
    h.timers.advance(DELETE_GRACE);
    await settle();

    const result = await h.engine.sync();

    expect(h.neon.count("trashPage")).toBe(2);
    expect(result.ask.map((item) => item.pageId).sort()).toEqual([ids[2], ids[3]].sort());
  });

  it("tells it will ask only where the sync then asks", async () => {
    const { h } = await pages(["One", "Two", "Three", "Four"]);
    await remove(
      h,
      ["One", "Two", "Three"].map((title) => `${GENERAL}/${title}.md`),
    );
    h.timers.advance(61_000);
    await settle();
    await remove(h, [`${GENERAL}/Four.md`]);

    const { changes } = await h.engine.localChanges();
    expect(changes.map((change) => change.asks ?? null)).toEqual([null, null, null, null]);

    const result = await h.engine.sync();
    expect(result.ask).toEqual([]);
    expect(h.neon.count("trashPage")).toBe(3);
  });

  it("asks about a page with sub-pages deleted among many as such, and its trash says so", async () => {
    const h = harness();
    const top = h.neon.addPage(h.workspace, { teamspace_id: h.teamspace }, "Top", "t");
    const kids = ["K1", "K2"].map((title) =>
      h.neon.addPage(h.workspace, { parent_id: top }, title, title),
    );
    for (const title of ["A", "B", "C"])
      h.neon.addPage(h.workspace, { teamspace_id: h.teamspace }, title, title);
    await h.engine.sync();
    await remove(
      h,
      ["Top", "A", "B", "C"].map((title) => `${GENERAL}/${title}.md`),
    );
    h.timers.advance(DELETE_GRACE);
    await settle();

    const { changes } = await h.engine.localChanges();
    expect(changes.find((change) => change.path === `${GENERAL}/Top.md`)?.asks).toBe("sub-pages");
    const result = await h.engine.sync();

    const asked = result.ask.find((item) => item.pageId === top)!;
    expect(asked).toEqual(expect.objectContaining({ kind: "deleted-parent", subPages: 2 }));
    expect(askChoices(asked).map((choice) => choice.label)).toContain("Trash with sub-pages");
    expect(askText(asked)).toMatch(/2 sub-pages/);
    expect(kids.map((id) => h.neon.pages.get(id)!.trashed)).toEqual([false, false]);
  });

  it("says, of a missing or moved-out note's page, that a trash takes its sub-pages", async () => {
    for (const how of ["missing", "moved-out"] as const) {
      const h = harness();
      const parent = h.neon.addPage(h.workspace, { teamspace_id: h.teamspace }, "Parent", "p");
      h.neon.addPage(h.workspace, { parent_id: parent }, "Child", "c");
      await h.engine.sync();
      if (how === "missing") h.vault.remove(`${GENERAL}/Parent.md`);
      else {
        await h.vault.rename(`${GENERAL}/Parent.md`, "Mine/Parent.md");
        h.engine.noteRenamed(`${GENERAL}/Parent.md`, "Mine/Parent.md");
        await settle();
      }

      const result = await h.engine.sync();

      const asked = result.ask.find((item) => item.pageId === parent)!;
      expect(asked).toEqual(expect.objectContaining({ kind: how, subPages: 1 }));
      expect(askChoices(asked).map((choice) => choice.label)).toContain("Trash with sub-pages");
      expect(askText(asked)).toMatch(/a sub-page in Neon, which trashing it trashes too/);
    }
  });

  it("tells, before the sync, that it will ask", async () => {
    const { h } = await pages(["One", "Two", "Three", "Four"]);
    await remove(
      h,
      ["One", "Two", "Three", "Four"].map((title) => `${GENERAL}/${title}.md`),
    );

    const { changes } = await h.engine.localChanges();

    expect(changes).toHaveLength(4);
    expect(changes.every((change) => change.asks === "many")).toBe(true);
  });
});
