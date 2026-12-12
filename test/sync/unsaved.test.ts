/**
 * A note open in an editor whose text differs from its file until Obsidian saves it, 2 s after the
 * editor's last change: the sync wrote through it, or the person emptied it. Its text is the
 * note's all along. While Obsidian writes a note to its file, a sync leaves it for the next: it
 * neither keeps the file's older text as a stale copy, nor sends it, nor writes into the note;
 * and an editor that is saving may hold another note's text, as its tab moved on.
 */

import { describe, expect, it } from "vitest";

import { harness } from "../fixtures/sync";

const NOTES = "Neon/Acme/General/Notes.md";
const TEXT = "The first paragraph\n\nThe second paragraph";

async function synced(text = TEXT) {
  const h = harness();
  const id = h.neon.addPage(h.workspace, { teamspace_id: h.teamspace }, "Notes", text);
  await h.engine.sync();
  return { h, id, note: h.vault.text(NOTES)! };
}

describe("a note the sync wrote through its editor, before Obsidian saves it", () => {
  it("is no stale copy at a sync while Obsidian writes it to the file", async () => {
    const { h, id, note } = await synced();
    const editor = h.vault.open(NOTES);
    h.neon.edit(id, `${TEXT}\n\nA teammate's paragraph`);
    const pull = await h.engine.sync("pull");
    expect(pull.pulled).toEqual([expect.objectContaining({ kind: "updated", path: NOTES })]);
    const pulled = editor.text()!;
    const edits = h.neon.count("editMarkdown");

    // Obsidian saves the editor: it takes its text as written, the file not yet.
    editor.beginSave();
    const result = await h.engine.sync();

    expect(h.vault.text(NOTES)).toBe(note);
    expect(result.errors).toEqual([]);
    expect(result.conflicts).toEqual([]);
    expect(result.waiting).toEqual([NOTES]);
    expect(result.pushed).toEqual([]);
    expect(h.neon.count("editMarkdown")).toBe(edits);
    editor.endSave();
    expect(await h.engine.localChanges()).toEqual({ fresh: false, changes: [] });
    expect((await h.engine.sync()).conflicts).toEqual([]);
    expect(h.vault.text(NOTES)).toBe(pulled);
    expect(h.neon.textOf(id)).toBe(`${TEXT}\n\nA teammate's paragraph`);
  });

  it("is no stale copy at a sync once Neon emptied it", async () => {
    const { h, id, note } = await synced();
    const editor = h.vault.open(NOTES);
    h.neon.edit(id, "");
    const pull = await h.engine.sync("pull");
    expect(pull.pulled).toEqual([expect.objectContaining({ kind: "updated", path: NOTES })]);
    expect(editor.text()).toBe("");

    const result = await h.engine.sync();

    expect(h.vault.text(NOTES)).toBe(note);
    expect(result.errors).toEqual([]);
    expect(result.conflicts).toEqual([]);
    expect(result.waiting).toEqual([]);
    expect(result.pushed).toEqual([]);
    expect(h.neon.textOf(id)).toBe("");
    editor.save();
    expect((await h.engine.sync()).conflicts).toEqual([]);
    expect(h.neon.textOf(id)).toBe("");
  });
});

describe("a note the person emptied in its editor, before Obsidian saves it", () => {
  it("is sent empty", async () => {
    const { h, id } = await synced();
    const editor = h.vault.open(NOTES);
    editor.type("");

    expect((await h.engine.localChanges()).changes).toEqual([
      expect.objectContaining({ path: NOTES }),
    ]);
    const result = await h.engine.sync();

    expect(result.errors).toEqual([]);
    expect(result.pushed).toEqual([expect.objectContaining({ path: NOTES })]);
    expect(h.neon.textOf(id)).toBe("");
  });
});

