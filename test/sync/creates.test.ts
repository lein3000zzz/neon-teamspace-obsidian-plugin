/**
 * Creates whose answers never came: sent again with their keys at the next sync, wherever the
 * note went meanwhile and whatever it holds now, they make one page, bound to the note.
 */

import { describe, expect, it } from "vitest";

import { NeonApiError } from "../../src/api/errors";
import { DELETE_GRACE } from "../../src/sync/engine";
import { harness, settle, type Harness } from "../fixtures/sync";

const GENERAL = "Neon/Acme/General";

/** A synced workspace with a new note whose create Neon makes and whose answer is lost. */
async function lostCreate(fault: "lose" | 500 | 504 = "lose"): Promise<Harness> {
  const h = harness();
  h.neon.addPage(h.workspace, { teamspace_id: h.teamspace }, "Existing", "x");
  await h.engine.sync();
  await h.vault.write(`${GENERAL}/New.md`, "Fresh\n");
  if (fault === "lose") {
    for (let i = 0; i < 5; i += 1) h.neon.fault("createPage", { kind: "lose" });
  } else {
    // Neon makes the page, then fails, or a proxy gives up waiting: a 504 each time it is
    // sent in this sync, a 500 once.
    const create = h.neon.createPage.bind(h.neon);
    let failures = fault === 504 ? 5 : 1;
    h.neon.createPage = async (...args) => {
      const made = await create(...args);
      if (failures === 0) return made;
      failures -= 1;
      throw new NeonApiError(fault, `http_${fault}`, `Neon answered ${fault}.`);
    };
  }
  const result = await h.engine.sync();
  expect(result.errors).toHaveLength(1);
  expect(h.neon.pages.size).toBe(2);
  return h;
}

function titled(h: Harness, title: string) {
  return [...h.neon.pages.values()].filter((page) => page.title === title && !page.trashed);
}

