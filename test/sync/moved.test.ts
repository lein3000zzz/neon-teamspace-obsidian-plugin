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

  it("is a move of a note renamed onto a note deleted moments before, whichever event comes first", async () => {
    for (const createFirst of [false, true]) {
      const h = harness();
      const alpha = h.neon.addPage(
        h.workspace,
        { teamspace_id: h.teamspace },
        "Alpha",
        "Alpha's words",
      );
      const beta = h.neon.addPage(
        h.workspace,
        { teamspace_id: h.teamspace },
        "Beta",
        "Beta's own words",
      );
      await h.engine.sync();
      // Obsidian told of the sync's own writes, which it expected.
      h.engine.own.clear();
      h.vault.remove(`${GENERAL}/Alpha.md`);
      h.engine.noteDeleted(`${GENERAL}/Alpha.md`);
      await settle();
      h.timers.advance(2_000);
      // Beta.md moved onto Alpha.md outside Obsidian: a delete and a create, in either order.
      await h.vault.rename(`${GENERAL}/Beta.md`, `${GENERAL}/Alpha.md`);
      if (createFirst) h.engine.noteCreated(`${GENERAL}/Alpha.md`);
      h.engine.noteDeleted(`${GENERAL}/Beta.md`);
      if (!createFirst) h.engine.noteCreated(`${GENERAL}/Alpha.md`);
      await settle();
      h.timers.advance(DELETE_GRACE);
      await settle();

      await h.engine.sync();

      expect(h.neon.textOf(alpha)).toBe("Alpha's words");
      expect(h.neon.pages.get(alpha)!.trashed).toBe(true);
      expect(h.neon.pages.get(beta)!.trashed).toBe(false);
      expect(h.neon.pages.get(beta)!.title).toBe("Alpha");
      expect(h.neon.count("createPage")).toBe(0);
    }
  });

  it("is a move of a note edited and then moved outside Obsidian, whichever event comes first", async () => {
    for (const createFirst of [false, true]) {
      const h = harness();
      const alpha = h.neon.addPage(
        h.workspace,
        { teamspace_id: h.teamspace },
        "Alpha",
        "The first goal is speed.\n\nThe second goal is calm.",
      );
      await h.engine.sync();
      h.engine.own.clear();
      await h.vault.write(
        `${GENERAL}/Alpha.md`,
        `${h.vault.text(`${GENERAL}/Alpha.md`)!.trimEnd()}\n\nA line not yet synced\n`,
      );
      await h.vault.rename(`${GENERAL}/Alpha.md`, `${GENERAL}/Alpha renamed.md`);
      if (createFirst) h.engine.noteCreated(`${GENERAL}/Alpha renamed.md`);
      h.engine.noteDeleted(`${GENERAL}/Alpha.md`);
      if (!createFirst) h.engine.noteCreated(`${GENERAL}/Alpha renamed.md`);
      await settle();
      h.timers.advance(DELETE_GRACE);
      await settle();

      const result = await h.engine.sync();

      expect(h.neon.pages.get(alpha)!.trashed).toBe(false);
      expect(h.neon.pages.get(alpha)!.title).toBe("Alpha renamed");
      expect(h.neon.textOf(alpha)).toContain("A line not yet synced");
      expect(h.neon.count("createPage")).toBe(0);
      expect(result.ask).toEqual([]);
    }
  });

  it("is the note put back, edited, where it was deleted moments before", async () => {
    const h = harness();
    const alpha = h.neon.addPage(h.workspace, { teamspace_id: h.teamspace }, "Alpha", "Words");
    await h.engine.sync();
    h.engine.own.clear();
    const text = `${h.vault.text(`${GENERAL}/Alpha.md`)!.trimEnd()}\n\nMore\n`;
    h.vault.remove(`${GENERAL}/Alpha.md`);
    h.engine.noteDeleted(`${GENERAL}/Alpha.md`);
    await settle();
    await h.vault.write(`${GENERAL}/Alpha.md`, text);
    h.engine.noteCreated(`${GENERAL}/Alpha.md`);
    await settle();
    h.timers.advance(DELETE_GRACE);
    await settle();

    await h.engine.sync();

    expect(h.neon.pages.get(alpha)!.trashed).toBe(false);
    expect(h.neon.textOf(alpha)).toContain("More");
  });

  it("is the note put back, edited, after its delete's grace, as the panel says", async () => {
    const h = harness();
    const one = h.neon.addPage(h.workspace, { teamspace_id: h.teamspace }, "One", "Words of one");
    await h.engine.sync();
    h.engine.own.clear();
    const text = `${h.vault.text(`${GENERAL}/One.md`)!.trimEnd()}\n\nAn edit not yet synced\n`;
    await h.vault.write(`${GENERAL}/One.md`, text);
    h.vault.remove(`${GENERAL}/One.md`);
    h.engine.noteDeleted(`${GENERAL}/One.md`);
    await settle();
    h.timers.advance(DELETE_GRACE + 5_000);
    await settle();
    await h.vault.write(`${GENERAL}/One.md`, text);
    h.engine.noteCreated(`${GENERAL}/One.md`);
    await settle();

    const { changes } = await h.engine.localChanges();
    expect(changes).toEqual([
      expect.objectContaining({ path: `${GENERAL}/One.md`, kinds: ["changed"] }),
    ]);
    await h.engine.sync();

    expect(h.neon.pages.get(one)!.trashed).toBe(false);
    expect(h.neon.textOf(one)).toContain("An edit not yet synced");
    expect(h.neon.count("createPage")).toBe(0);
  });
});

