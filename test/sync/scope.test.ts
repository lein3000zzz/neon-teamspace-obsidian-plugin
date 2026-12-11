/**
 * "Sync this only": a sync of some notes and folders pulls and pushes their pages alone, and
 * leaves everything else for the next sync of everything, which finds it as it was.
 */

import { describe, expect, it } from "vitest";

import { DELETE_GRACE } from "../../src/sync/engine";
import { harness, settle } from "../fixtures/sync";

const GENERAL = "Neon/Acme/General";

async function threePages() {
  const h = harness();
  const { neon, workspace, teamspace } = h;
  const a = neon.addPage(workspace, { teamspace_id: teamspace }, "Alpha", "Alpha's text");
  const b = neon.addPage(workspace, { teamspace_id: teamspace }, "Beta", "Beta's text");
  const c = neon.addPage(workspace, { parent_id: a }, "Child", "Child's text");
  await h.engine.sync();
  return { h, a, b, c };
}

describe("a sync of some notes alone", () => {
  it("pulls and pushes the chosen note, and leaves the others for the next full sync", async () => {
    const { h, a, b } = await threePages();
    h.neon.edit(a, "Alpha's text\n\nFrom Neon");
    h.neon.edit(b, "Beta's text\n\nFrom Neon");
    await h.vault.write(`${GENERAL}/Beta.md`, "Beta's text\n\nFrom here\n");

    const result = await h.engine.sync("sync", [`${GENERAL}/Alpha.md`]);

    expect(result.errors).toEqual([]);
    expect(h.vault.text(`${GENERAL}/Alpha.md`)).toBe("Alpha's text\n\nFrom Neon\n");
    expect(h.vault.text(`${GENERAL}/Beta.md`)).toBe("Beta's text\n\nFrom here\n");
    expect(h.neon.textOf(b)).toBe("Beta's text\n\nFrom Neon");
    expect(h.neon.count("editMarkdown")).toBe(0);

    // The full sync still finds Beta changed on both sides, and merges it.
    const full = await h.engine.sync();
    expect(full.errors).toEqual([]);
    expect(h.neon.textOf(b)).toContain("From Neon");
    expect(h.neon.textOf(b)).toContain("From here");
    expect(full.pulled.some((change) => change.pageId === a)).toBe(false);
  });

  it("does not count as a sync of everything", async () => {
    const { h } = await threePages();
    const before = h.engine.lastSync;
    h.timers.advance(60_000);

    await h.engine.sync("sync", [`${GENERAL}/Alpha.md`]);

    expect(h.engine.lastSync).toBe(before);
  });

  it("syncs a folder's notes, and new pages Neon put in it, but not the note beside it", async () => {
    const { h, a, c } = await threePages();
    h.neon.edit(a, "Alpha changed");
    h.neon.edit(c, "Child changed");
    h.neon.addPage(h.workspace, { parent_id: a }, "Second child", "New");

    const result = await h.engine.sync("pull", [`${GENERAL}/Alpha`]);

    expect(result.errors).toEqual([]);
    expect(h.vault.text(`${GENERAL}/Alpha/Child.md`)).toBe("Child changed\n");
    expect(h.vault.text(`${GENERAL}/Alpha/Second child.md`)).toBe("New\n");
    expect(h.vault.text(`${GENERAL}/Alpha.md`)).toBe("Alpha's text\n");
  });

  it("creates the chosen new note's page, and no other", async () => {
    const { h } = await threePages();
    await h.vault.write(`${GENERAL}/One.md`, "One\n");
    await h.vault.write(`${GENERAL}/Two.md`, "Two\n");

    const result = await h.engine.sync("sync", [`${GENERAL}/One.md`]);

    expect(result.pushed).toEqual([
      expect.objectContaining({ kind: "created", path: `${GENERAL}/One.md` }),
    ]);
    expect(h.neon.pageByTitle("Two")).toBeUndefined();

    const full = await h.engine.sync();
    expect(full.pushed).toEqual([
      expect.objectContaining({ kind: "created", path: `${GENERAL}/Two.md` }),
    ]);
  });

  it("keeps a rename Neon made to a note it left alone, for the full sync to apply", async () => {
    const { h, b } = await threePages();
    h.neon.rename(b, "Beta in Neon");

    await h.engine.sync("sync", [`${GENERAL}/Alpha.md`]);

    // Left where it was, and not taken for a rename made here.
    expect(h.vault.notes(GENERAL)).toContain(`${GENERAL}/Beta.md`);
    expect(h.neon.count("renamePage")).toBe(0);

    const full = await h.engine.sync();
    expect(full.errors).toEqual([]);
    expect(h.neon.pages.get(b)!.title).toBe("Beta in Neon");
    expect(h.neon.count("renamePage")).toBe(0);
    expect(h.vault.notes(GENERAL)).toContain(`${GENERAL}/Beta in Neon.md`);
  });

  it("keeps a rename made here to a note it left alone, for the full sync to send", async () => {
    const { h, b } = await threePages();
    await h.vault.rename(`${GENERAL}/Beta.md`, `${GENERAL}/Beta here.md`);
    h.engine.noteRenamed(`${GENERAL}/Beta.md`, `${GENERAL}/Beta here.md`);
    await settle();

    await h.engine.sync("sync", [`${GENERAL}/Alpha.md`]);

    expect(h.neon.pages.get(b)!.title).toBe("Beta");
    expect(h.vault.notes(GENERAL)).toContain(`${GENERAL}/Beta here.md`);

    await h.engine.sync();
    expect(h.neon.pages.get(b)!.title).toBe("Beta here");
  });

  it("keeps a delete of a note it left alone, for the full sync to trash", async () => {
    const { h, b } = await threePages();
    h.vault.remove(`${GENERAL}/Beta.md`);
    h.engine.noteDeleted(`${GENERAL}/Beta.md`);
    await settle();
    h.timers.advance(DELETE_GRACE);
    await settle();

    const scoped = await h.engine.sync("sync", [`${GENERAL}/Alpha.md`]);
    expect(h.neon.pages.get(b)!.trashed).toBe(false);
    expect(scoped.ask).toEqual([]);

    const full = await h.engine.sync();
    expect(full.ask).toEqual([]);
    expect(h.neon.pages.get(b)!.trashed).toBe(true);
  });

  it("follows the folder of a workspace Neon renamed", async () => {
    const { h, a } = await threePages();
    h.neon.workspaceList[0]!.name = "Acme Inc";
    h.neon.edit(a, "Alpha moved along");

    const result = await h.engine.sync("pull", [`${GENERAL}/Alpha.md`]);

    expect(result.errors).toEqual([]);
    expect(h.vault.text("Neon/Acme Inc/General/Alpha.md")).toBe("Alpha moved along\n");
  });

  it("syncs everything when the root folder is chosen", async () => {
    const { h, b } = await threePages();
    h.neon.edit(b, "Beta's new text");

    await h.engine.sync("sync", ["Neon"]);

    expect(h.vault.text(`${GENERAL}/Beta.md`)).toBe("Beta's new text\n");
  });

  it("refuses notes outside the root folder, and a device that never synced", async () => {
    const { h } = await threePages();
    const outside = await h.engine.sync("sync", ["Elsewhere/Note.md"]);
    expect(outside.ran).toBe(false);
    expect(outside.errors[0]!.message).toMatch(/Choose notes or folders in Neon/);

    const fresh = harness();
    const first = await fresh.engine.sync("sync", ["Neon/Acme"]);
    expect(first.ran).toBe(false);
    expect(first.errors[0]!.message).toMatch(/Sync everything once/);
  });
});
