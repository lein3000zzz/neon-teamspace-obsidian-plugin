/**
 * The vault adapter's open notes: a note open in an editor is read and changed through the
 * editor once the editor holds it, typed in or not, saved or not. An editor Obsidian reopens as
 * it starts is empty for a moment, its view already on the note; its text then is not the note's.
 * What tells is the text the view last read from the file or wrote to it, never the view's data,
 * which Obsidian sets to the editor's text a moment after each change to it. While the view saves,
 * the note is busy: read neither way.
 */

import { describe, expect, it, vi } from "vitest";

import { busy, editorText } from "../../src/sync/vault";
import * as obsidian from "../fixtures/obsidian";

vi.mock("obsidian", () => import("../fixtures/obsidian"));

const { ObsidianVault } = await import("../../src/obsidian/vault");

const PATH = "Neon/Acme/General/Welcome.md";
const TEXT = "# Welcome\n\nHello from Neon.\n";
const TYPED = `${TEXT}Typed, not saved yet.\n`;

/**
 * A view on the note, as Obsidian has it once it read the note, unless told otherwise: what it
 * last read or wrote, `saved`, is the file's text, and its data, as Obsidian keeps it 10 ms after
 * the editor's text changed, the editor's text.
 */
function view(
  options: { saved?: string | null; editor?: string; size?: number; path?: string } = {},
): obsidian.MarkdownView {
  const file = new obsidian.TFile(options.path ?? PATH);
  file.stat.size = options.size ?? new TextEncoder().encode(TEXT).byteLength;
  const made = new obsidian.MarkdownView();
  made.file = file;
  made.lastSavedData = options.saved === undefined ? TEXT : options.saved;
  made.editor = new obsidian.FakeEditor(options.editor ?? TEXT);
  made.data = made.lastSavedData === null ? null : made.editor.getValue();
  return made;
}

/**
 * The adapter over an app whose workspace has these views open, and whose files are `files`, the
 * one at PATH `file`.
 */
function vaultWith(
  views: obsidian.MarkdownView[],
  files = new Map<string, string>([[PATH, TEXT]]),
  file = new obsidian.TFile(PATH),
) {
  const app = {
    vault: {
      getFileByPath: (path: string) =>
        files.has(path) ? (path === PATH ? file : new obsidian.TFile(path)) : null,
      read: (file: obsidian.TFile) => Promise.resolve(files.get(file.path)!),
    },
    workspace: {
      getLeavesOfType: (type: string) =>
        type === "markdown" ? views.map((v) => ({ view: v })) : [],
    },
  };
  return new ObsidianVault(app as never);
}