describe("a create whose answer was lost", () => {
  it("binds its page to the note edited since, and sends the edit", async () => {
    const h = await lostCreate();
    await h.vault.write(`${GENERAL}/New.md`, "Fresh\n\nAdded later\n");

    const result = await h.engine.sync();
    const again = await h.engine.sync();

    expect(result.errors).toEqual([]);
    expect(titled(h, "New")).toHaveLength(1);
    expect(h.neon.pages.size).toBe(2);
    expect(h.neon.textOf(titled(h, "New")[0]!.id)).toBe("Fresh\n\nAdded later");
    expect(h.vault.notes()).toEqual([`${GENERAL}/Existing.md`, `${GENERAL}/New.md`]);
    expect(again.pushed).toEqual([]);
    expect(again.pulled).toEqual([]);
  });

  it("binds its page to the note renamed since, and sends the rename", async () => {
    const h = await lostCreate();
    await h.vault.rename(`${GENERAL}/New.md`, `${GENERAL}/Renamed.md`);
    h.engine.noteRenamed(`${GENERAL}/New.md`, `${GENERAL}/Renamed.md`);
    await settle();

    const result = await h.engine.sync();
    const again = await h.engine.sync();

    expect(result.errors).toEqual([]);
    expect(h.neon.pages.size).toBe(2);
    expect(titled(h, "Renamed")).toHaveLength(1);
    expect(h.vault.notes()).toEqual([`${GENERAL}/Existing.md`, `${GENERAL}/Renamed.md`]);
    expect(again.pushed).toEqual([]);
    expect(again.pulled).toEqual([]);
  });

  it("follows the note moved while Obsidian was closed, by what it holds", async () => {
    const h = await lostCreate();
    await h.vault.rename(`${GENERAL}/New.md`, `${GENERAL}/Existing/New.md`);

    const result = await h.engine.sync();
    await h.engine.sync();

    expect(result.errors).toEqual([]);
    expect(h.neon.pages.size).toBe(2);
    const page = titled(h, "New")[0]!;
    expect(page.parentId).toBe(titled(h, "Existing")[0]!.id);
    expect(h.vault.notes()).toEqual([`${GENERAL}/Existing.md`, `${GENERAL}/Existing/New.md`]);
  });

  it("pulls no second note of its page in a pull, and binds it at the next sync", async () => {
    const h = await lostCreate();
    await h.vault.write(`${GENERAL}/New.md`, "Fresh\n\nAdded later\n");

    const pulled = await h.engine.sync("pull");
    expect(pulled.pulled).toEqual([]);
    expect(h.vault.notes()).toEqual([`${GENERAL}/Existing.md`, `${GENERAL}/New.md`]);
    expect(h.neon.count("createPage")).toBe(5);

    await h.engine.sync();
    const again = await h.engine.sync();

    expect(h.neon.pages.size).toBe(2);
    expect(h.vault.notes()).toEqual([`${GENERAL}/Existing.md`, `${GENERAL}/New.md`]);
    expect(h.neon.textOf(titled(h, "New")[0]!.id)).toBe("Fresh\n\nAdded later");
    expect(again.pulled).toEqual([]);
  });

  it("keeps waiting while Neon still does not answer, pulling no second note", async () => {
    const h = await lostCreate();
    await h.vault.write(`${GENERAL}/New.md`, "Fresh\n\nAdded later\n");
    for (let i = 0; i < 5; i += 1)
      h.neon.fault("createPage", {
        kind: "error",
        error: new NeonApiError(503, "unavailable", "Try later."),
      });

    const second = await h.engine.sync();
    expect(second.errors).toHaveLength(1);
    expect(h.vault.notes()).toEqual([`${GENERAL}/Existing.md`, `${GENERAL}/New.md`]);

    await h.engine.sync();
    expect(h.neon.pages.size).toBe(2);
    expect(h.vault.notes()).toEqual([`${GENERAL}/Existing.md`, `${GENERAL}/New.md`]);
  });

  it("keeps the note as a conflict when Neon's page and the note both changed since", async () => {
    const h = await lostCreate();
    const id = titled(h, "New")[0]!.id;
    h.neon.edit(id, "Fresh\n\nTeammate's line");
    await h.vault.write(`${GENERAL}/New.md`, "Fresh\n\nMy line\n");

    const result = await h.engine.sync();

    expect(h.neon.pages.size).toBe(2);
    expect(h.neon.textOf(id)).toBe("Fresh\n\nTeammate's line");
    expect(result.conflicts).toEqual([expect.objectContaining({ kind: "copy", pageId: id })]);
    const copy = h.vault.notes("Neon conflicts")[0]!;
    expect(h.vault.text(copy)).toBe("Fresh\n\nMy line\n");
    expect(h.vault.text(`${GENERAL}/New.md`)).toBe("Fresh\n\nTeammate's line\n");
  });

  it("sends an edit made before its answer came, at a later sync when the first merge failed", async () => {
    const h = await lostCreate();
    await h.vault.write(`${GENERAL}/New.md`, "Fresh\n\nAdded later\n");
    // Bound at this sync, whose merge Neon cannot take; a teammate then writes in the page.
    for (let i = 0; i < 5; i += 1)
      h.neon.fault("editMarkdown", {
        kind: "error",
        error: new NeonApiError(503, "unavailable", "Try later."),
      });
    await h.engine.sync();
    const id = titled(h, "New")[0]!.id;
    h.neon.edit(id, `${h.neon.textOf(id)}\n\nTeammate's line`);

    await h.engine.sync();

    expect(h.neon.textOf(id)).toContain("Added later");
    expect(h.neon.textOf(id)).toContain("Teammate's line");
    expect(h.vault.text(`${GENERAL}/New.md`)).toContain("Added later");
  });

  it("takes Neon's changes into a note left as it was sent", async () => {
    const h = await lostCreate();
    const id = titled(h, "New")[0]!.id;
    h.neon.edit(id, "Fresh\n\nTeammate's line");

    const result = await h.engine.sync();

    expect(result.conflicts).toEqual([]);
    expect(h.neon.pages.size).toBe(2);
    expect(h.vault.text(`${GENERAL}/New.md`)).toBe("Fresh\n\nTeammate's line\n");
    expect((await h.engine.sync()).pushed).toEqual([]);
  });

  it("finds its page by title and place once its key may be forgotten", async () => {
    const h = await lostCreate();
    await h.vault.write(`${GENERAL}/New.md`, "Fresh\n\nAdded later\n");
    h.timers.now += 21 * 60 * 60 * 1000;

    const result = await h.engine.sync();

    expect(result.errors).toEqual([]);
    expect(h.neon.count("createPage")).toBe(5);
    expect(h.neon.pages.size).toBe(2);
    expect(h.neon.textOf(titled(h, "New")[0]!.id)).toBe("Fresh\n\nAdded later");
  });
});

