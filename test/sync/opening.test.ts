/**
 * A note open in an editor that has not loaded it yet: as Obsidian reopens its tabs as it
 * starts, the editor is empty for a moment, its view already on the note; as a tab that showed
 * another note opens this one, it still holds the other's text for a moment; and a file changed
 * outside the editor is read again a moment later. Its text is not the note's: the vault's
 * changes, a sync's push, a pull into the note and a conflict's older text sent after all never
 * take it as the note, or write through it. And nothing reads the vault before it is ready.
 */

import { describe, expect, it } from "vitest";

import { SyncStopped } from "../../src/sync/engine";
import { harness, settle } from "../fixtures/sync";
import type { MemoryEditor } from "../fixtures/vault";

const NOTES = "Neon/Acme/General/Notes.md";
const TEXT = "The first paragraph\n\nThe second paragraph";

async function synced(text = TEXT) {
  const h = harness();
  const id = h.neon.addPage(h.workspace, { teamspace_id: h.teamspace }, "Notes", text);
  await h.engine.sync();
  return { h, id, note: h.vault.text(NOTES)! };
}

/** The ways an editor holds nothing of its note yet. */
const loadings: Array<[string, (editor: MemoryEditor) => void]> = [
  [
    "tells it has not loaded the note",
    (editor) => {
      editor.buffer = "";
      editor.loading = true;
    },
  ],
  [
    "still holds the note it showed before",
    (editor) => {
      editor.buffer = "Another note's text\n";
      editor.stored = "Another note's text\n";
    },
  ],
  [
    "has not read the file since it changed",
    (editor) => {
      editor.buffer = "An older text of the note\n";
      editor.stored = "An older text of the note\n";
    },
  ],
];

/** The editor shows the note at last, as the file has it. */
function loaded(editor: MemoryEditor, text: string): void {
  editor.loading = false;
  editor.buffer = text;
  editor.stored = text;
}

for (const [how, loading] of loadings) {
  describe(`an editor that ${how}`, () => {
    it("is no change to the note", async () => {
      const { h } = await synced();
      loading(h.vault.open(NOTES));

      expect(await h.engine.localChanges()).toEqual({ fresh: false, changes: [] });
    });

    it("sends nothing at a sync, which leaves the page and the note as they were", async () => {
      const { h, id, note } = await synced();
      const editor = h.vault.open(NOTES);
      loading(editor);

      const result = await h.engine.sync();

      expect(result.errors).toEqual([]);
      expect(result.pushed).toEqual([]);
      expect(h.neon.count("editMarkdown")).toBe(0);
      expect(h.neon.textOf(id)).toBe(TEXT);
      expect(h.vault.text(NOTES)).toBe(note);
      expect(editor.applied).toEqual([]);
      loaded(editor, note);
      expect((await h.engine.localChanges()).changes).toEqual([]);
      expect((await h.engine.sync()).pushed).toEqual([]);
    });

    it("takes no pull: Neon's change waits until the editor shows the note", async () => {
      const { h, id, note } = await synced();
      const editor = h.vault.open(NOTES);
      loading(editor);
      h.neon.edit(id, `${TEXT}\n\nA teammate's paragraph`);

      const result = await h.engine.sync();

      expect(result.errors).toEqual([]);
      expect(result.pushed).toEqual([]);
      expect(result.waiting).toEqual([NOTES]);
      expect(editor.applied).toEqual([]);
      expect(h.vault.text(NOTES)).toBe(note);
      loaded(editor, note);
      const after = await h.engine.sync();
      expect(after.errors).toEqual([]);
      expect(after.pulled).toEqual([expect.objectContaining({ kind: "updated", path: NOTES })]);
      expect(editor.text()).toBe(`${TEXT}\n\nA teammate's paragraph\n`);
      expect(h.neon.textOf(id)).toBe(`${TEXT}\n\nA teammate's paragraph`);
    });

    it("takes no conflict's older text until it shows the note", async () => {
      const { h, id } = await synced("Version one");
      h.neon.edit(id, "Version two");
      await h.engine.sync();
      await h.vault.write(NOTES, "Version one\n");
      await h.engine.sync();
      const [conflict] = await h.engine.conflicts();
      const note = h.vault.text(NOTES)!;
      const editor = h.vault.open(NOTES);
      loading(editor);

      await expect(h.engine.acceptStale(conflict!.id)).rejects.toThrow(
        /still loading in its editor/,
      );
      expect(editor.applied).toEqual([]);
      expect(h.vault.text(NOTES)).toBe(note);
      expect(await h.engine.conflicts()).toHaveLength(1);
      loaded(editor, note);
      await h.engine.acceptStale(conflict!.id);
      expect(editor.text()).toBe("Version one\n");
    });
  });
}