describe("notes moved and edited while Obsidian was closed", () => {
  it("follows a note renamed and edited, as one alone reads as it", async () => {
    const h = harness();
    const one = h.neon.addPage(
      h.workspace,
      { teamspace_id: h.teamspace },
      "One",
      "The first goal is speed.\n\nThe second goal is calm.",
    );
    h.neon.addPage(h.workspace, { teamspace_id: h.teamspace }, "Other", "Something else entirely");
    await h.engine.sync();
    await h.vault.rename(`${GENERAL}/One.md`, `${GENERAL}/Two.md`);
    await h.vault.write(
      `${GENERAL}/Two.md`,
      `${h.vault.text(`${GENERAL}/Two.md`)!.trimEnd()}\n\nAnd a third goal\n`,
    );

    const result = await h.engine.sync();

    expect(result.ask).toEqual([]);
    expect(h.neon.count("createPage")).toBe(0);
    expect(h.neon.pages.get(one)!.title).toBe("Two");
    expect(h.neon.textOf(one)).toContain("And a third goal");
  });
});

describe("a note moved out of the root folder and back", () => {
  for (const how of ["while Obsidian was closed", "by Finder while it runs"] as const) {
    it(`syncs again as it did, back ${how}`, async () => {
      const h = harness();
      const alpha = h.neon.addPage(
        h.workspace,
        { teamspace_id: h.teamspace },
        "Alpha",
        "Alpha's text",
      );
      await h.engine.sync();
      h.engine.own.clear();
      await h.vault.rename(`${GENERAL}/Alpha.md`, "Archive/Alpha.md");
      h.engine.noteRenamed(`${GENERAL}/Alpha.md`, "Archive/Alpha.md");
      await settle();
      const out = await h.engine.sync();
      expect(out.ask).toEqual([expect.objectContaining({ kind: "moved-out", pageId: alpha })]);
      h.restart();
      await h.engine.load();
      await h.vault.rename("Archive/Alpha.md", `${GENERAL}/Alpha.md`);
      if (how === "by Finder while it runs") {
        h.engine.noteDeleted("Archive/Alpha.md");
        h.engine.noteCreated(`${GENERAL}/Alpha.md`);
        await settle();
      }

      const result = await h.engine.sync();

      expect(h.neon.count("createPage")).toBe(0);
      expect(result.ask).toEqual([]);
      expect(h.neon.pages.get(alpha)!.trashed).toBe(false);
      await h.vault.write(`${GENERAL}/Alpha.md`, "Alpha's text, edited\n");
      await h.engine.sync();
      expect(h.neon.textOf(alpha)).toBe("Alpha's text, edited");
    });
  }

  it("stays out while its moved-out note is still there, a copy back in being another note", async () => {
    const h = harness();
    const alpha = h.neon.addPage(
      h.workspace,
      { teamspace_id: h.teamspace },
      "Alpha",
      "Alpha's text",
    );
    await h.engine.sync();
    await h.vault.rename(`${GENERAL}/Alpha.md`, "Archive/Alpha.md");
    h.engine.noteRenamed(`${GENERAL}/Alpha.md`, "Archive/Alpha.md");
    await settle();
    await h.engine.sync();
    await h.vault.write(`${GENERAL}/Alpha copy.md`, h.vault.text("Archive/Alpha.md")!);

    const result = await h.engine.sync();

    expect(result.ask).toEqual([expect.objectContaining({ kind: "moved-out", pageId: alpha })]);
    expect(h.neon.count("createPage")).toBe(1);
  });

  it("syncs again as it did when moved back edited, while Obsidian was closed", async () => {
    const h = harness();
    const alpha = h.neon.addPage(
      h.workspace,
      { teamspace_id: h.teamspace },
      "Alpha",
      "Alpha's text\n\nA second paragraph",
    );
    await h.engine.sync();
    await h.vault.rename(`${GENERAL}/Alpha.md`, "Archive/Alpha.md");
    h.engine.noteRenamed(`${GENERAL}/Alpha.md`, "Archive/Alpha.md");
    await settle();
    await h.engine.sync();
    h.restart();
    await h.vault.rename("Archive/Alpha.md", `${GENERAL}/Alpha.md`);
    await h.vault.write(
      `${GENERAL}/Alpha.md`,
      `${h.vault.text(`${GENERAL}/Alpha.md`)}\nAdded away\n`,
    );

    const result = await h.engine.sync();

    expect(h.neon.count("createPage")).toBe(0);
    expect(result.ask).toEqual([]);
    expect(h.neon.textOf(alpha)).toContain("Added away");
  });
});

describe("a note deleted as the plugin stopped, in its delete's grace", () => {
  it("is found moved by its text, its create told of no more", async () => {
    const h = harness();
    const alpha = h.neon.addPage(
      h.workspace,
      { teamspace_id: h.teamspace },
      "Alpha",
      "Alpha's words",
    );
    await h.engine.sync();
    h.engine.own.clear();
    // Moved outside Obsidian: the delete is told of, and the plugin stops before the create.
    await h.vault.rename(`${GENERAL}/Alpha.md`, `${GENERAL}/Beta.md`);
    h.engine.noteDeleted(`${GENERAL}/Alpha.md`);
    await settle();
    h.restart();
    h.timers.advance(DELETE_GRACE);

    const result = await h.engine.sync();

    expect(result.ask).toEqual([]);
    expect(h.neon.count("createPage")).toBe(0);
    expect(h.neon.pages.get(alpha)!.title).toBe("Beta");
    expect(h.neon.pages.get(alpha)!.trashed).toBe(false);
  });
});