describe("a create whose answer was lost, its key maybe forgotten since", () => {
  it("finds its page by what it holds, wherever a teammate moved it or whatever they named it", async () => {
    const h = await lostCreate();
    const made = titled(h, "New")[0]!;
    const existing = titled(h, "Existing")[0]!;
    h.neon.rename(made.id, "Renamed by a teammate");
    h.neon.move(made.id, { parent_id: existing.id });
    h.timers.now += 21 * 60 * 60 * 1000;

    await h.engine.sync();
    const again = await h.engine.sync();

    expect(h.neon.count("createPage")).toBe(5);
    expect([...h.neon.pages.values()].filter((page) => !page.trashed)).toHaveLength(2);
    expect(again.pulled).toEqual([]);
    expect(again.pushed).toEqual([]);
  });
});

describe("a create that never reached Neon, its key maybe forgotten", () => {
  /** A note whose create never reached Neon, and, past the key's day, a teammate's page alike. */
  async function neverMade(edit: boolean): Promise<{ h: Harness; theirs: string }> {
    const h = harness();
    h.neon.addPage(h.workspace, { teamspace_id: h.teamspace }, "Existing", "x");
    await h.engine.sync();
    await h.vault.write(`${GENERAL}/Untitled.md`, "My private thoughts\n");
    for (let i = 0; i < 5; i += 1)
      h.neon.fault("createPage", {
        kind: "error",
        error: new NeonApiError(0, "unreachable", "Neon did not answer."),
      });
    await h.engine.sync();
    expect(h.neon.pages.size).toBe(1);
    h.timers.now += 21 * 60 * 60 * 1000;
    const theirs = h.neon.addPage(
      h.workspace,
      { teamspace_id: h.teamspace },
      "Untitled",
      "Teammate's meeting notes",
    );
    if (edit) await h.vault.write(`${GENERAL}/Untitled.md`, "My private thoughts\n\nAnd more\n");
    return { h, theirs };
  }

  for (const edit of [false, true]) {
    it(`takes no teammate's page of its title and place for its own${edit ? ", the note edited" : ""}`, async () => {
      const { h, theirs } = await neverMade(edit);

      await h.engine.sync();

      expect(h.neon.textOf(theirs)).toBe("Teammate's meeting notes");
      const mine = titled(h, "Untitled").filter((page) => page.id !== theirs);
      expect(mine).toHaveLength(1);
      expect(h.neon.textOf(mine[0]!.id)).toContain("My private thoughts");
      const texts = h.vault.notes().map((path) => h.vault.text(path));
      expect(texts.some((text) => text?.includes("My private thoughts"))).toBe(true);
      expect(texts.some((text) => text?.includes("Teammate's meeting notes"))).toBe(true);
    });
  }
});