describe("an editor empty over an empty note", () => {
  it("is the note, which a pull writes through", async () => {
    const { h, id } = await synced("");
    const editor = h.vault.open(NOTES);
    h.neon.edit(id, "Written in Neon");

    const result = await h.engine.sync();

    expect(result.errors).toEqual([]);
    expect(editor.text()).toBe("Written in Neon\n");
    expect(editor.applied).toHaveLength(1);
  });
});

describe("a vault Obsidian is still opening", () => {
  it("is neither looked at nor synced until it is ready", async () => {
    const { h, id } = await synced();
    let open = (): void => undefined;
    const gate = new Promise<void>((done) => {
      open = done;
    });
    h.ready.wait = () => gate;
    await h.vault.write(NOTES, `${TEXT}\n\nTyped\n`);
    const reads = h.vault.reads.length;
    const calls = h.neon.calls.length;
    const done: string[] = [];
    const look = h.engine.localChanges().finally(() => done.push("look"));
    const sync = h.engine.sync().finally(() => done.push("sync"));
    await settle();

    expect(done).toEqual([]);
    expect(h.vault.reads.length).toBe(reads);
    expect(h.neon.calls.length).toBe(calls);
    open();
    expect((await look).changes).toEqual([expect.objectContaining({ path: NOTES })]);
    expect((await sync).pushed).toEqual([expect.objectContaining({ kind: "merged" })]);
    expect(h.neon.textOf(id)).toBe(`${TEXT}\n\nTyped`);
  });

  it("keeps the conflicts kept, whose copies it looks for once it is ready", async () => {
    const { h, id } = await synced("Version one");
    h.neon.edit(id, "Version two");
    await h.engine.sync();
    await h.vault.write(NOTES, "Version one\n");
    await h.engine.sync();
    expect(await h.engine.conflicts()).toHaveLength(1);
    // Obsidian starts again: until the vault is ready, it lists no file.
    let open = (): void => undefined;
    h.ready.wait = () =>
      new Promise<void>((done) => {
        open = done;
      });
    const engine = h.restart();
    const exists = h.vault.exists.bind(h.vault);
    let listed = false;
    h.vault.exists = (path) => (listed ? exists(path) : Promise.resolve(false));
    const conflicts = engine.conflicts();
    await settle();
    listed = true;
    open();

    expect(await conflicts).toHaveLength(1);
    h.ready.wait = () => Promise.resolve();
    expect(await h.restart().conflicts()).toHaveLength(1);
  });

  it("is not synced at all when the plugin stops before it is ready", async () => {
    const { h } = await synced();
    let open = (): void => undefined;
    h.ready.wait = () =>
      new Promise<void>((done) => {
        open = done;
      });
    const calls = h.neon.calls.length;
    const sync = h.engine.sync();
    await settle();
    h.engine.stop();
    open();

    const result = await sync;

    expect(result.ran).toBe(false);
    expect(result.errors).toEqual([{ message: new SyncStopped().message }]);
    expect(h.neon.calls.length).toBe(calls);
  });
});