describe("a note open in an editor", () => {
  it("is the editor's text, typed and not saved yet, which changes go through", async () => {
    const open = view({ editor: TYPED });
    const vault = vaultWith([open]);
    const note = vault.openNote(PATH)!;

    expect(note.text()).toBe(TYPED);
    expect(note.saved()).toBe(TEXT);
    expect(await editorText(vault, PATH, note)).toBe(TYPED);
    expect(note.apply([{ from: 2, to: 9, text: "Hello" }])).toBe(true);
    expect(open.editor!.getValue()).toBe("# Hello\n\nHello from Neon.\nTyped, not saved yet.\n");
  });

  it("is the editor's text once the sync changed it, and busy while Obsidian saves it", async () => {
    const open = view();
    const files = new Map([[PATH, TEXT]]);
    const vault = vaultWith([open], files);
    const note = vault.openNote(PATH)!;
    const changed = "# Hello\n\nHello from Neon.\n";

    expect(note.apply([{ from: 2, to: 9, text: "Hello" }])).toBe(true);
    // What Obsidian does 10 ms after the change: its data is the editor's text, the file not yet.
    open.data = open.editor!.getValue();
    expect(busy(vault, PATH, note)).toBe(false);
    expect(await editorText(vault, PATH, note)).toBe(changed);
    // And 2 s after it, the save, which takes the text as written before the file has it.
    open.lastSavedData = changed;
    open.saving = true;
    expect(busy(vault, PATH, note)).toBe(true);
    expect(await editorText(vault, PATH, note)).toBeNull();
    files.set(PATH, changed);
    open.saving = false;
    expect(busy(vault, PATH, note)).toBe(false);
    expect(await editorText(vault, PATH, note)).toBe(changed);
  });

  it("is empty once its editor is emptied, before Obsidian saves it", async () => {
    const open = view({ editor: "" });
    const vault = vaultWith([open]);
    const note = vault.openNote(PATH)!;

    expect(note.text()).toBe("");
    expect(await editorText(vault, PATH, note)).toBe("");
    expect(note.apply([{ from: 0, to: 0, text: "Neon's text\n" }])).toBe(true);
    expect(open.editor!.getValue()).toBe("Neon's text\n");
  });

  it("has no text while its view has not loaded the note, and changes nothing", async () => {
    const open = view({ saved: null, editor: "" });
    const vault = vaultWith([open]);
    const note = vault.openNote(PATH)!;

    expect(note.text()).toBeNull();
    expect(note.saved()).toBeNull();
    expect(await editorText(vault, PATH, note)).toBeNull();
    expect(note.apply([{ from: 0, to: 0, text: "Neon's text" }])).toBe(false);
    expect(open.editor!.transactions).toEqual([]);
    expect(open.editor!.getValue()).toBe("");
  });

  it("has no text once Obsidian emptied its editor to leave it, and the write failed", async () => {
    // Obsidian 1.8.7 to 1.14, as the tab moves on: it empties the editor, and forgets what it
    // read, before it writes the note; the write fails, it puts back what it read, not the
    // editor's text, and the tab stays on the note.
    const open = view({ editor: "" });
    open.data = null;
    const vault = vaultWith([open]);
    const note = vault.openNote(PATH)!;

    expect(note.text()).toBeNull();
    expect(note.saved()).toBe(TEXT);
    expect(await editorText(vault, PATH, note)).toBeNull();
    expect(note.apply([{ from: 0, to: 0, text: "Neon's text\n" }])).toBe(false);
    expect(open.editor!.transactions).toEqual([]);
    expect(open.editor!.getValue()).toBe("");
  });

  it("is not the text a tab still holds of the note it showed before", async () => {
    // A tab that showed another note, on this one now, before it has read it.
    const open = view({ saved: "Another note's text\n", editor: "Another note's text\n" });
    const vault = vaultWith([open]);
    const note = vault.openNote(PATH)!;

    expect(note.text()).toBe("Another note's text\n");
    expect(note.saved()).toBe("Another note's text\n");
    expect(await editorText(vault, PATH, note)).toBeNull();
  });

  it("is not what its view read before the file changed, nor what it writes", async () => {
    // Read, then the file changed, which the view has not read yet; or written, the file not yet.
    const open = view({ saved: "Its text\n", editor: "Its text\n" });
    const vault = vaultWith([open]);
    const note = vault.openNote(PATH)!;

    expect(busy(vault, PATH, note)).toBe(false);
    expect(await editorText(vault, PATH, note)).toBeNull();
    open.saving = true;
    expect(busy(vault, PATH, note)).toBe(true);
    expect(await editorText(vault, PATH, note)).toBeNull();
  });

  it("is busy while a tab that moved to it still writes the note it showed before", async () => {
    // Before Obsidian 1.15, a tab moves to another note at once while a save is under way: it is
    // on this note, writing the other, whose text it holds, until it has read this one.
    const open = view({ saved: "Another note's text\n", editor: "Another note's text\n" });
    open.saving = true;
    const vault = vaultWith([open]);
    const note = vault.openNote(PATH)!;

    expect(busy(vault, PATH, note)).toBe(true);
    expect(await editorText(vault, PATH, note)).toBeNull();
  });

  it("is empty when its editor and its file are", () => {
    const open = view({ saved: "", editor: "", size: 0 });

    expect(vaultWith([open]).openNote(PATH)!.text()).toBe("");
  });

  it("has no text once its view is without an editor, or shows another note", () => {
    const bare = view();
    bare.editor = undefined;
    expect(vaultWith([bare]).openNote(PATH)!.text()).toBeNull();

    const open = view();
    const note = vaultWith([open]).openNote(PATH)!;
    open.file = new obsidian.TFile("Neon/Acme/General/Other.md");
    open.editor!.value = "The other note's text\n";

    expect(note.text()).toBeNull();
    expect(note.saved()).toBeNull();
    expect(note.apply([{ from: 0, to: 3, text: "Not" }])).toBe(false);
    expect(open.editor!.getValue()).toBe("The other note's text\n");
  });

  it("is read from the editor that holds it, when another one is still loading it", () => {
    const loading = view({ saved: null, editor: "" });
    const loaded = view({ editor: `${TEXT}Typed.\n` });

    expect(vaultWith([loading, loaded]).openNote(PATH)!.text()).toBe(`${TEXT}Typed.\n`);
  });

  it("is busy while the vault writes its file, its tab closed or not", () => {
    // As a tab closes, Obsidian takes it off the workspace before it writes the note.
    const file = new obsidian.TFile(PATH);
    const vault = vaultWith([], undefined, file);

    expect(vault.openNote(PATH)).toBeNull();
    expect(vault.writing(PATH)).toBe(false);
    expect(busy(vault, PATH, null)).toBe(false);
    // Obsidian 1.8.7 to 1.12 marks the file as being written; 1.13 on counts the writes.
    file.saving = true;
    expect(busy(vault, PATH, null)).toBe(true);
    file.saving = 0;
    expect(busy(vault, PATH, null)).toBe(false);
    file.saving = 2;
    expect(busy(vault, PATH, null)).toBe(true);

    const open = view();
    file.saving = 1;
    const opened = vaultWith([open], undefined, file);
    expect(busy(opened, PATH, opened.openNote(PATH))).toBe(true);
  });

  it("is left to its file in reading view, which Obsidian saves before it shows", () => {
    const reading = view({ editor: "An older text, from before the file changed\n" });
    reading.mode = "preview";

    expect(vaultWith([reading]).openNote(PATH)).toBeNull();
    expect(vaultWith([view({ path: "Neon/Acme/General/Other.md" })]).openNote(PATH)).toBeNull();
  });
});
