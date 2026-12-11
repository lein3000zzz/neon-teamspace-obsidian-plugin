import { describe, expect, it } from "vitest";

import { resultText } from "../../src/sync/summary";
import { harness } from "../fixtures/sync";

describe("the first sync", () => {
  it("lays out teamspaces, private pages and sub-pages, after asking with counts", async () => {
    const h = harness();
    const { neon, workspace, teamspace } = h;
    const roadmap = neon.addPage(
      workspace,
      { teamspace_id: teamspace },
      "Roadmap",
      "# Plan\n\nShip it",
    );
    neon.addPage(workspace, { parent_id: roadmap }, "Q1 plan", "Goals");
    neon.addPage(workspace, { private: true }, "Diary", "Dear diary");
    const other = neon.addTeamspace(workspace, "Elsewhere", false);
    neon.addPage(workspace, { teamspace_id: other }, "Not mine", "Hidden");

    const result = await h.engine.sync();

    expect(result.errors).toEqual([]);
    expect(h.plans).toHaveLength(1);
    expect({ ...h.plans[0], bytes: 0 }).toEqual({
      notes: 3,
      attachments: 0,
      bytes: 0,
      existing: 0,
      first: true,
      workspaces: ["Acme"],
      conflicts: "Neon conflicts",
    });
    expect(h.plans[0]!.bytes).toBeGreaterThan(0);
    expect(h.vault.notes()).toEqual([
      "Neon/Acme/General/Roadmap.md",
      "Neon/Acme/General/Roadmap/Q1 plan.md",
      "Neon/Acme/Private/Diary.md",
    ]);
    expect(h.vault.text("Neon/Acme/General/Roadmap.md")).toBe("# Plan\n\nShip it\n");
    expect(result.pulled.map((change) => change.kind)).toEqual(["created", "created", "created"]);
  });

  it("writes nothing when the person declines it, and asks again next time", async () => {
    const h = harness();
    h.neon.addPage(h.workspace, { teamspace_id: h.teamspace }, "Roadmap", "Text");
    h.answer.yes = false;

    const result = await h.engine.sync();

    expect(result.ran).toBe(false);
    expect(h.vault.notes()).toEqual([]);
    h.answer.yes = true;
    await h.engine.sync();
    expect(h.plans).toHaveLength(2);
    expect(h.vault.notes()).toEqual(["Neon/Acme/General/Roadmap.md"]);
  });

  it("asks again for a workspace chosen later, and leaves it out when declined", async () => {
    const h = harness();
    h.neon.addPage(h.workspace, { teamspace_id: h.teamspace }, "Roadmap", "Text");
    await h.engine.sync();
    const other = h.neon.addWorkspace("Other");
    h.neon.addPage(other, { teamspace_id: h.neon.addTeamspace(other, "Team") }, "There", "x");
    h.settings.workspaces.push(other);
    h.answer.yes = false;

    const declined = await h.engine.sync();

    expect(h.plans).toHaveLength(2);
    expect(h.plans[1]).toEqual(
      expect.objectContaining({ notes: 1, existing: 0, first: false, workspaces: ["Other"] }),
    );
    expect(declined.errors).toEqual([]);
    expect(declined.skipped).toEqual(["Other"]);
    expect(resultText(declined)).toBe(
      "Everything is in sync. Left out Other; the next sync asks again.",
    );
    expect(h.vault.notes()).toEqual(["Neon/Acme/General/Roadmap.md"]);
    h.answer.yes = true;
    await h.engine.sync();
    expect(h.vault.notes()).toEqual(["Neon/Acme/General/Roadmap.md", "Neon/Other/Team/There.md"]);
  });

  for (const how of ["left out", "pushed past"] as const) {
    it(`writes nothing in the folder of a workspace chosen later it ${how}`, async () => {
      const h = harness();
      h.neon.addPage(h.workspace, { teamspace_id: h.teamspace }, "Roadmap", "Text");
      await h.engine.sync();
      const other = h.neon.addWorkspace("Other");
      h.neon.addPage(other, { teamspace_id: h.neon.addTeamspace(other, "Team") }, "There", "x");
      h.settings.workspaces.push(other);
      await h.vault.write("Neon/Other/Team/Old/Mine.md", "Mine\n");
      h.answer.yes = false;

      await h.engine.sync(how === "left out" ? "sync" : "push");

      expect(h.vault.notes()).toEqual([
        "Neon/Acme/General/Roadmap.md",
        "Neon/Other/Team/Old/Mine.md",
      ]);
      h.answer.yes = true;
      const accepted = await h.engine.sync();
      expect(accepted.ask).toEqual([
        expect.objectContaining({ kind: "unmatched", path: "Neon/Other/Team/Old/Mine.md" }),
      ]);
    });
  }

  it("takes in a workspace chosen later as a first sync does, sending nothing to it", async () => {
    const h = harness();
    h.neon.addPage(h.workspace, { teamspace_id: h.teamspace }, "Roadmap", "Text");
    await h.engine.sync();
    const other = h.neon.addWorkspace("Other");
    const team = h.neon.addTeamspace(other, "Team");
    h.neon.addPage(other, { teamspace_id: team }, "There", "x");
    h.settings.workspaces.push(other);
    // Its folder holds notes already: one of its page, and one Neon has no page for.
    await h.vault.write("Neon/Other/Team/There.md", "x\n");
    await h.vault.write("Neon/Other/Team/Old/Mine.md", "Mine\n");

    const result = await h.engine.sync();

    expect(h.plans[1]).toEqual(expect.objectContaining({ existing: 2, first: false }));
    expect(h.neon.count("createPage")).toBe(0);
    expect(h.vault.files.has("Neon/Other/Team/Old.md")).toBe(false);
    expect(result.ask).toEqual([
      expect.objectContaining({ kind: "unmatched", path: "Neon/Other/Team/Old/Mine.md" }),
    ]);
  });

  it("refuses a push before the device's first sync, writing nothing", async () => {
    const h = harness();
    h.neon.addPage(h.workspace, { teamspace_id: h.teamspace }, "Plan", "p");

    const result = await h.engine.sync("push");

    expect(result.ran).toBe(false);
    expect(result.errors[0]!.message).toMatch(/^Sync or pull once before pushing/);
    expect(h.plans).toEqual([]);
    expect(h.vault.notes()).toEqual([]);
    expect(h.engine.lastSync).toBeNull();
    expect(h.neon.calls.filter((call) => !call.startsWith("whoami"))).toEqual([]);
  });

  it("pushes nothing to a workspace chosen later before it is synced, and asks nothing", async () => {
    const h = harness();
    h.neon.addPage(h.workspace, { teamspace_id: h.teamspace }, "Plan", "p");
    await h.engine.sync();
    const other = h.neon.addWorkspace("Other");
    const team = h.neon.addTeamspace(other, "Team");
    h.neon.addPage(other, { teamspace_id: team }, "There", "t");
    h.settings.workspaces.push(other);
    await h.vault.write("Neon/Other/Team/Mine.md", "Mine\n");

    const result = await h.engine.sync("push");

    expect(h.plans).toHaveLength(1);
    expect(h.neon.count("createPage")).toBe(0);
    expect(result.errors).toEqual([
      expect.objectContaining({ message: expect.stringMatching(/Other/) as unknown }),
    ]);
    // Unrecorded, it is asked about at the next sync of both ways.
    await h.engine.sync();
    expect(h.plans).toHaveLength(2);
  });

  it("binds no new empty note to a teammate's new empty page at its path", async () => {
    const h = harness();
    h.neon.addPage(h.workspace, { teamspace_id: h.teamspace }, "Plan", "p");
    await h.engine.sync();
    const theirs = h.neon.addPage(h.workspace, { teamspace_id: h.teamspace }, "Untitled", "");
    await h.vault.write("Neon/Acme/General/Untitled.md", "");

    await h.engine.sync();
    expect(h.vault.text("Neon/Acme/General/Untitled.md")).toBe("");
    await h.vault.write("Neon/Acme/General/Untitled.md", "My private thoughts\n");
    await h.engine.sync();

    expect(h.neon.textOf(theirs)).toBe("");
    expect(h.neon.count("createPage")).toBe(1);
    const own = [...h.neon.pages.values()].find(
      (page) => page.id !== theirs && page.title === "Untitled",
    );
    expect(h.neon.textOf(own!.id)).toBe("My private thoughts");
  });

  it("keeps links from the person's own notes to a page Neon renamed or moved", async () => {
    const h = harness();
    const handbook = h.neon.addPage(h.workspace, { teamspace_id: h.teamspace }, "Handbook", "h");
    const team = h.neon.addPage(h.workspace, { teamspace_id: h.teamspace }, "Team", "t");
    await h.engine.sync();
    await h.vault.write("Daily.md", "See [[Handbook#Hiring|the handbook]] and ![[Handbook]]\n");
    await h.vault.write("Neon/Acme/General/Draft.md", "Mine, about [[Handbook]]\n");
    h.neon.rename(handbook, "Handbook 2027");
    h.neon.move(handbook, { parent_id: team });

    await h.engine.sync();

    expect(h.vault.text("Daily.md")).toBe(
      "See [[Handbook 2027#Hiring|the handbook]] and ![[Handbook 2027]]\n",
    );
    expect(h.neon.textOf(h.neon.pageByTitle("Draft")!.id)).toContain("Handbook 2027");
  });

  it("names a chosen workspace the connection no longer reaches", async () => {
    const h = harness();
    h.neon.addPage(h.workspace, { teamspace_id: h.teamspace }, "Plan", "p");
    await h.engine.sync();
    h.neon.workspaceList.splice(0, 1);

    const result = await h.engine.sync();

    expect(result.errors.map((error) => error.message)).toEqual([
      "Neon no longer lets this connection reach Acme. Give it access again with Change access, or turn it off in Settings → Neon Teamspace.",
    ]);
    expect(await h.engine.knownWorkspaces()).toEqual([{ id: h.workspace, name: "Acme" }]);
  });

  it("points a device signed in with an API token at the token, which has no Change access", async () => {
    const h = harness();
    h.settings.signIn = "token";
    h.neon.addPage(h.workspace, { teamspace_id: h.teamspace }, "Plan", "p");
    await h.engine.sync();
    h.neon.workspaceList.splice(0, 1);

    const result = await h.engine.sync();

    expect(result.errors.map((error) => error.message)).toEqual([
      "Neon no longer lets this connection reach Acme. Paste a token that reaches it in Settings → Neon Teamspace, or turn it off there.",
    ]);
  });

  it("refuses a root folder that is not empty at first connect", async () => {
    const h = harness();
    h.neon.addPage(h.workspace, { teamspace_id: h.teamspace }, "Roadmap", "Text");
    h.root.empty = false;

    const result = await h.engine.sync();

    expect(result.ran).toBe(false);
    expect(result.errors[0]?.message).toMatch(/is not empty/);
    expect(h.vault.notes()).toEqual([]);
  });

  it("tells how far it is as it runs", async () => {
    const h = harness();
    h.neon.addPage(h.workspace, { teamspace_id: h.teamspace }, "Roadmap", "Text");

    await h.engine.sync();

    const phases = [...new Set(h.progress.map((entry) => entry.phase))];
    expect(phases).toEqual(["list", "pull", "scan", "done"]);
    expect(h.progress.at(-1)).toEqual({ phase: "done", done: 1, total: 1 });
  });

  it("does nothing on a device that does not sync", async () => {
    const h = harness();
    h.neon.addPage(h.workspace, { teamspace_id: h.teamspace }, "Roadmap", "Text");
    h.settings.syncs = false;

    const result = await h.engine.sync();

    expect(result.ran).toBe(false);
    expect(result.errors[0]?.message).toMatch(/turn on 'This device syncs with Neon'/);
    expect(h.neon.calls).toEqual([]);
  });
});

