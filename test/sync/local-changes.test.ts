import { describe, expect, it } from "vitest";

import { NeonApiError } from "../../src/api/errors";
import { DELETE_GRACE } from "../../src/sync/engine";
import { harness, settle } from "../fixtures/sync";

const GENERAL = "Neon/Acme/General";

async function twoPages() {
  const h = harness();
  const { neon, workspace, teamspace } = h;
  const a = neon.addPage(workspace, { teamspace_id: teamspace }, "Alpha", "Alpha's text here");
  const b = neon.addPage(workspace, { teamspace_id: teamspace }, "Beta", "Beta links to [[Alpha]]");
  await h.engine.sync();
  return { h, a, b };
}

describe("renames and moves made in the vault", () => {
  it("renames the page, from the vault's event", async () => {
    const { h, a } = await twoPages();
    await h.vault.rename(`${GENERAL}/Alpha.md`, `${GENERAL}/Alpha renamed.md`);
    h.engine.noteRenamed(`${GENERAL}/Alpha.md`, `${GENERAL}/Alpha renamed.md`);
    await settle();

    const result = await h.engine.sync();

    expect(result.errors).toEqual([]);
    expect(h.neon.pages.get(a)!.title).toBe("Alpha renamed");
    expect(result.pushed).toEqual([expect.objectContaining({ kind: "renamed", pageId: a })]);
    expect(h.vault.notes()).toEqual([`${GENERAL}/Alpha renamed.md`, `${GENERAL}/Beta.md`]);
  });

  it("moves the page under another, from a move made while Obsidian was closed", async () => {
    const { h, a, b } = await twoPages();
    // No event: the scan finds the note by its text.
    await h.vault.rename(`${GENERAL}/Beta.md`, `${GENERAL}/Alpha/Beta.md`);

    const result = await h.engine.sync();

    expect(result.errors).toEqual([]);
    expect(h.neon.pages.get(b)!.parentId).toBe(a);
    expect(result.pushed).toEqual([expect.objectContaining({ kind: "moved", pageId: b })]);
  });

  it("makes a page of a new folder a note is moved into, then moves the note's page under it", async () => {
    const { h, b } = await twoPages();
    await h.vault.rename(`${GENERAL}/Beta.md`, `${GENERAL}/Projects/Beta.md`);
    h.engine.noteRenamed(`${GENERAL}/Beta.md`, `${GENERAL}/Projects/Beta.md`);
    await settle();

    const result = await h.engine.sync();

    expect(result.errors).toEqual([]);
    const projects = h.neon.pageByTitle("Projects")!;
    expect(h.neon.pages.get(b)!.parentId).toBe(projects.id);
    expect(h.vault.notes()).toEqual([
      `${GENERAL}/Alpha.md`,
      `${GENERAL}/Projects.md`,
      `${GENERAL}/Projects/Beta.md`,
    ]);
  });

  it("puts a new note beside the sub-pages of a page that no longer syncs under that page", async () => {
    const { h, a } = await twoPages();
    h.neon.addPage(h.workspace, { parent_id: a }, "Child", "c");
    await h.engine.sync();
    await h.vault.rename(`${GENERAL}/Alpha.md`, "Archive/Alpha.md");
    h.engine.noteRenamed(`${GENERAL}/Alpha.md`, "Archive/Alpha.md");
    await settle();
    await h.vault.write(`${GENERAL}/Alpha/Sibling.md`, "Next to the child");

    const result = await h.engine.sync();

    expect(result.errors).toEqual([]);
    expect(h.neon.pageByTitle("Sibling")!.parentId).toBe(a);
    expect([...h.neon.pages.values()].filter((page) => page.title === "Alpha")).toHaveLength(1);
    expect(h.vault.notes()).toEqual([
      "Archive/Alpha.md",
      `${GENERAL}/Alpha/Child.md`,
      `${GENERAL}/Alpha/Sibling.md`,
      `${GENERAL}/Beta.md`,
    ]);
  });

  it("keeps a renamed note's suffix-free name when the title stays the same", async () => {
    const { h, a } = await twoPages();
    await h.vault.rename(`${GENERAL}/Alpha.md`, `${GENERAL}/Alpha (3).md`);
    h.engine.noteRenamed(`${GENERAL}/Alpha.md`, `${GENERAL}/Alpha (3).md`);
    await settle();

    await h.engine.sync();

    expect(h.neon.count("renamePage")).toBe(0);
    expect(h.neon.pages.get(a)!.title).toBe("Alpha");
    expect(h.vault.notes()).toContain(`${GENERAL}/Alpha (3).md`);
  });

  it("sends a rename made after Neon renamed the page", async () => {
    const { h, a } = await twoPages();
    h.neon.rename(a, "Alpha in Neon");
    await h.engine.sync();
    expect(h.vault.notes()).toContain(`${GENERAL}/Alpha in Neon.md`);
    await h.vault.rename(`${GENERAL}/Alpha in Neon.md`, `${GENERAL}/Alpha here.md`);
    h.engine.noteRenamed(`${GENERAL}/Alpha in Neon.md`, `${GENERAL}/Alpha here.md`);
    await settle();

    const result = await h.engine.sync();

    expect(result.conflicts).toEqual([]);
    expect(h.neon.pages.get(a)!.title).toBe("Alpha here");
    expect(h.vault.notes()).toContain(`${GENERAL}/Alpha here.md`);
  });

  it("sends a rename made here and takes a move made in Neon, together", async () => {
    const { h, a, b } = await twoPages();
    await h.vault.rename(`${GENERAL}/Beta.md`, `${GENERAL}/Beta here.md`);
    h.engine.noteRenamed(`${GENERAL}/Beta.md`, `${GENERAL}/Beta here.md`);
    await settle();
    h.neon.move(b, { parent_id: a });

    const result = await h.engine.sync();

    expect(result.conflicts).toEqual([]);
    expect(h.neon.pages.get(b)).toEqual(
      expect.objectContaining({ title: "Beta here", parentId: a }),
    );
    expect(h.vault.notes()).toEqual([`${GENERAL}/Alpha.md`, `${GENERAL}/Alpha/Beta here.md`]);
  });

  it("moves a note back when Neon refuses to put a page under its own sub-page", async () => {
    const { h, a } = await twoPages();
    h.neon.addPage(h.workspace, { parent_id: a }, "Child", "c");
    await h.engine.sync();
    await h.vault.rename(`${GENERAL}/Alpha.md`, `${GENERAL}/Alpha/Child/Alpha.md`);
    h.engine.noteRenamed(`${GENERAL}/Alpha.md`, `${GENERAL}/Alpha/Child/Alpha.md`);
    await settle();

    const result = await h.engine.sync();

    expect(result.errors).toEqual([expect.objectContaining({ code: "cycle", pageId: a })]);
    expect(h.vault.notes()).toEqual([
      `${GENERAL}/Alpha.md`,
      `${GENERAL}/Alpha/Child.md`,
      `${GENERAL}/Beta.md`,
    ]);
    const again = await h.engine.sync();
    expect(again.errors).toEqual([]);
    expect(again.pushed).toEqual([]);
  });

  it("keeps a rename Neon did not answer, and sends it again at the next sync", async () => {
    const { h, a } = await twoPages();
    await h.vault.rename(`${GENERAL}/Alpha.md`, `${GENERAL}/Roadmap.md`);
    h.engine.noteRenamed(`${GENERAL}/Alpha.md`, `${GENERAL}/Roadmap.md`);
    await settle();
    for (let i = 0; i < 5; i += 1)
      h.neon.fault("renamePage", {
        kind: "error",
        error: new NeonApiError(0, "unreachable", "Neon did not answer."),
      });

    const first = await h.engine.sync();

    expect(first.errors).toEqual([expect.objectContaining({ pageId: a })]);
    expect(h.vault.notes()).toEqual([`${GENERAL}/Beta.md`, `${GENERAL}/Roadmap.md`]);
    const second = await h.engine.sync();
    expect(second.errors).toEqual([]);
    expect(h.neon.pages.get(a)!.title).toBe("Roadmap");
    expect(h.vault.notes()).toEqual([`${GENERAL}/Beta.md`, `${GENERAL}/Roadmap.md`]);
  });

  it("sends only the rename again when Neon took the move before it", async () => {
    const { h, a, b } = await twoPages();
    await h.vault.rename(`${GENERAL}/Beta.md`, `${GENERAL}/Alpha/Beta here.md`);
    h.engine.noteRenamed(`${GENERAL}/Beta.md`, `${GENERAL}/Alpha/Beta here.md`);
    await settle();
    for (let i = 0; i < 5; i += 1)
      h.neon.fault("renamePage", {
        kind: "error",
        error: new NeonApiError(503, "unavailable", "Try again later."),
      });

    await h.engine.sync();
    expect(h.neon.pages.get(b)!.parentId).toBe(a);
    const moves = h.neon.count("movePage");
    const second = await h.engine.sync();

    expect(second.errors).toEqual([]);
    expect(h.neon.count("movePage")).toBe(moves);
    expect(h.neon.pages.get(b)).toEqual(
      expect.objectContaining({ title: "Beta here", parentId: a }),
    );
    expect(h.vault.notes()).toEqual([`${GENERAL}/Alpha.md`, `${GENERAL}/Alpha/Beta here.md`]);
  });

  it("takes Neon's name when both renamed the page", async () => {
    const { h, a } = await twoPages();
    await h.vault.rename(`${GENERAL}/Alpha.md`, `${GENERAL}/Mine.md`);
    h.engine.noteRenamed(`${GENERAL}/Alpha.md`, `${GENERAL}/Mine.md`);
    await settle();
    h.neon.rename(a, "Theirs");

    const result = await h.engine.sync();

    expect(h.neon.pages.get(a)!.title).toBe("Theirs");
    expect(h.vault.notes()).toEqual([`${GENERAL}/Beta.md`, `${GENERAL}/Theirs.md`]);
    expect(result.conflicts).toEqual([expect.objectContaining({ reason: "renamed-both" })]);
  });

  it("moves a note back when Neon refuses the move", async () => {
    const { h, b } = await twoPages();
    const other = h.neon.addWorkspace("Other");
    h.neon.addTeamspace(other, "Team");
    h.settings.workspaces.push(other);
    h.neon.addPage(other, { teamspace_id: h.neon.teamspaceList.get(other)![0]!.id }, "There", "x");
    await h.engine.sync();
    await h.vault.rename(`${GENERAL}/Beta.md`, "Neon/Other/Team/Beta.md");
    h.engine.noteRenamed(`${GENERAL}/Beta.md`, "Neon/Other/Team/Beta.md");
    await settle();

    const result = await h.engine.sync();

    expect(result.errors).toEqual([expect.objectContaining({ pageId: b })]);
    expect(h.vault.notes()).toContain(`${GENERAL}/Beta.md`);
    expect(h.neon.pages.get(b)!.workspaceId).toBe(h.workspace);
  });

  it("keeps links right when Neon renames the page they name", async () => {
    const { h, a, b } = await twoPages();
    // Beta's link is a mention of Alpha in Neon.
    h.neon.edit(b, `Beta links to @[Alpha](page:${a})`);
    await h.engine.sync();
    expect(h.vault.text(`${GENERAL}/Beta.md`)).toBe("Beta links to [[Alpha]]\n");

    h.neon.rename(a, "Alpha prime");
    await h.engine.sync();

    expect(h.vault.text(`${GENERAL}/Beta.md`)).toBe("Beta links to [[Alpha prime|Alpha]]\n");
    // Nothing goes back to Neon for it.
    expect(h.neon.count("editMarkdown")).toBe(0);
  });

  it("names a note Neon renamed while its move waits for a folder's page, and sends a later rename", async () => {
    const { h, a } = await twoPages();
    const local = h.neon.addPage(h.workspace, { teamspace_id: h.teamspace }, "Local", "l");
    h.neon.addPage(h.workspace, { parent_id: local }, "Kid", "k");
    await h.engine.sync();
    await h.vault.rename(`${GENERAL}/Alpha.md`, `${GENERAL}/Local/Alpha.md`);
    h.engine.noteRenamed(`${GENERAL}/Alpha.md`, `${GENERAL}/Local/Alpha.md`);
    await settle();
    // Neon renames the page, and trashes the one whose folder it went into.
    h.neon.rename(a, "Alpha in Neon");
    h.neon.trash(local);

    const first = await h.engine.sync();
    expect(first.errors).toEqual([]);
    expect(h.vault.notes()).toContain(`${GENERAL}/Local/Alpha in Neon.md`);

    await h.vault.rename(`${GENERAL}/Local/Alpha in Neon.md`, `${GENERAL}/Mine.md`);
    h.engine.noteRenamed(`${GENERAL}/Local/Alpha in Neon.md`, `${GENERAL}/Mine.md`);
    await settle();
    const second = await h.engine.sync();

    // The later rename is the person's alone, and goes to Neon.
    expect(second.conflicts).toEqual([]);
    expect(h.neon.pages.get(a)!.title).toBe("Mine");
  });

  it("stops syncing a note moved out of the root folder, and offers to trash its page", async () => {
    const { h, a } = await twoPages();
    await h.vault.rename(`${GENERAL}/Alpha.md`, "Archive/Alpha.md");
    h.engine.noteRenamed(`${GENERAL}/Alpha.md`, "Archive/Alpha.md");
    await settle();

    const result = await h.engine.sync();

    expect(result.ask).toEqual([
      { kind: "moved-out", pageId: a, path: "Archive/Alpha.md", title: "Alpha" },
    ]);
    expect(h.neon.pages.get(a)!.trashed).toBe(false);
    // The page is not pulled again beside the note the person keeps.
    expect(h.vault.notes()).toEqual(["Archive/Alpha.md", `${GENERAL}/Beta.md`]);

    await h.engine.resolve(result.ask[0]!, "trash");
    expect(h.neon.pages.get(a)!.trashed).toBe(true);
    expect(await h.engine.askList()).toEqual([]);
  });
});

