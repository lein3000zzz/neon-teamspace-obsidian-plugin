/**
 * The vault adapter's open notes: a note open in an editor is read and changed through the
 * editor only once the editor holds it. An editor Obsidian reopens as it starts is empty for a
 * moment, its view already on the note; its text then is not the note's.
 */

import { describe, expect, it, vi } from "vitest";

import * as obsidian from "../fixtures/obsidian";

vi.mock("obsidian", () => import("../fixtures/obsidian"));

const { ObsidianVault } = await import("../../src/obsidian/vault");

const PATH = "Neon/Acme/General/Welcome.md";
const TEXT = "# Welcome\n\nHello from Neon.\n";

/** A view on the note, as Obsidian has it once it loaded the note, unless told otherwise. */
function view(
  options: { data?: string | null; editor?: string; size?: number; path?: string } = {},
): obsidian.MarkdownView {
  const file = new obsidian.TFile(options.path ?? PATH);
  file.stat.size = options.size ?? new TextEncoder().encode(TEXT).byteLength;
  const made = new obsidian.MarkdownView();
  made.file = file;
  made.data = options.data === undefined ? TEXT : options.data;
  made.editor = new obsidian.FakeEditor(options.editor ?? TEXT);
  return made;
}

/** The adapter over an app whose workspace has these views open. */
function vaultWith(...views: obsidian.MarkdownView[]) {
  const app = {
    workspace: {
      getLeavesOfType: (type: string) =>
        type === "markdown" ? views.map((v) => ({ view: v })) : [],
    },
  };
  return new ObsidianVault(app as never);
}

describe("a note open in an editor", () => {
  it("is read from the editor, and changed through it, once the editor holds it", () => {
    const open = view({ editor: `${TEXT}Typed, not saved yet.\n` });
    const note = vaultWith(open).openNote(PATH)!;

    expect(note.text()).toBe(`${TEXT}Typed, not saved yet.\n`);
    expect(note.saved()).toBe(TEXT);
    expect(note.apply([{ from: 2, to: 9, text: "Hello" }])).toBe(true);
    expect(open.editor!.getValue()).toBe("# Hello\n\nHello from Neon.\nTyped, not saved yet.\n");
  });

  it("has no text while its view has not loaded the note, and changes nothing", () => {
    const open = view({ data: null, editor: "" });
    const note = vaultWith(open).openNote(PATH)!;

    expect(note.text()).toBeNull();
    expect(note.saved()).toBeNull();
    expect(note.apply([{ from: 0, to: 0, text: "Neon's text" }])).toBe(false);
    expect(open.editor!.transactions).toEqual([]);
    expect(open.editor!.getValue()).toBe("");
  });

  it("tells what its view last read, for the sync to weigh against the file", () => {
    // A tab that showed another note, on this one now, before it has read it.
    const open = view({ data: "Another note's text\n", editor: "Another note's text\n" });
    const note = vaultWith(open).openNote(PATH)!;

    expect(note.text()).toBe("Another note's text\n");
    expect(note.saved()).toBe("Another note's text\n");
  });

  it("has no text while its editor is empty over a file that is not", () => {
    for (const data of ["", TEXT]) {
      const open = view({ data, editor: "" });
      const note = vaultWith(open).openNote(PATH)!;

      expect(note.text(), JSON.stringify(data)).toBeNull();
      expect(note.apply([{ from: 0, to: 0, text: "Neon's text" }])).toBe(false);
      expect(open.editor!.transactions).toEqual([]);
    }
  });

  it("is empty when its editor and its file are", () => {
    const open = view({ data: "", editor: "", size: 0 });

    expect(vaultWith(open).openNote(PATH)!.text()).toBe("");
  });

  it("has no text once its view is without an editor, or shows another note", () => {
    const bare = view();
    bare.editor = undefined;
    expect(vaultWith(bare).openNote(PATH)!.text()).toBeNull();

    const open = view();
    const note = vaultWith(open).openNote(PATH)!;
    open.file = new obsidian.TFile("Neon/Acme/General/Other.md");
    open.editor!.value = "The other note's text\n";

    expect(note.text()).toBeNull();
    expect(note.saved()).toBeNull();
    expect(note.apply([{ from: 0, to: 3, text: "Not" }])).toBe(false);
    expect(open.editor!.getValue()).toBe("The other note's text\n");
  });

  it("is read from the editor that holds it, when another one is still loading it", () => {
    const loading = view({ data: null, editor: "" });
    const loaded = view({ editor: `${TEXT}Typed.\n` });

    expect(vaultWith(loading, loaded).openNote(PATH)!.text()).toBe(`${TEXT}Typed.\n`);
  });

  it("is left to its file in reading view, which Obsidian saves before it shows", () => {
    const reading = view({ editor: "An older text, from before the file changed\n" });
    reading.mode = "preview";

    expect(vaultWith(reading).openNote(PATH)).toBeNull();
    expect(vaultWith(view({ path: "Neon/Acme/General/Other.md" })).openNote(PATH)).toBeNull();
  });
});