describe("pulling", () => {
  it("brings a teammate's edit into a note, keeping its comments and front matter", async () => {
    const h = harness();
    const id = h.neon.addPage(
      h.workspace,
      { teamspace_id: h.teamspace },
      "Notes",
      "The first one\n\nTwo",
    );
    await h.engine.sync();
    const path = "Neon/Acme/General/Notes.md";
    // Front matter and comments are the note's own, which Neon never sees.
    await h.vault.write(path, "---\ntags: [a]\n---\nThe first one\n\n%%mine%%\n\nTwo\n");
    h.neon.edit(id, "The first one\n\nTwo, edited");

    const result = await h.engine.sync();

    expect(result.errors).toEqual([]);
    expect(h.vault.text(path)).toBe(
      "---\ntags: [a]\n---\nThe first one\n\n%%mine%%\n\nTwo, edited\n",
    );
    expect(h.neon.count("editMarkdown")).toBe(0);
  });

  it("follows renames and moves made in Neon, sub-page folders with them", async () => {
    const h = harness();
    const { neon, workspace, teamspace } = h;
    const a = neon.addPage(workspace, { teamspace_id: teamspace }, "A", "a");
    const b = neon.addPage(workspace, { teamspace_id: teamspace }, "B", "b");
    neon.addPage(workspace, { parent_id: a }, "Child", "c");
    await h.engine.sync();

    neon.rename(a, "Alpha");
    neon.move(b, { parent_id: a });
    const result = await h.engine.sync();

    expect(result.errors).toEqual([]);
    expect(h.vault.notes()).toEqual([
      "Neon/Acme/General/Alpha.md",
      "Neon/Acme/General/Alpha/B.md",
      "Neon/Acme/General/Alpha/Child.md",
    ]);
    expect(h.vault.folders.has("Neon/Acme/General/A")).toBe(false);
  });

  it("takes the notes made in a page's folder along when Neon moves the page", async () => {
    const h = harness();
    const { neon, workspace, teamspace } = h;
    const plan = neon.addPage(workspace, { teamspace_id: teamspace }, "Plan", "p");
    const other = neon.addPage(workspace, { teamspace_id: teamspace }, "Other", "o");
    neon.addPage(workspace, { parent_id: plan }, "Step", "s");
    await h.engine.sync();
    await h.vault.write("Neon/Acme/General/Plan/New step.md", "Made here\n");
    neon.move(plan, { parent_id: other });

    const result = await h.engine.sync();

    expect(result.errors).toEqual([]);
    expect(h.vault.notes()).toEqual([
      "Neon/Acme/General/Other.md",
      "Neon/Acme/General/Other/Plan.md",
      "Neon/Acme/General/Other/Plan/New step.md",
      "Neon/Acme/General/Other/Plan/Step.md",
    ]);
    // It becomes a sub-page of the page it was made under.
    expect(neon.pageByTitle("New step")!.parentId).toBe(plan);
  });

  it("keeps two pages of one title apart, and a suffix stays until the title changes", async () => {
    const h = harness();
    const { neon, workspace, teamspace } = h;
    const first = neon.addPage(workspace, { teamspace_id: teamspace }, "Notes", "first");
    const second = neon.addPage(workspace, { teamspace_id: teamspace }, "notes", "second");
    await h.engine.sync();
    expect(h.vault.notes()).toEqual([
      "Neon/Acme/General/Notes.md",
      "Neon/Acme/General/notes (2).md",
    ]);

    neon.rename(first, "Old notes");
    await h.engine.sync();
    expect(h.vault.notes()).toEqual([
      "Neon/Acme/General/Old notes.md",
      "Neon/Acme/General/notes (2).md",
    ]);

    neon.rename(second, "Fresh");
    await h.engine.sync();
    expect(h.vault.notes()).toEqual([
      "Neon/Acme/General/Fresh.md",
      "Neon/Acme/General/Old notes.md",
    ]);
  });

  it("writes a note open in an editor through the editor, by its changes alone", async () => {
    const h = harness();
    const id = h.neon.addPage(
      h.workspace,
      { teamspace_id: h.teamspace },
      "Notes",
      "One\n\nTwo\n\nThree",
    );
    await h.engine.sync();
    const path = "Neon/Acme/General/Notes.md";
    const editor = h.vault.open(path);
    const writes = h.vault.writes.length;
    h.neon.edit(id, "One\n\nTwo, edited\n\nThree");

    await h.engine.sync();

    expect(h.vault.writes.length).toBe(writes);
    expect(editor.text()).toBe("One\n\nTwo, edited\n\nThree\n");
    expect(editor.applied).toEqual([[{ from: 5, to: 9, text: "Two, edited\n" }]]);
  });

  for (const mode of ["pull", "sync"] as const) {
    it(`says a note typed in during the ${mode} waits for the next sync, not that all is in sync`, async () => {
      const h = harness();
      const id = h.neon.addPage(h.workspace, { teamspace_id: h.teamspace }, "Notes", "One\n\nTwo");
      await h.engine.sync();
      const path = "Neon/Acme/General/Notes.md";
      const editor = h.vault.open(path);
      h.neon.edit(id, "One\n\nTwo, says the team");
      // The person types while the pull waits for the page.
      const read = h.neon.pageMarkdown.bind(h.neon);
      let typed = false;
      h.neon.pageMarkdown = async (page) => {
        if (!typed) {
          typed = true;
          editor.type("One, typed\n\nTwo\n");
        }
        return read(page);
      };

      const result = await h.engine.sync(mode);

      expect(editor.text()).toBe("One, typed\n\nTwo\n");
      expect(result.waiting).toEqual([path]);
      expect(resultText(result)).toBe("Synced: 1 note waits for the next sync.");
      h.neon.pageMarkdown = read;
      editor.save();
      await h.engine.sync();
      expect(h.neon.textOf(id)).toBe("One, typed\n\nTwo, says the team");
    });
  }

  it("writes no new page into a note the person made and opened where it goes, during the sync", async () => {
    const h = harness();
    h.neon.addPage(h.workspace, { teamspace_id: h.teamspace }, "Existing", "x");
    await h.engine.sync();
    h.neon.addPage(h.workspace, { teamspace_id: h.teamspace }, "Plan", "Neon's plan");
    const path = "Neon/Acme/General/Plan.md";
    // After the scan, as the page is read, the person makes the note there and types in it.
    const read = h.neon.pageMarkdown.bind(h.neon);
    let editor: ReturnType<typeof h.vault.open> | null = null;
    h.neon.pageMarkdown = async (id) => {
      if (editor === null) {
        h.vault.files.set(path, "");
        editor = h.vault.open(path);
        editor.type("My own plan\n");
      }
      return read(id);
    };

    const result = await h.engine.sync();

    expect(editor!.text()).toBe("My own plan\n");
    expect(editor!.applied).toEqual([]);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]!.message).toMatch(/^A note appeared at/);
  });

  it("sends a trashed page's note to the trash, keeping a changed note's text first", async () => {
    const h = harness();
    const { neon, workspace, teamspace } = h;
    const clean = neon.addPage(workspace, { teamspace_id: teamspace }, "Clean", "c");
    const changed = neon.addPage(workspace, { teamspace_id: teamspace }, "Changed", "c");
    await h.engine.sync();
    await h.vault.write("Neon/Acme/General/Changed.md", "c, and more\n");
    neon.trash(clean);
    neon.trash(changed);

    const result = await h.engine.sync();

    expect(h.vault.trashed).toEqual(["Neon/Acme/General/Clean.md", "Neon/Acme/General/Changed.md"]);
    expect(result.conflicts).toEqual([
      expect.objectContaining({ kind: "copy", reason: "trashed" }),
    ]);
    const copy = (result.conflicts[0] as { copy: string }).copy;
    expect(copy).toMatch(/^Neon conflicts\/Changed \(/);
    expect(h.vault.text(copy)).toBe("c, and more\n");

    neon.restore(clean);
    await h.engine.sync();
    expect(h.vault.text("Neon/Acme/General/Clean.md")).toBe("c\n");
  });
});