describe("a note moved out of the root folder and back", () => {
  async function move(h: Awaited<ReturnType<typeof twoPages>>["h"], from: string, to: string) {
    await h.vault.rename(from, to);
    h.engine.noteRenamed(from, to);
    await settle();
  }

  it("syncs as it did when it comes back before the next sync", async () => {
    const { h, a } = await twoPages();
    await move(h, `${GENERAL}/Alpha.md`, "Archive/Alpha.md");
    await move(h, "Archive/Alpha.md", "Elsewhere/Alpha.md");
    await move(h, "Elsewhere/Alpha.md", `${GENERAL}/Alpha.md`);
    await h.vault.write(`${GENERAL}/Alpha.md`, "Alpha's text here\n\nMore\n");

    const result = await h.engine.sync();

    expect(result.errors).toEqual([]);
    expect(result.ask).toEqual([]);
    expect(h.neon.count("createPage")).toBe(0);
    expect(h.neon.count("renamePage")).toBe(0);
    expect(h.neon.textOf(a)).toBe("Alpha's text here\n\nMore");
    expect(h.vault.notes()).toEqual([`${GENERAL}/Alpha.md`, `${GENERAL}/Beta.md`]);
  });

  it("syncs as it did when it comes back after a sync asked about it", async () => {
    const { h, a } = await twoPages();
    await move(h, `${GENERAL}/Alpha.md`, "Archive/Alpha.md");
    expect((await h.engine.sync()).ask).toEqual([
      expect.objectContaining({ kind: "moved-out", pageId: a }),
    ]);
    await move(h, "Archive/Alpha.md", "Archive/Old/Alpha.md");
    await move(h, "Archive/Old/Alpha.md", `${GENERAL}/Alpha back.md`);

    const result = await h.engine.sync();

    expect(result.errors).toEqual([]);
    expect(result.ask).toEqual([]);
    expect(await h.engine.askList()).toEqual([]);
    expect(h.neon.count("createPage")).toBe(0);
    expect(h.neon.pages.size).toBe(2);
    expect(h.neon.pages.get(a)!.title).toBe("Alpha back");
    expect(h.vault.notes()).toEqual([`${GENERAL}/Alpha back.md`, `${GENERAL}/Beta.md`]);
  });

  it("stays the person's once they answered the question", async () => {
    const { h, a } = await twoPages();
    await move(h, `${GENERAL}/Alpha.md`, "Archive/Alpha.md");
    const asked = await h.engine.sync();
    await h.engine.resolve(asked.ask[0]!, "keep");
    await move(h, "Archive/Alpha.md", `${GENERAL}/Alpha copy.md`);

    await h.engine.sync();

    // A note of the person's own, now: a page of its own, and the first stays as it was.
    expect(h.neon.pageByTitle("Alpha copy")).toBeDefined();
    expect(h.neon.pages.get(a)!.title).toBe("Alpha");
  });
});

