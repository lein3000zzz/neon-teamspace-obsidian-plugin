/** Many notes deleted at once, as a folder is: nothing is trashed in Neon without asking. */

import { describe, expect, it } from "vitest";

import { DELETE_GRACE } from "../../src/sync/engine";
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
