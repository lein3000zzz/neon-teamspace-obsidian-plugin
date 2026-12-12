/**
 * A note open in an editor whose text differs from its file until Obsidian saves it, 2 s after the
 * editor's last change: the sync wrote through it, or the person emptied it. Its text is the
 * note's all along, while Obsidian writes it to the file too: a sync then neither keeps the
 * file's older text as a stale copy, nor sends it.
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
    expect(result.waiting).toEqual([]);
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