describe("a note whose editor Obsidian saves as its tab moves to another note", () => {
  it("takes nothing through the editor, whose text Obsidian drops once it wrote the file", async () => {
    const { h, id, note } = await synced();
    const editor = h.vault.open(NOTES);
    editor.type(`${note}\nTyped here\n`);
    h.neon.edit(id, "The first paragraph, edited\n\nThe second paragraph");
    // Obsidian takes the typed text as written, and writes it to the file after.
    editor.beginSave();

    const first = await h.engine.sync();

    expect(first.errors).toEqual([]);
    expect(first.conflicts).toEqual([]);
    expect(first.waiting).toEqual([NOTES]);
    expect(editor.applied).toEqual([]);
    // The file has what Obsidian took, and the tab shows the other note.
    editor.endSave();
    h.vault.editors.delete(NOTES);
    const second = await h.engine.sync();

    expect(second.errors).toEqual([]);
    expect(second.conflicts).toEqual([]);
    expect(h.vault.text(NOTES)).toBe(
      "The first paragraph, edited\n\nThe second paragraph\n\nTyped here\n",
    );
    expect(h.neon.textOf(id)).toBe(
      "The first paragraph, edited\n\nThe second paragraph\n\nTyped here",
    );
    expect((await h.engine.sync()).conflicts).toEqual([]);
  });

  it("takes no conflict's older text until Obsidian saved it", async () => {
    const { h, id } = await synced("Version one");
    h.neon.edit(id, "Version two");
    await h.engine.sync();
    await h.vault.write(NOTES, "Version one\n");
    await h.engine.sync();
    const [conflict] = await h.engine.conflicts();
    const editor = h.vault.open(NOTES);
    editor.beginSave();

    await expect(h.engine.acceptStale(conflict!.id)).rejects.toThrow(/being saved/);
    expect(editor.applied).toEqual([]);
    expect(await h.engine.conflicts()).toHaveLength(1);
    editor.endSave();
    await h.engine.acceptStale(conflict!.id);
    expect(editor.text()).toBe("Version one\n");
  });
});

describe("a tab that moved to the note while Obsidian still writes the note it showed before", () => {
  it("sends nothing of that note's text, and the note waits until the tab has read it", async () => {
    const { h, id, note } = await synced();
    const editor = h.vault.open(NOTES);
    // Before Obsidian 1.15: on this note at once, writing the other, whose text it holds.
    editor.buffer = "Another note's typed text\n";
    editor.stored = "Another note's typed text\n";
    editor.writing = true;
    h.neon.edit(id, `${TEXT}\n\nA teammate's paragraph`);
    const edits = h.neon.count("editMarkdown");

    expect(await h.engine.localChanges()).toEqual({ fresh: false, changes: [] });
    const result = await h.engine.sync();

    expect(result.errors).toEqual([]);
    expect(result.pushed).toEqual([]);
    expect(result.pulled).toEqual([]);
    expect(result.conflicts).toEqual([]);
    expect(result.waiting).toEqual([NOTES]);
    expect(h.neon.count("editMarkdown")).toBe(edits);
    expect(h.neon.textOf(id)).toBe(`${TEXT}\n\nA teammate's paragraph`);
    expect(h.vault.text(NOTES)).toBe(note);
    expect(editor.applied).toEqual([]);
    // The other note written, the tab reads this one.
    editor.writing = false;
    editor.buffer = note;
    editor.stored = note;
    const after = await h.engine.sync();
    expect(after.errors).toEqual([]);
    expect(after.conflicts).toEqual([]);
    expect(after.pulled).toEqual([expect.objectContaining({ kind: "updated", path: NOTES })]);
    expect(editor.text()).toBe(`${TEXT}\n\nA teammate's paragraph\n`);
  });
});

describe("a note the sync wrote through its editor, whose tab closes as Obsidian writes it", () => {
  it("is no stale copy at a sync before the write is done, nor after", async () => {
    const { h, id, note } = await synced();
    const editor = h.vault.open(NOTES);
    h.neon.edit(id, `${TEXT}\n\nA teammate's paragraph`);
    const pull = await h.engine.sync("pull");
    expect(pull.pulled).toEqual([expect.objectContaining({ kind: "updated", path: NOTES })]);
    const pulled = editor.text()!;
    // The tab leaves the workspace, and Obsidian writes the note after.
    h.vault.closeSaving(NOTES);

    const result = await h.engine.sync();

    expect(h.vault.text(NOTES)).toBe(note);
    expect(result.errors).toEqual([]);
    expect(result.conflicts).toEqual([]);
    expect(result.waiting).toEqual([NOTES]);
    expect(result.saving).toEqual([{ path: NOTES, why: "saving" }]);
    expect(result.pushed).toEqual([]);
    expect(await h.engine.localChanges()).toEqual({ fresh: false, changes: [] });
    h.vault.land(NOTES);
    const after = await h.engine.sync();
    expect(after.errors).toEqual([]);
    expect(after.conflicts).toEqual([]);
    expect(after.pushed).toEqual([]);
    expect(after.saving).toEqual([]);
    expect(h.vault.text(NOTES)).toBe(pulled);
    expect(h.neon.textOf(id)).toBe(`${TEXT}\n\nA teammate's paragraph`);
  });
});

