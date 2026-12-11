import { describe, expect, it } from "vitest";

import { NeonApiError } from "../../src/api/errors";
import { harness } from "../fixtures/sync";

const NOTES = "Neon/Acme/General/Notes.md";

async function synced(text = "The first paragraph\n\nThe second paragraph") {
  const h = harness();
  const id = h.neon.addPage(h.workspace, { teamspace_id: h.teamspace }, "Notes", text);
  await h.engine.sync();
  return { h, id };
}

describe("pushing an edited note", () => {
  it("merges it with its base, and takes the merged page back", async () => {
    const { h, id } = await synced();
    await h.vault.write(
      NOTES,
      "The first paragraph, edited\n\n%%a comment%%\n\nThe second paragraph\n\nA third\n",
    );
    h.neon.edit(id, "The first paragraph\n\nThe second paragraph, by a teammate");

    const result = await h.engine.sync();

    expect(result.errors).toEqual([]);
    expect(h.neon.textOf(id)).toBe(
      "The first paragraph, edited\n\nThe second paragraph, by a teammate\n\nA third",
    );
    // The comment stays in the vault, and never reaches Neon.
    expect(h.neon.markdownOf(id)).not.toContain("%%");
    expect(h.vault.text(NOTES)).toBe(
      "The first paragraph, edited\n\n%%a comment%%\n\nThe second paragraph, by a teammate\n\nA third\n",
    );
    expect(result.pushed).toEqual([
      expect.objectContaining({
        kind: "merged",
        blocks: { changed: 1, added: 1, removed: 0, moved: 0 },
      }),
    ]);

    // Synced again, nothing goes either way.
    const again = await h.engine.sync();
    expect(again.pushed).toEqual([]);
    expect(again.pulled).toEqual([]);
  });

  it("tells of a block changed on both sides, which Neon keeps twice and flags", async () => {
    const { h, id } = await synced();
    await h.vault.write(NOTES, "The first paragraph, mine\n\nThe second paragraph\n");
    h.neon.edit(id, "The first paragraph, theirs\n\nThe second paragraph");

    const result = await h.engine.sync();

    expect(result.conflicts).toEqual([
      expect.objectContaining({ kind: "block", conflict: "changed", path: NOTES }),
    ]);
    expect((result.conflicts[0] as { threadId: string | null }).threadId).not.toBeNull();
    expect(h.vault.text(NOTES)).toBe(
      "The first paragraph, theirs\n\nThe first paragraph, mine\n\nThe second paragraph\n",
    );
  });

  it("sends nothing for a change to the note's own front matter or comments", async () => {
    const { h } = await synced("A list:\n\n- one\n- two");
    await h.vault.write(NOTES, "---\nalias: x\n---\nA list:\n\n%%note to self%%\n\n- one\n- two\n");

    const result = await h.engine.sync();

    expect(h.neon.count("editMarkdown")).toBe(0);
    expect(result.pushed).toEqual([]);
  });

  it("keeps the person's own way of writing markdown Neon reads the same", async () => {
    const { h, id } = await synced("A list:\n\n- one\n- two");
    const before = h.neon.markdownOf(id);
    await h.vault.write(NOTES, "A list:\n\n* one\n* two\n");

    await h.engine.sync();
    const again = await h.engine.sync();

    expect(h.neon.markdownOf(id)).toBe(before);
    expect(h.vault.text(NOTES)).toBe("A list:\n\n* one\n* two\n");
    expect(h.neon.count("editMarkdown")).toBe(1);
    expect(again.pushed).toEqual([]);
  });

  it("keeps the note's version as a conflict copy and takes Neon's without a base", async () => {
    const { h, id } = await synced();
    h.bases.texts.clear();
    await h.vault.write(NOTES, "Something else entirely\n");

    const result = await h.engine.sync();

    expect(result.conflicts).toEqual([
      expect.objectContaining({ kind: "copy", reason: "no-base" }),
    ]);
    const copy = (result.conflicts[0] as { copy: string }).copy;
    expect(copy).toMatch(/^Neon conflicts\//);
    expect(h.vault.text(copy)).toBe("Something else entirely\n");
    expect(h.vault.text(NOTES)).toBe("The first paragraph\n\nThe second paragraph\n");
    expect(h.neon.textOf(id)).toBe("The first paragraph\n\nThe second paragraph");
  });

  it("does the same when Neon finds the base is another page's", async () => {
    const { h } = await synced();
    await h.vault.write(NOTES, "Mine\n");
    h.neon.fault("editMarkdown", {
      kind: "error",
      error: new NeonApiError(409, "base_unrelated", "Not this page's."),
    });

    const result = await h.engine.sync();

    expect(result.conflicts).toEqual([
      expect.objectContaining({ kind: "copy", reason: "base-unrelated" }),
    ]);
    expect(h.vault.text(NOTES)).toBe("The first paragraph\n\nThe second paragraph\n");
  });

  it("keeps an edit to a page the person may only view as a copy", async () => {
    const h = harness();
    h.neon.addPage(h.workspace, { teamspace_id: h.teamspace }, "Notes", "Read only", {
      access: "view",
    });
    await h.engine.sync();
    await h.vault.write(NOTES, "Read only, changed\n");

    const result = await h.engine.sync();

    expect(result.conflicts).toEqual([
      expect.objectContaining({ kind: "copy", reason: "view-only" }),
    ]);
    expect(h.vault.text(NOTES)).toBe("Read only\n");
  });

  it("never sends an older copy of a note come back, as from a backup", async () => {
    const { h, id } = await synced("Version one");
    h.neon.edit(id, "Version two");
    await h.engine.sync();
    expect(h.vault.text(NOTES)).toBe("Version two\n");
    // A backup puts the old text back.
    await h.vault.write(NOTES, "Version one\n");

    const result = await h.engine.sync();

    expect(h.neon.count("editMarkdown")).toBe(0);
    expect(h.neon.textOf(id)).toBe("Version two");
    expect(h.vault.text(NOTES)).toBe("Version two\n");
    expect(result.conflicts).toEqual([expect.objectContaining({ reason: "stale" })]);
  });

  for (const pulls of [4, 6]) {
    it(`never sends a backup of the note from before ${pulls} changes pulled since`, async () => {
      const { h, id } = await synced("Version 1");
      for (let n = 2; n <= pulls + 1; n += 1) {
        h.neon.edit(id, `Version ${n}`);
        await h.engine.sync();
      }
      await h.vault.write(NOTES, "Version 1\n");

      const result = await h.engine.sync();

      expect(h.neon.textOf(id)).toBe(`Version ${pulls + 1}`);
      expect(result.conflicts).toEqual([expect.objectContaining({ reason: "stale" })]);
    });
  }

  it("never sends a note restored from a backup with its own older time, however old", async () => {
    const { h, id } = await synced("Version 1\n\nA second paragraph");
    const backup = h.vault.text(NOTES)!;
    const backedUp = h.timers.now;
    for (let n = 2; n <= 20; n += 1) {
      h.timers.now += 60 * 60 * 1000;
      h.neon.edit(id, `Version ${n}\n\nA second paragraph`);
      await h.engine.sync();
    }
    h.timers.now += 60 * 60 * 1000;
    // Time Machine, or a copy that keeps its time, puts back the file of 20 hours ago.
    h.vault.restore(NOTES, backup, backedUp);

    const result = await h.engine.sync();

    expect(h.neon.textOf(id)).toBe("Version 20\n\nA second paragraph");
    expect(result.conflicts).toEqual([expect.objectContaining({ reason: "stale" })]);
    expect(h.vault.text(NOTES)).toBe("Version 20\n\nA second paragraph\n");
  });

  it("sends an edit made after the sync wrote the note, however long a pull left it", async () => {
    const { h, id } = await synced("Version one");
    h.timers.now += 60 * 60 * 1000;
    await h.vault.write(NOTES, "Version one, edited\n");
    h.neon.edit(id, "Version one\n\nA teammate's line");
    await h.engine.sync("pull");
    h.timers.now += 60 * 60 * 1000;

    const result = await h.engine.sync();

    expect(result.conflicts).toEqual([]);
    expect(h.neon.textOf(id)).toBe("Version one, edited\n\nA teammate's line");
  });

  it("sends the older text after all once the person says they meant it", async () => {
    const { h, id } = await synced("Version one");
    h.neon.edit(id, "Version two");
    await h.engine.sync();
    await h.vault.write(NOTES, "Version one\n");
    await h.engine.sync();
    const [conflict] = await h.engine.conflicts();

    await h.engine.acceptStale(conflict!.id);
    expect(h.vault.text(NOTES)).toBe("Version one\n");
    expect(await h.engine.conflicts()).toEqual([]);
    const result = await h.engine.sync();

    expect(result.conflicts).toEqual([]);
    expect(h.neon.textOf(id)).toBe("Version one");
    expect(h.vault.text(NOTES)).toBe("Version one\n");
  });

  it("keeps what Neon brought after the conflict when the person sends their version", async () => {
    const { h, id } = await synced("Intro\n\nVersion one");
    h.neon.edit(id, "Intro\n\nVersion two");
    await h.engine.sync();
    await h.vault.write(NOTES, "Intro\n\nVersion one\n");
    const stale = await h.engine.sync();
    expect(stale.conflicts).toEqual([expect.objectContaining({ reason: "stale" })]);
    h.neon.edit(id, "Intro\n\nVersion two\n\nA teammate's new paragraph");
    await h.engine.sync();
    const [conflict] = await h.engine.conflicts();

    await h.engine.acceptStale(conflict!.id);
    expect(h.vault.text(NOTES)).toBe("Intro\n\nVersion one\n\nA teammate's new paragraph\n");
    await h.engine.sync();

    expect(h.neon.textOf(id)).toBe("Intro\n\nVersion one\n\nA teammate's new paragraph");
  });

  it("does not send the older text over the same lines changed since", async () => {
    const { h, id } = await synced("Version one");
    h.neon.edit(id, "Version two");
    await h.engine.sync();
    await h.vault.write(NOTES, "Version one\n");
    await h.engine.sync();
    const [conflict] = await h.engine.conflicts();
    await h.vault.write(NOTES, "Version two, typed since\n");

    await expect(h.engine.acceptStale(conflict!.id)).rejects.toThrow(/changed since/);
    expect(h.vault.text(NOTES)).toBe("Version two, typed since\n");
    expect(h.neon.textOf(id)).toBe("Version two");
  });

  it("sends a note taken back to what it was before the person's own change", async () => {
    const { h, id } = await synced("Version one");
    await h.vault.write(NOTES, "Version one\n\nAn afterthought\n");
    await h.engine.sync();
    expect(h.neon.textOf(id)).toBe("Version one\n\nAn afterthought");
    await h.vault.write(NOTES, "Version one\n");

    const result = await h.engine.sync();

    expect(result.conflicts).toEqual([]);
    expect(h.neon.textOf(id)).toBe("Version one");
  });

  it("leaves an open note the person typed in during the push, and merges again next time", async () => {
    const { h, id } = await synced();
    const editor = h.vault.open(NOTES);
    editor.type("The first paragraph, edited\n\nThe second paragraph\n");
    h.neon.edit(id, "The first paragraph\n\nThe second paragraph\n\nTheirs");
    // The person types while the merge is on its way.
    const merge = h.neon.editMarkdown.bind(h.neon);
    h.neon.editMarkdown = async (...args) => {
      const answer = await merge(...args);
      editor.type("The first paragraph, edited more\n\nThe second paragraph\n");
      return answer;
    };

    const first = await h.engine.sync();

    // Neon's paragraph comes in around what the person typed, which waits for the next sync.
    expect(first.waiting).toEqual([NOTES]);
    expect(editor.text()).toBe(
      "The first paragraph, edited more\n\nThe second paragraph\n\nTheirs\n",
    );
    h.neon.editMarkdown = merge;

    await h.engine.sync();

    expect(h.neon.textOf(id)).toBe(
      "The first paragraph, edited more\n\nThe second paragraph\n\nTheirs",
    );
    expect(editor.text()).toBe(
      "The first paragraph, edited more\n\nThe second paragraph\n\nTheirs\n",
    );
  });
});

describe("a note with a comment left open", () => {
  for (const opener of ["%%", "<!--"]) {
    it(`waits, rather than take out of Neon what ${opener} hides, until it is closed`, async () => {
      const { h, id } = await synced("One\n\nTwo\n\nThree, by a teammate");
      await h.vault.write(NOTES, `One ${opener} draft idea\n\nTwo\n\nThree, by a teammate\n`);

      const result = await h.engine.sync();

      expect(h.neon.textOf(id)).toBe("One\n\nTwo\n\nThree, by a teammate");
      expect(h.neon.count("editMarkdown")).toBe(0);
      expect(result.errors.map((error) => error.message)).toEqual([
        "Notes.md has a comment, %% or <!--, that is never closed, which hides the rest of the note from Neon. Close it to send the note.",
      ]);
      expect(h.vault.text(NOTES)).toBe(`One ${opener} draft idea\n\nTwo\n\nThree, by a teammate\n`);

      const close = opener === "%%" ? "%%" : "-->";
      await h.vault.write(
        NOTES,
        `One ${opener} draft idea ${close}\n\nTwo, edited\n\nThree, by a teammate\n`,
      );
      const closed = await h.engine.sync();
      expect(closed.errors).toEqual([]);
      expect(h.neon.textOf(id)).toBe("One\n\nTwo, edited\n\nThree, by a teammate");
    });
  }

  it("is sent when what it hides is the note's own", async () => {
    const { h, id } = await synced("One\n\nTwo");
    await h.vault.write(NOTES, "One\n\nTwo, edited\n\n%% a thought still being written\n");

    const result = await h.engine.sync();

    expect(result.errors).toEqual([]);
    expect(h.neon.textOf(id)).toBe("One\n\nTwo, edited");
  });
});

describe("pushing new notes", () => {
  it("makes pages of them, parents first, and of a folder without a note", async () => {
    const { h } = await synced();
    await h.vault.write("Neon/Acme/General/Plans.md", "Plans");
    await h.vault.write("Neon/Acme/General/Plans/Q2.md", "Q2");
    await h.vault.write("Neon/Acme/General/Ideas/One.md", "One idea");
    await h.vault.write("Neon/Acme/Private/Mine.md", "Private");

    const result = await h.engine.sync();

    expect(result.errors).toEqual([]);
    const plans = h.neon.pageByTitle("Plans")!;
    expect(h.neon.pageByTitle("Q2")!.parentId).toBe(plans.id);
    const ideas = h.neon.pageByTitle("Ideas")!;
    expect(h.neon.pageByTitle("One")!.parentId).toBe(ideas.id);
    expect(h.neon.pageByTitle("Mine")!.ownerId).toBe(h.neon.person);
    expect(h.vault.text("Neon/Acme/General/Ideas.md")).toBe("");
    expect(result.pushed.filter((change) => change.kind === "created")).toHaveLength(5);

    const again = await h.engine.sync();
    expect(again.pushed).toEqual([]);
    expect(again.pulled).toEqual([]);
  });

  it("makes one page when the answer to the create is lost, sending it again with its key", async () => {
    const { h } = await synced();
    await h.vault.write("Neon/Acme/General/New.md", "Fresh");
    h.neon.fault("createPage", { kind: "lose" });
    h.neon.fault("createPage", { kind: "lose" });
    h.neon.fault("createPage", { kind: "lose" });
    h.neon.fault("createPage", { kind: "lose" });
    h.neon.fault("createPage", { kind: "lose" });

    const first = await h.engine.sync();
    expect(first.errors).toEqual([expect.objectContaining({ code: "unreachable" })]);

    const second = await h.engine.sync();

    expect(second.errors).toEqual([]);
    expect([...h.neon.pages.values()].filter((page) => page.title === "New")).toHaveLength(1);
    expect(h.neon.count("createPage")).toBe(6);
  });

  it("is refused for a note outside a teamspace's folder", async () => {
    const { h } = await synced();
    await h.vault.write("Neon/Acme/Loose.md", "Where?");

    const result = await h.engine.sync();

    expect(result.errors).toEqual([expect.objectContaining({ path: "Neon/Acme/Loose.md" })]);
    expect(h.neon.pageByTitle("Loose")).toBeUndefined();
  });
});