describe("a create whose note went before its answer came", () => {
  it("follows the note renamed and edited while Obsidian was closed", async () => {
    const h = await lostCreate();
    h.restart();
    await h.vault.rename(`${GENERAL}/New.md`, `${GENERAL}/Renamed.md`);
    await h.vault.write(`${GENERAL}/Renamed.md`, "Fresh\n\nAdded later\n");

    await h.engine.sync();
    const again = await h.engine.sync();

    const live = [...h.neon.pages.values()].filter((page) => !page.trashed);
    expect(live.map((page) => page.title).sort()).toEqual(["Existing", "Renamed"]);
    expect(h.neon.textOf(titled(h, "Renamed")[0]!.id)).toBe("Fresh\n\nAdded later");
    expect(h.vault.notes()).toEqual([`${GENERAL}/Existing.md`, `${GENERAL}/Renamed.md`]);
    expect(again.pulled).toEqual([]);
  });

  it("follows an empty note renamed while Obsidian was closed", async () => {
    const h = harness();
    h.neon.addPage(h.workspace, { teamspace_id: h.teamspace }, "Existing", "x");
    await h.engine.sync();
    await h.vault.write(`${GENERAL}/Untitled.md`, "");
    for (let i = 0; i < 5; i += 1) h.neon.fault("createPage", { kind: "lose" });
    await h.engine.sync();
    h.restart();
    await h.vault.rename(`${GENERAL}/Untitled.md`, `${GENERAL}/Ideas.md`);

    await h.engine.sync();
    await h.engine.sync();

    const live = [...h.neon.pages.values()].filter((page) => !page.trashed);
    expect(live.map((page) => page.title).sort()).toEqual(["Existing", "Ideas"]);
    expect(h.vault.notes()).toEqual([`${GENERAL}/Existing.md`, `${GENERAL}/Ideas.md`]);
  });

  it("trashes the page it made when the note was deleted, as a synced note's", async () => {
    const h = await lostCreate();
    h.engine.own.clear();
    h.vault.remove(`${GENERAL}/New.md`);
    h.engine.noteDeleted(`${GENERAL}/New.md`);
    await settle();
    // Within the grace, the sync waits.
    await h.engine.sync();
    expect(titled(h, "New")).toHaveLength(1);
    h.timers.advance(DELETE_GRACE);
    await settle();

    await h.engine.sync();
    const again = await h.engine.sync();

    expect(titled(h, "New")).toEqual([]);
    expect(h.vault.notes()).toEqual([`${GENERAL}/Existing.md`]);
    expect(again.pulled).toEqual([]);
  });

  it("stops syncing the page it made when the note was moved out of the root folder", async () => {
    const h = await lostCreate();
    h.engine.own.clear();
    await h.vault.rename(`${GENERAL}/New.md`, "Archive/New.md");
    h.engine.noteRenamed(`${GENERAL}/New.md`, "Archive/New.md");
    await settle();

    const result = await h.engine.sync();
    const again = await h.engine.sync();

    expect(result.ask).toEqual([
      expect.objectContaining({ kind: "moved-out", path: "Archive/New.md" }),
    ]);
    expect(h.vault.notes()).toEqual(["Archive/New.md", `${GENERAL}/Existing.md`]);
    expect(titled(h, "New")).toHaveLength(1);
    expect(again.pulled).toEqual([]);
    // Back in, it syncs as the page's note.
    await h.vault.rename("Archive/New.md", `${GENERAL}/New.md`);
    await h.engine.sync();
    expect(titled(h, "New")).toHaveLength(1);
    expect(await h.engine.askList()).toEqual([]);
  });

  it("follows the note moved outside Obsidian, which tells of a delete and a create", async () => {
    const h = await lostCreate();
    const made = titled(h, "New")[0]!.id;
    h.engine.own.clear();
    await h.vault.rename(`${GENERAL}/New.md`, `${GENERAL}/Elsewhere.md`);
    h.engine.noteDeleted(`${GENERAL}/New.md`);
    h.engine.noteCreated(`${GENERAL}/Elsewhere.md`);
    await settle();
    h.timers.advance(DELETE_GRACE);
    await settle();

    await h.engine.sync();
    const again = await h.engine.sync();

    const live = [...h.neon.pages.values()].filter((page) => !page.trashed);
    expect(live.map((page) => page.title).sort()).toEqual(["Elsewhere", "Existing"]);
    // The page the create made is the note's, renamed, not trashed for a new one.
    expect(h.neon.pages.get(made)!.trashed).toBe(false);
    expect(h.neon.pages.size).toBe(2);
    expect(h.vault.notes()).toEqual([`${GENERAL}/Elsewhere.md`, `${GENERAL}/Existing.md`]);
    expect(again.pulled).toEqual([]);
  });

  it("asks about the page it made when the note is gone, and no note can only be it", async () => {
    const h = await lostCreate();
    h.restart();
    h.vault.remove(`${GENERAL}/New.md`);

    const result = await h.engine.sync();
    const again = await h.engine.sync();

    expect(result.ask).toEqual([
      expect.objectContaining({ kind: "missing", path: `${GENERAL}/New.md` }),
    ]);
    expect(titled(h, "New")).toHaveLength(1);
    expect(again.pulled).toEqual([]);
    expect(h.vault.notes()).toEqual([`${GENERAL}/Existing.md`]);
  });
});

