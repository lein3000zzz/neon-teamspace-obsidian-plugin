/**
 * Creates whose answers never came: sent again with their keys at the next sync, wherever the
 * note went meanwhile and whatever it holds now, they make one page, bound to the note.
 */

import { describe, expect, it } from "vitest";

import { NeonApiError } from "../../src/api/errors";
import { harness, settle, type Harness } from "../fixtures/sync";

const GENERAL = "Neon/Acme/General";

/** A synced workspace with a new note whose create Neon makes and whose answer is lost. */
async function lostCreate(): Promise<Harness> {
  const h = harness();
  h.neon.addPage(h.workspace, { teamspace_id: h.teamspace }, "Existing", "x");
  await h.engine.sync();
  await h.vault.write(`${GENERAL}/New.md`, "Fresh\n");
  for (let i = 0; i < 5; i += 1) h.neon.fault("createPage", { kind: "lose" });
  const result = await h.engine.sync();
  expect(result.errors).toHaveLength(1);
  expect(h.neon.pages.size).toBe(2);
  return h;
}

function titled(h: Harness, title: string) {
  return [...h.neon.pages.values()].filter((page) => page.title === title && !page.trashed);
}

describe("a create whose answer was lost", () => {
  it("binds its page to the note edited since, and sends the edit", async () => {
    const h = await lostCreate();
    await h.vault.write(`${GENERAL}/New.md`, "Fresh\n\nAdded later\n");

    const result = await h.engine.sync();
    const again = await h.engine.sync();

    expect(result.errors).toEqual([]);
    expect(titled(h, "New")).toHaveLength(1);
    expect(h.neon.pages.size).toBe(2);
    expect(h.neon.textOf(titled(h, "New")[0]!.id)).toBe("Fresh\n\nAdded later");
    expect(h.vault.notes()).toEqual([`${GENERAL}/Existing.md`, `${GENERAL}/New.md`]);
    expect(again.pushed).toEqual([]);
    expect(again.pulled).toEqual([]);
  });

  it("binds its page to the note renamed since, and sends the rename", async () => {
    const h = await lostCreate();
    await h.vault.rename(`${GENERAL}/New.md`, `${GENERAL}/Renamed.md`);
    h.engine.noteRenamed(`${GENERAL}/New.md`, `${GENERAL}/Renamed.md`);
    await settle();

    const result = await h.engine.sync();
    const again = await h.engine.sync();

    expect(result.errors).toEqual([]);
    expect(h.neon.pages.size).toBe(2);
    expect(titled(h, "Renamed")).toHaveLength(1);
    expect(h.vault.notes()).toEqual([`${GENERAL}/Existing.md`, `${GENERAL}/Renamed.md`]);
    expect(again.pushed).toEqual([]);
    expect(again.pulled).toEqual([]);
  });

  it("follows the note moved while Obsidian was closed, by what it holds", async () => {
    const h = await lostCreate();
    await h.vault.rename(`${GENERAL}/New.md`, `${GENERAL}/Existing/New.md`);

    const result = await h.engine.sync();
    await h.engine.sync();

    expect(result.errors).toEqual([]);
    expect(h.neon.pages.size).toBe(2);
    const page = titled(h, "New")[0]!;
    expect(page.parentId).toBe(titled(h, "Existing")[0]!.id);
    expect(h.vault.notes()).toEqual([`${GENERAL}/Existing.md`, `${GENERAL}/Existing/New.md`]);
  });

  it("pulls no second note of its page in a pull, and binds it at the next sync", async () => {
    const h = await lostCreate();
    await h.vault.write(`${GENERAL}/New.md`, "Fresh\n\nAdded later\n");

    const pulled = await h.engine.sync("pull");
    expect(pulled.pulled).toEqual([]);
    expect(h.vault.notes()).toEqual([`${GENERAL}/Existing.md`, `${GENERAL}/New.md`]);
    expect(h.neon.count("createPage")).toBe(5);

    await h.engine.sync();
    const again = await h.engine.sync();

    expect(h.neon.pages.size).toBe(2);
    expect(h.vault.notes()).toEqual([`${GENERAL}/Existing.md`, `${GENERAL}/New.md`]);
    expect(h.neon.textOf(titled(h, "New")[0]!.id)).toBe("Fresh\n\nAdded later");
    expect(again.pulled).toEqual([]);
  });

  it("keeps waiting while Neon still does not answer, pulling no second note", async () => {
    const h = await lostCreate();
    await h.vault.write(`${GENERAL}/New.md`, "Fresh\n\nAdded later\n");
    for (let i = 0; i < 5; i += 1)
      h.neon.fault("createPage", {
        kind: "error",
        error: new NeonApiError(503, "unavailable", "Try later."),
      });

    const second = await h.engine.sync();
    expect(second.errors).toHaveLength(1);
    expect(h.vault.notes()).toEqual([`${GENERAL}/Existing.md`, `${GENERAL}/New.md`]);

    await h.engine.sync();
    expect(h.neon.pages.size).toBe(2);
    expect(h.vault.notes()).toEqual([`${GENERAL}/Existing.md`, `${GENERAL}/New.md`]);
  });

  it("keeps the note as a conflict when Neon's page and the note both changed since", async () => {
    const h = await lostCreate();
    const id = titled(h, "New")[0]!.id;
    h.neon.edit(id, "Fresh\n\nTeammate's line");
    await h.vault.write(`${GENERAL}/New.md`, "Fresh\n\nMy line\n");

    const result = await h.engine.sync();

    expect(h.neon.pages.size).toBe(2);
    expect(h.neon.textOf(id)).toBe("Fresh\n\nTeammate's line");
    expect(result.conflicts).toEqual([expect.objectContaining({ kind: "copy", pageId: id })]);
    const copy = h.vault.notes("Neon conflicts")[0]!;
    expect(h.vault.text(copy)).toBe("Fresh\n\nMy line\n");
    expect(h.vault.text(`${GENERAL}/New.md`)).toBe("Fresh\n\nTeammate's line\n");
  });

  it("takes Neon's changes into a note left as it was sent", async () => {
    const h = await lostCreate();
    const id = titled(h, "New")[0]!.id;
    h.neon.edit(id, "Fresh\n\nTeammate's line");

    const result = await h.engine.sync();

    expect(result.conflicts).toEqual([]);
    expect(h.neon.pages.size).toBe(2);
    expect(h.vault.text(`${GENERAL}/New.md`)).toBe("Fresh\n\nTeammate's line\n");
    expect((await h.engine.sync()).pushed).toEqual([]);
  });

  it("finds its page by title and place once its key may be forgotten", async () => {
    const h = await lostCreate();
    await h.vault.write(`${GENERAL}/New.md`, "Fresh\n\nAdded later\n");
    h.timers.now += 21 * 60 * 60 * 1000;

    const result = await h.engine.sync();

    expect(result.errors).toEqual([]);
    expect(h.neon.count("createPage")).toBe(5);
    expect(h.neon.pages.size).toBe(2);
    expect(h.neon.textOf(titled(h, "New")[0]!.id)).toBe("Fresh\n\nAdded later");
  });
});