describe("deletes made in the vault", () => {
  it("trashes the page at the next sync once the grace passed", async () => {
    const { h, a } = await twoPages();
    h.vault.remove(`${GENERAL}/Alpha.md`);
    h.engine.noteDeleted(`${GENERAL}/Alpha.md`);
    await settle();

    // Within the grace, nothing goes to the trash.
    const early = await h.engine.sync();
    expect(h.neon.pages.get(a)!.trashed).toBe(false);
    expect(early.ask).toEqual([]);

    h.timers.advance(DELETE_GRACE);
    await settle();
    const result = await h.engine.sync();

    expect(h.neon.pages.get(a)!.trashed).toBe(true);
    expect(result.pushed).toEqual([expect.objectContaining({ kind: "trashed", pageId: a })]);
    expect(result.ask).toEqual([]);
  });

  it("is cancelled by an undo within the grace", async () => {
    const { h, a } = await twoPages();
    const text = h.vault.text(`${GENERAL}/Alpha.md`)!;
    h.vault.remove(`${GENERAL}/Alpha.md`);
    h.engine.noteDeleted(`${GENERAL}/Alpha.md`);
    await settle();
    h.timers.advance(DELETE_GRACE / 2);
    await h.vault.write(`${GENERAL}/Alpha.md`, text);
    h.engine.noteCreated(`${GENERAL}/Alpha.md`);
    await settle();
    h.timers.advance(DELETE_GRACE);
    await settle();

    await h.engine.sync();

    expect(h.neon.pages.get(a)!.trashed).toBe(false);
    expect(h.neon.count("trashPage")).toBe(0);
  });

  it("asks about a note missing at a sync, and does what the person chooses", async () => {
    const { h, a, b } = await twoPages();
    h.vault.remove(`${GENERAL}/Alpha.md`);
    h.vault.remove(`${GENERAL}/Beta.md`);

    const result = await h.engine.sync();

    expect(result.ask.map((item) => [item.kind, item.pageId])).toEqual([
      ["missing", a],
      ["missing", b],
    ]);
    expect(h.neon.count("trashPage")).toBe(0);

    await h.engine.resolve(result.ask[0]!, "restore");
    expect(h.vault.text(`${GENERAL}/Alpha.md`)).toBe("Alpha's text here\n");
    await h.engine.resolve(result.ask[1]!, "unlink");
    expect(await h.engine.askList()).toEqual([]);

    const after = await h.engine.sync();
    expect(after.ask).toEqual([]);
    expect(h.vault.notes()).toEqual([`${GENERAL}/Alpha.md`]);
    expect(h.neon.pages.get(b)!.trashed).toBe(false);
  });

  it("settles the question about a missing note the person put back", async () => {
    const { h } = await twoPages();
    const text = h.vault.text(`${GENERAL}/Alpha.md`)!;
    h.vault.remove(`${GENERAL}/Alpha.md`);
    expect((await h.engine.sync()).ask).toHaveLength(1);

    await h.vault.write(`${GENERAL}/Alpha.md`, text);
    const result = await h.engine.sync();

    expect(result.ask).toEqual([]);
    expect(h.neon.count("trashPage")).toBe(0);
  });

  it("always asks before trashing a page with sub-pages", async () => {
    const { h, a } = await twoPages();
    h.neon.addPage(h.workspace, { parent_id: a }, "Child", "c");
    await h.engine.sync();
    h.vault.remove(`${GENERAL}/Alpha.md`);
    h.engine.noteDeleted(`${GENERAL}/Alpha.md`);
    await settle();
    // The panel tells beforehand that it will ask.
    expect((await h.engine.localChanges()).changes).toEqual([
      expect.objectContaining({ pageId: a, kinds: ["deleted"], asks: "sub-pages" }),
    ]);
    h.timers.advance(DELETE_GRACE);
    await settle();

    const result = await h.engine.sync();

    expect(h.neon.pages.get(a)!.trashed).toBe(false);
    expect(result.ask).toEqual([expect.objectContaining({ kind: "deleted-parent", pageId: a })]);
    await h.engine.resolve(result.ask[0]!, "trash");
    expect(h.neon.pages.get(a)!.trashed).toBe(true);

    // The sub-page follows into the trash at the next sync.
    await h.engine.sync();
    expect(h.vault.notes()).toEqual([`${GENERAL}/Beta.md`]);
  });

  for (const when of ["within the grace", "after the grace"]) {
    it(`renames the page of a note renamed onto a deleted note's name, ${when}`, async () => {
      const { h, a, b } = await twoPages();
      h.vault.remove(`${GENERAL}/Alpha.md`);
      h.engine.noteDeleted(`${GENERAL}/Alpha.md`);
      await settle();
      if (when === "after the grace") {
        h.timers.advance(DELETE_GRACE);
        await settle();
      }
      await h.vault.rename(`${GENERAL}/Beta.md`, `${GENERAL}/Alpha.md`);
      h.engine.noteRenamed(`${GENERAL}/Beta.md`, `${GENERAL}/Alpha.md`);
      await settle();
      const alpha = h.neon.textOf(a);

      const first = await h.engine.sync();
      h.timers.advance(DELETE_GRACE);
      await settle();
      const second = await h.engine.sync();

      expect([...first.errors, ...second.errors]).toEqual([]);
      expect([...first.ask, ...second.ask]).toEqual([]);
      expect(h.neon.pages.get(b)!.title).toBe("Alpha");
      expect(h.neon.textOf(b)).toBe("Beta links to [[Alpha]]");
      expect(h.neon.pages.get(a)!.trashed).toBe(true);
      expect(h.neon.textOf(a)).toBe(alpha);
      expect(h.neon.calls.filter((call) => call === `editMarkdown ${a}`)).toEqual([]);
      expect(h.vault.notes()).toEqual([`${GENERAL}/Alpha.md`]);
    });
  }

  it("trashes a deleted note's page when a sync of that path alone finds another note there", async () => {
    const h = harness();
    const parent = h.neon.addPage(h.workspace, { teamspace_id: h.teamspace }, "Gamma", "g");
    const nine = h.neon.addPage(h.workspace, { parent_id: parent }, "Nine", "Nine's text");
    const other = h.neon.addPage(h.workspace, { teamspace_id: h.teamspace }, "Other", "Other's");
    await h.engine.sync();
    h.vault.remove(`${GENERAL}/Gamma/Nine.md`);
    h.engine.noteDeleted(`${GENERAL}/Gamma/Nine.md`);
    await settle();
    await h.vault.rename(`${GENERAL}/Other.md`, `${GENERAL}/Gamma/Nine.md`);
    h.engine.noteRenamed(`${GENERAL}/Other.md`, `${GENERAL}/Gamma/Nine.md`);
    await settle();
    h.timers.advance(DELETE_GRACE);
    await settle();

    await h.engine.sync("sync", [`${GENERAL}/Gamma/Nine.md`]);
    const next = await h.engine.sync();

    expect(h.neon.pages.get(nine)!.trashed).toBe(true);
    expect(h.neon.pages.get(other)).toEqual(
      expect.objectContaining({ title: "Nine", parentId: parent }),
    );
    expect(next.ask).toEqual([]);
  });

  it("takes a note renamed onto a deleted note's path while Obsidian was closed for its own", async () => {
    const { h, a, b } = await twoPages();
    const alpha = h.neon.textOf(a);
    // Beta is renamed with no event, then Alpha deleted, and Beta renamed onto Alpha's name.
    await h.vault.rename(`${GENERAL}/Beta.md`, `${GENERAL}/Elsewhere.md`);
    h.vault.remove(`${GENERAL}/Alpha.md`);
    h.engine.noteDeleted(`${GENERAL}/Alpha.md`);
    await settle();
    await h.vault.rename(`${GENERAL}/Elsewhere.md`, `${GENERAL}/Alpha.md`);
    h.engine.noteRenamed(`${GENERAL}/Elsewhere.md`, `${GENERAL}/Alpha.md`);
    await settle();
    h.timers.advance(DELETE_GRACE);
    await settle();

    const result = await h.engine.sync();

    expect(result.ask).toEqual([]);
    expect(h.neon.textOf(a)).toBe(alpha);
    expect(h.neon.calls).not.toContain(`editMarkdown ${a}`);
    expect(h.neon.pages.get(a)!.trashed).toBe(true);
    expect(h.neon.pages.get(b)!.title).toBe("Alpha");
  });

  it("still cancels a delete when the deleted note is renamed back onto its path", async () => {
    const { h, a } = await twoPages();
    const text = h.vault.text(`${GENERAL}/Alpha.md`)!;
    h.vault.remove(`${GENERAL}/Alpha.md`);
    h.engine.noteDeleted(`${GENERAL}/Alpha.md`);
    await settle();
    // It comes back from outside the root folder, where another tool had put it.
    await h.vault.write("Elsewhere/Alpha.md", text);
    await h.vault.rename("Elsewhere/Alpha.md", `${GENERAL}/Alpha.md`);
    h.engine.noteRenamed("Elsewhere/Alpha.md", `${GENERAL}/Alpha.md`);
    await settle();
    h.timers.advance(DELETE_GRACE);
    await settle();

    await h.engine.sync();

    expect(h.neon.pages.get(a)!.trashed).toBe(false);
  });

  it("keeps no record of the vault's changes on a device that does not sync", async () => {
    const { h } = await twoPages();
    h.settings.syncs = false;
    h.vault.remove(`${GENERAL}/Alpha.md`);
    h.engine.noteDeleted(`${GENERAL}/Alpha.md`);
    await settle();
    h.timers.advance(DELETE_GRACE);
    await settle();
    h.settings.syncs = true;

    const result = await h.engine.sync();

    expect(h.neon.count("trashPage")).toBe(0);
    expect(result.ask).toEqual([expect.objectContaining({ kind: "missing" })]);
  });

  it("asks again, rather than trashing, when the plugin stopped within the grace", async () => {
    const { h, a } = await twoPages();
    h.vault.remove(`${GENERAL}/Alpha.md`);
    h.engine.noteDeleted(`${GENERAL}/Alpha.md`);
    await settle();
    h.restart();
    h.timers.advance(DELETE_GRACE);

    const result = await h.engine.sync();

    expect(h.neon.pages.get(a)!.trashed).toBe(false);
    expect(result.ask).toEqual([expect.objectContaining({ kind: "missing", pageId: a })]);
  });
});
