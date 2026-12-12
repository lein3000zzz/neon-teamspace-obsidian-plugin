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