describe("a create whose page Neon moved before its answer came", () => {
  it("is pulled as Neon's once, and the note it was made from kept as a copy", async () => {
    const h = await lostCreate();
    const parent = h.neon.pageByTitle("Existing")!.id;
    const made = titled(h, "New")[0]!.id;
    h.neon.move(made, { parent_id: parent });
    // Still no answer: the page comes in as Neon's, under the page Neon put it.
    for (let i = 0; i < 5; i += 1) h.neon.fault("createPage", { kind: "lose" });
    await h.engine.sync();

    const result = await h.engine.sync();
    await h.engine.sync();

    expect(titled(h, "New")).toHaveLength(1);
    expect(h.vault.notes(GENERAL)).toEqual([
      `${GENERAL}/Existing.md`,
      `${GENERAL}/Existing/New.md`,
    ]);
    expect(result.conflicts).toEqual([expect.objectContaining({ pageId: made })]);
    expect(h.vault.text(h.vault.notes("Neon conflicts")[0]!)).toBe("Fresh\n");
  });

  it("is followed into a sync of one note alone, under the name the note has now", async () => {
    const h = await lostCreate();
    // Renamed while Obsidian was closed.
    await h.vault.rename(`${GENERAL}/New.md`, `${GENERAL}/Renamed.md`);
    for (let i = 0; i < 5; i += 1) h.neon.fault("createPage", { kind: "lose" });

    await h.engine.sync("sync", [`${GENERAL}/Renamed.md`]);
    await h.engine.sync();
    await h.engine.sync();

    expect(h.neon.pages.size).toBe(2);
    expect(titled(h, "Renamed")).toHaveLength(1);
  });
});

describe("a create answered with a server error after Neon made the page", () => {
  for (const status of [500, 504] as const) {
    it(`is sent again with its key, and makes one page of the note edited since: ${status}`, async () => {
      const h = await lostCreate(status);
      await h.vault.write(`${GENERAL}/New.md`, "Fresh\n\nAdded later\n");

      await h.engine.sync();
      await h.engine.sync();

      expect(h.neon.pages.size).toBe(2);
      expect(h.neon.textOf(titled(h, "New")[0]!.id)).toBe("Fresh\n\nAdded later");
      expect(h.vault.notes()).toEqual([`${GENERAL}/Existing.md`, `${GENERAL}/New.md`]);
    });
  }

  it("forgets a create Neon refused for good, and makes the page anew", async () => {
    const h = harness();
    h.neon.addPage(h.workspace, { teamspace_id: h.teamspace }, "Existing", "x");
    await h.engine.sync();
    await h.vault.write(`${GENERAL}/New.md`, "Fresh\n");
    h.neon.fault("createPage", {
      kind: "error",
      error: new NeonApiError(403, "forbidden", "Not here."),
    });

    expect((await h.engine.sync()).errors).toHaveLength(1);
    await h.engine.sync();

    expect(h.neon.calls.filter((call) => call.startsWith("createPage"))).toHaveLength(2);
    expect(titled(h, "New")).toHaveLength(1);
  });
});