describe("a note whose tab closed during a sync while the vault was busy, its save waiting for the vault", () => {
  const TYPED = "The first paragraph, typed\n\nThe second paragraph";

  /**
   * A note the sync reads, clean, then, as it reads the page a teammate added a paragraph to,
   * the person types into the note and closes its tab while the vault is busy: the tab's save
   * waits for the vault, unmarked.
   */
  async function closedAsTheSyncRuns() {
    const { h, id, note } = await synced();
    const editor = h.vault.open(NOTES);
    h.neon.edit(id, `${TEXT}\n\nA teammate's paragraph`);
    const markdown = h.neon.pageMarkdown.bind(h.neon);
    h.neon.pageMarkdown = async (pageId) => {
      const page = await markdown(pageId);
      if (h.vault.editors.has(NOTES)) {
        editor.type(TYPED);
        h.vault.closeQueued(NOTES);
      }
      return page;
    };
    return { h, id, note };
  }

  it("writes nothing until the save wrote the note, and loses neither the typed text nor the teammate's paragraph", async () => {
    const { h, id } = await closedAsTheSyncRuns();

    const first = await h.engine.sync();
    // The vault frees up, and the saves still waiting for it write their notes.
    h.vault.free();

    expect(first.errors).toEqual([]);
    expect(first.pulled).toEqual([]);
    expect(first.conflicts).toEqual([]);
    expect(first.waiting).toEqual([NOTES]);
    expect(h.vault.settles).toBeGreaterThan(0);
    expect(h.vault.text(NOTES)).toBe(TYPED);

    const second = await h.engine.sync();
    expect(second.errors).toEqual([]);
    expect(second.conflicts).toEqual([]);
    expect(h.neon.textOf(id)).toBe(`${TYPED}\n\nA teammate's paragraph`);
    expect(h.vault.text(NOTES)).toBe(`${TYPED}\n\nA teammate's paragraph\n`);
    const third = await h.engine.sync();
    expect([third.errors, third.pulled, third.pushed, third.conflicts]).toEqual([[], [], [], []]);
  });

  it("waits, and the sync says why, while the vault stays too busy to tell", async () => {
    const { h, id, note } = await closedAsTheSyncRuns();
    h.vault.crowded = true;
    const edits = h.neon.count("editMarkdown");

    const first = await h.engine.sync();

    expect(first.errors).toEqual([]);
    expect(first.pulled).toEqual([]);
    expect(first.pushed).toEqual([]);
    expect(first.waiting).toEqual([NOTES]);
    expect(first.saving).toEqual([{ path: NOTES, why: "saving" }]);
    expect(h.neon.count("editMarkdown")).toBe(edits);
    expect(h.vault.text(NOTES)).toBe(note);

    h.vault.crowded = false;
    h.vault.free();
    const second = await h.engine.sync();
    expect(second.errors).toEqual([]);
    expect(second.conflicts).toEqual([]);
    expect(second.saving).toEqual([]);
    expect(h.neon.textOf(id)).toBe(`${TYPED}\n\nA teammate's paragraph`);
    expect(h.vault.text(NOTES)).toBe(`${TYPED}\n\nA teammate's paragraph\n`);
  });
});

describe("a note the vault marks as being written, though it cannot tell whether it is", () => {
  it("waits, and the sync says why, until the vault can tell", async () => {
    const { h, id } = await synced();
    await h.vault.write(NOTES, `${TEXT}\n\nWritten here`);
    h.neon.edit(id, `A teammate's paragraph\n\n${TEXT}`);
    const edits = h.neon.count("editMarkdown");
    h.vault.marked.add(NOTES);

    const first = await h.engine.sync();

    expect(first.errors).toEqual([]);
    expect(first.pushed).toEqual([]);
    expect(first.pulled).toEqual([]);
    expect(first.conflicts).toEqual([]);
    expect(first.waiting).toEqual([NOTES]);
    expect(first.saving).toEqual([{ path: NOTES, why: "marked" }]);
    expect(h.neon.count("editMarkdown")).toBe(edits);
    expect(h.vault.text(NOTES)).toBe(`${TEXT}\n\nWritten here`);

    h.vault.marked.delete(NOTES);
    const second = await h.engine.sync();

    expect(second.errors).toEqual([]);
    expect(second.conflicts).toEqual([]);
    expect(second.waiting).toEqual([]);
    expect(second.saving).toEqual([]);
    expect(h.neon.textOf(id)).toBe(`A teammate's paragraph\n\n${TEXT}\n\nWritten here`);
    expect(h.vault.text(NOTES)).toBe(`A teammate's paragraph\n\n${TEXT}\n\nWritten here\n`);
  });

  it("lists no note that waits for another reason", async () => {
    const { h, id } = await synced();
    await h.vault.write(NOTES, `${TEXT}\n\nWritten here`);
    h.neon.edit(id, `A teammate's paragraph\n\n${TEXT}`);

    const pull = await h.engine.sync("pull");

    expect(pull.waiting).toEqual([NOTES]);
    expect(pull.saving).toEqual([]);
  });
});