describe("an upload answered 504 after Neon stored the file", () => {
  it("is sent again with its key, and stores one file", async () => {
    const h = harness();
    const id = h.neon.addPage(h.workspace, { teamspace_id: h.teamspace }, "Photos", "Text");
    await h.engine.sync();
    await h.vault.writeBinary("photo.png", new TextEncoder().encode("png").buffer);
    await h.vault.write(`${GENERAL}/Photos.md`, "Text\n\n![[photo.png]]\n");
    const upload = h.neon.uploadFile.bind(h.neon);
    let failures = 5;
    h.neon.uploadFile = async (...args) => {
      const stored = await upload(...args);
      if (failures === 0) return stored;
      failures -= 1;
      throw new NeonApiError(524, "http_524", "Neon answered 524.");
    };

    const first = await h.engine.sync();
    // The upload's error, and the note's that waits for it.
    expect(first.errors).toHaveLength(2);
    const second = await h.engine.sync();

    expect(second.errors).toEqual([]);
    const files = [...h.neon.files.entries()].filter(([, file]) => file.pageId === id);
    expect(files).toHaveLength(1);
    expect(h.neon.textOf(id)).toContain(files[0]![0]);
    expect((await h.engine.sync()).pushed).toEqual([]);
  });

  it("says the note waits for its file while the upload goes unanswered, and keeps its link", async () => {
    const h = harness();
    const id = h.neon.addPage(h.workspace, { teamspace_id: h.teamspace }, "Photos", "Text");
    await h.engine.sync();
    await h.vault.writeBinary("photo.png", new TextEncoder().encode("png").buffer);
    await h.vault.write(`${GENERAL}/Photos.md`, "Text\n\nImportant decision\n\n![[photo.png]]\n");
    const upload = h.neon.uploadFile.bind(h.neon);
    let failing = true;
    h.neon.uploadFile = (...args) =>
      failing ? Promise.reject(new NeonApiError(500, "http_500", "Neon failed.")) : upload(...args);

    for (let n = 0; n < 2; n += 1) {
      const result = await h.engine.sync();
      expect(result.errors.map((error) => error.message)).toEqual([
        "Could not upload photo.png: Neon failed.",
        "Photos.md waits for its files to upload; the next sync sends it with them. To send its text now, take the links to them out.",
      ]);
      expect(h.vault.text(`${GENERAL}/Photos.md`)).toContain("![[photo.png]]");
    }
    failing = false;
    await h.engine.sync();

    const files = [...h.neon.files.entries()].filter(([, file]) => file.pageId === id);
    expect(files).toHaveLength(1);
    expect(h.neon.textOf(id)).toBe(`Text\n\nImportant decision\n\n![photo.png](${files[0]![0]})`);
    expect(h.vault.text(`${GENERAL}/Photos.md`)).toBe(
      "Text\n\nImportant decision\n\n![[photo.png]]\n",
    );
    expect((await h.engine.sync()).pushed).toEqual([]);
  });

  it("of a new note's image is sent again at the next sync, which links it", async () => {
    const h = harness();
    h.neon.addPage(h.workspace, { teamspace_id: h.teamspace }, "Existing", "x");
    await h.engine.sync();
    await h.vault.writeBinary("photo.png", new TextEncoder().encode("png").buffer);
    await h.vault.write(`${GENERAL}/Trip.md`, "Our trip\n\n![[photo.png]]\n");
    for (let i = 0; i < 5; i += 1)
      h.neon.fault("uploadFile", {
        kind: "error",
        error: new NeonApiError(504, "http_504", "Neon answered 504."),
      });

    const first = await h.engine.sync();
    // The upload's error, and the note's that waits for it.
    expect(first.errors).toHaveLength(2);
    const second = await h.engine.sync();

    expect(second.errors).toEqual([]);
    const trip = titled(h, "Trip")[0]!;
    const files = [...h.neon.files.entries()].filter(([, file]) => file.pageId === trip.id);
    expect(files).toHaveLength(1);
    expect(h.neon.textOf(trip.id)).toBe(`Our trip\n\n![photo.png](${files[0]![0]})`);
  });
});
