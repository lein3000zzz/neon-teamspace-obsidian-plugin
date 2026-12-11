import { describe, expect, it } from "vitest";

import { fileKind, fileRefs, nameWithExtension } from "../../src/sync/attachments";
import { OwnOps } from "../../src/sync/own-ops";
import { harness, settle } from "../fixtures/sync";
import {
  assignNames,
  fileWithSuffix,
  safeFileName,
  safeName,
  titleFromName,
  withSuffix,
} from "../../src/sync/paths";
import { layout, remotePage, spaceFolders } from "../../src/sync/remote";
import type { PageRecord } from "../../src/sync/index-store";
import { MemoryStateFiles, StateStore, emptyState } from "../../src/sync/state";
import { resultText, size } from "../../src/sync/summary";
import { applyChanges, mergeTexts, textChanges } from "../../src/sync/text-diff";
import { emptyResult } from "../../src/sync/result";
import type { RemotePage, WorkspaceRecord } from "../../src/sync/state";

describe("safeName", () => {
  it("makes a title a name every system and a wikilink take", () => {
    expect(safeName("Q1: plan / draft")).toBe("Q1- plan - draft");
    expect(safeName('Say "hi" <now>?')).toBe("Say 'hi' (now)");
    expect(safeName("Issue #12 ^x [y]")).toBe("Issue 12 x (y)");
    expect(safeName("  .hidden.  ")).toBe("hidden");
    expect(safeName("")).toBe("Untitled");
    expect(safeName("con")).toBe("con_");
    expect(safeName("a%%b")).toBe("a%b");
    expect(safeName("tab\there")).toBe("tab here");
  });

  it("cuts long titles to 100 bytes, never inside a character", () => {
    const name = safeName("é".repeat(80));
    expect(new TextEncoder().encode(name).length).toBeLessThanOrEqual(100);
    expect(name).toBe("é".repeat(50));
    expect(new TextEncoder().encode(withSuffix("x".repeat(100), 2)).length).toBe(100);
  });
});

describe("assignNames", () => {
  it("keeps a name while it is free, and gives the others the lowest free suffix", () => {
    const names = assignNames(
      [
        { id: "a", title: "Notes", keep: null },
        { id: "b", title: "notes", keep: "notes (2)" },
        { id: "c", title: "Notes", keep: null },
      ],
      ["Taken"],
    );
    expect(names).toEqual(
      new Map([
        ["b", "notes (2)"],
        ["a", "Notes"],
        ["c", "Notes (3)"],
      ]),
    );
    expect(assignNames([{ id: "a", title: "Taken", keep: null }], ["taken"]).get("a")).toBe(
      "Taken (2)",
    );
  });

  it("reads the title a person's name for a note stands for", () => {
    expect(titleFromName("Notes (2)", "Notes")).toBe("Notes");
    expect(titleFromName("Q1- plan", "Q1: plan")).toBe("Q1: plan");
    expect(titleFromName("Roadmap 2027", "Roadmap")).toBe("Roadmap 2027");
  });

  it("names attachments safely, their extensions kept", () => {
    expect(safeFileName("Team photo?.png")).toBe("Team photo.png");
    expect(fileWithSuffix("diagram.png", 2)).toBe("diagram (2).png");
    expect(fileWithSuffix("README", 3)).toBe("README (3)");
  });
});

describe("textChanges and mergeTexts", () => {
  it("changes only the lines that differ", () => {
    const before = "one\ntwo\nthree\nfour\n";
    const after = "one\n2\nthree\nfour\nfive\n";
    const changes = textChanges(before, after);
    expect(changes).toEqual([
      { from: 4, to: 8, text: "2\n" },
      { from: 19, to: 19, text: "five\n" },
    ]);
    expect(applyChanges(before, changes)).toBe(after);
    expect(textChanges("same", "same")).toEqual([]);
  });

  it("round-trips any pair of texts", () => {
    const texts = ["", "a", "a\n", "a\nb\nc", "c\nb\na\n", "x\n\ny\n\n", "a\nb\na\nb\n"];
    for (const before of texts) {
      for (const after of texts)
        expect(applyChanges(before, textChanges(before, after))).toBe(after);
    }
  });

  it("merges changes to different lines, and refuses changes to the same", () => {
    const base = "one\ntwo\nthree\n";
    expect(mergeTexts(base, "one!\ntwo\nthree\n", "one\ntwo\nthree!\n")).toBe(
      "one!\ntwo\nthree!\n",
    );
    expect(mergeTexts(base, "one!\ntwo\nthree\n", "one!\ntwo\nthree\n")).toBe("one!\ntwo\nthree\n");
    expect(mergeTexts(base, "one?\ntwo\nthree\n", "one!\ntwo\nthree\n")).toBeNull();
    expect(mergeTexts(base, "one\ntwo\nthree\nmine\n", "one\ntwo\nthree\ntheirs\n")).toBeNull();
  });
});

describe("StateStore", () => {
  it("loads the newest whole save, so a save cut off leaves the one before", async () => {
    const files = new MemoryStateFiles();
    const store = new StateStore(files, "dev");
    expect(await store.load()).toBeNull();
    const first = emptyState("https://neon.example.com", "p", "Neon");
    await store.save(first);
    await store.save({ ...first, lastSync: 2 });
    expect((await new StateStore(files, "dev").load())?.lastSync).toBe(2);

    // A crash in the middle of the next save tears its file.
    const torn = new StateStore(files, "dev");
    await torn.load();
    await torn.save({ ...first, lastSync: 3 });
    const name = [...files.texts.keys()].find((key) =>
      files.texts.get(key)!.includes('"lastSync":3'),
    )!;
    files.texts.set(name, files.texts.get(name)!.slice(0, 40));
    expect((await new StateStore(files, "dev").load())?.lastSync).toBe(2);
  });

  it("keeps each device's state apart", async () => {
    const files = new MemoryStateFiles();
    await new StateStore(files, "a").save({ ...emptyState("s", "p", "Neon"), lastSync: 1 });
    expect(await new StateStore(files, "b").load()).toBeNull();
    expect([...files.texts.keys()]).toEqual(["a.a.json"]);
  });
});

describe("OwnOps", () => {
  it("drops the events of the sync's own changes, a folder's files too, once", () => {
    const own = new OwnOps();
    own.rename("A.md", "B.md");
    own.rename("A", "B");
    own.delete("C.md");
    own.create("D.md");
    expect(own.isRename("A.md", "B.md")).toBe(true);
    expect(own.isRename("A.md", "B.md")).toBe(false);
    expect(own.isRename("A/x.md", "B/x.md")).toBe(true);
    expect(own.isRename("A", "B")).toBe(true);
    expect(own.isDelete("C.md")).toBe(true);
    expect(own.isDelete("C.md")).toBe(false);
    expect(own.isCreate("D.md")).toBe(true);
    expect(own.isCreate("E.md")).toBe(false);
  });

  it("drops a renamed folder's events in any order, until the run ends", () => {
    const own = new OwnOps();
    own.renameFolder("A", "B");
    // The folder's own event first, then its files'.
    expect(own.isRename("A", "B")).toBe(true);
    expect(own.isRename("A/x.md", "B/x.md")).toBe(true);
    expect(own.isRename("A/sub/y.md", "B/sub/y.md")).toBe(true);
    // Not a rename elsewhere, nor one of the same folder to another name.
    expect(own.isRename("A/x.md", "C/x.md")).toBe(false);
    expect(own.isRename("A", "C")).toBe(false);
    own.endRun();
    expect(own.isRename("A/z.md", "B/z.md")).toBe(false);
  });

  it("drops a folder renamed through the sync, its files told of after it", async () => {
    const h = harness();
    const id = h.neon.addPage(h.workspace, { teamspace_id: h.teamspace }, "Plan", "p");
    await h.engine.sync();
    h.neon.renameTeamspace(h.teamspace, "Team");
    // Obsidian tells of the folder first, then of the note in it.
    const rename = h.vault.rename.bind(h.vault);
    h.vault.rename = async (from, to) => {
      await rename(from, to);
      h.engine.noteRenamed(from, to);
      if (from === "Neon/Acme/General")
        h.engine.noteRenamed("Neon/Acme/General/Plan.md", "Neon/Acme/Team/Plan.md");
    };

    await h.engine.sync();
    await settle();
    h.timers.advance(1_000);
    await settle();

    // Nothing was written down as the person's.
    const newest = [...h.files.texts.values()]
      .map((text) => JSON.parse(text) as { seq: number; state: { events: unknown[] } })
      .sort((a, b) => b.seq - a.seq)[0]!;
    expect(newest.state.events).toEqual([]);
    expect(await h.engine.localChanges()).toEqual({ fresh: false, changes: [] });
    expect(h.vault.notes()).toEqual(["Neon/Acme/Team/Plan.md"]);
    expect(h.neon.pages.get(id)!.title).toBe("Plan");
  });
});

describe("the layout of a workspace", () => {
  const remote = (
    id: string,
    title: string,
    parent: RemotePage["parent"],
    position = "a0",
  ): RemotePage => ({
    id,
    kind: "page",
    parent,
    space: "teamspace:t",
    position,
    title,
    access: "edit",
    contentSeq: 0,
    trashed: false,
  });

  it("places spaces, sub-pages beside their pages, and leaves out what does not sync", () => {
    const workspace: WorkspaceRecord = {
      id: "w",
      name: "Acme",
      folder: "Acme",
      privateFolder: "Private",
      teamspaces: [{ id: "t", name: "General", folder: "General" }],
      cursor: null,
      pages: {
        a: remote("a", "Roadmap", "teamspace:t"),
        b: remote("b", "Q1", "page:a"),
        c: { ...remote("c", "Mine", "private"), space: "private" },
        d: { ...remote("d", "Board", "teamspace:t"), kind: "database" },
        e: { ...remote("e", "Old", "teamspace:t"), trashed: true },
        f: { ...remote("f", "Theirs", "teamspace:x"), space: "teamspace:x" },
      },
    };
    const laid = layout({
      root: "Neon",
      workspace,
      record: () => null,
      kept: new Map(),
      taken: () => [],
    });
    expect(laid.notes).toEqual(
      new Map([
        ["a", "Neon/Acme/General/Roadmap.md"],
        ["c", "Neon/Acme/Private/Mine.md"],
        ["b", "Neon/Acme/General/Roadmap/Q1.md"],
      ]),
    );
  });

  it("keeps the folders of spaces apart from each other and from the attachments folder", () => {
    const spaces = spaceFolders(
      [
        { id: "1", workspace_id: "w", name: "Private", role: "member" },
        { id: "2", workspace_id: "w", name: "_attachments", role: "member" },
        { id: "3", workspace_id: "w", name: "Not joined", role: null },
      ],
      null,
      "_attachments",
    );
    expect(spaces).toEqual({
      privateFolder: "Private",
      teamspaces: [
        { id: "1", name: "Private", folder: "Private (2)" },
        { id: "2", name: "_attachments", folder: "_attachments (2)" },
      ],
    });
  });

  it("reads a listed page's place, and leaves out another person's private page", () => {
    const base = {
      id: "p",
      kind: "page" as const,
      position: "a0",
      title: "T",
      access: "edit" as const,
      updated_at: "",
      content_seq: 3,
    };
    expect(remotePage({ ...base, teamspace_id: "t", parent_id: "q" }, "me")).toEqual(
      expect.objectContaining({ parent: "page:q", space: "teamspace:t", contentSeq: 3 }),
    );
    expect(remotePage({ ...base, owner_id: "me" }, "me")).toEqual(
      expect.objectContaining({ parent: "private", space: "private" }),
    );
    expect(remotePage({ ...base, owner_id: "someone" }, "me")).toBeNull();
  });

  it("keeps a renamed note where the person put it", () => {
    const workspace: WorkspaceRecord = {
      id: "w",
      name: "Acme",
      folder: "Acme",
      privateFolder: "Private",
      teamspaces: [{ id: "t", name: "General", folder: "General" }],
      cursor: null,
      pages: {
        a: remote("a", "Roadmap", "teamspace:t"),
        b: remote("b", "Mine", "teamspace:t", "a1"),
      },
    };
    const record = { id: "b", path: "Neon/Acme/General/Roadmap.md", title: "Mine" } as PageRecord;
    const laid = layout({
      root: "Neon",
      workspace,
      record: (id) => (id === "b" ? record : null),
      kept: new Map([
        ["b", { parent: "teamspace:t" as const, path: record.path, name: "Roadmap" }],
      ]),
      taken: () => [],
    });
    expect(laid.notes.get("b")).toBe("Neon/Acme/General/Roadmap.md");
    expect(laid.notes.get("a")).toBe("Neon/Acme/General/Roadmap (2).md");
  });
});

describe("attachments", () => {
  it("finds the files a page shows, each once, with their names", () => {
    const markdown =
      '![Team photo](/api/v1/files/f1)\n\n:::file [Report \\[v2\\].pdf](/api/v1/files/f2 "caption")\n\nSee [it](/api/v1/files/f1) and [elsewhere](https://example.com).\n';
    expect(fileRefs(markdown)).toEqual([
      { url: "/api/v1/files/f1", name: "Team photo" },
      { url: "/api/v1/files/f2", name: "Report [v2].pdf" },
    ]);
  });

  it("uploads by the kind its extension gives, and names a download by its type", () => {
    expect(fileKind("a/Photo.PNG")).toBe("image");
    expect(fileKind("clip.mov")).toBe("video");
    expect(fileKind("song.flac")).toBe("audio");
    expect(fileKind("report.pdf")).toBe("file");
    expect(fileKind("README")).toBe("file");
    expect(nameWithExtension("Team photo", "image/png")).toBe("Team photo.png");
    expect(nameWithExtension("diagram.png", "image/jpeg")).toBe("diagram.png");
    expect(nameWithExtension("blob", undefined)).toBe("blob");
  });
});

describe("the words of a sync", () => {
  it("tells sizes, and what a sync did", () => {
    expect(size(2048)).toBe("2 KB");
    expect(size(3 * 1024 * 1024)).toBe("3.0 MB");
    const result = emptyResult("sync");
    expect(resultText(result)).toBe("Everything is in sync.");
    result.pulled.push({ pageId: "p", path: "x.md", kind: "updated" });
    result.ask.push({ kind: "missing", pageId: "p", path: "x.md", title: "x" });
    expect(resultText(result)).toBe("Synced: 1 change from Neon, 1 question for you.");
    expect(resultText({ ...emptyResult("pull"), ran: false, errors: [{ message: "No." }] })).toBe(
      "No.",
    );
  });
});

describe("a link written as a path, as its name is two pages'", () => {
  it("still names its page once Neon renamed the teamspace, in a note edited meanwhile", async () => {
    const h = harness();
    const roadmap = h.neon.addPage(h.workspace, { teamspace_id: h.teamspace }, "Roadmap", "Ours");
    const other = h.neon.addTeamspace(h.workspace, "Other");
    h.neon.addPage(h.workspace, { teamspace_id: other }, "Roadmap", "Theirs");
    const b = h.neon.addPage(h.workspace, { teamspace_id: h.teamspace }, "B", "x");
    h.neon.edit(b, `See @[Roadmap](page:${roadmap})`);
    await h.engine.sync();
    expect(h.vault.text("Neon/Acme/General/B.md")).toBe("See [[Neon/Acme/General/Roadmap]]\n");
    h.neon.renameTeamspace(h.teamspace, "Team");
    await h.vault.write(
      "Neon/Acme/General/B.md",
      "See [[Neon/Acme/General/Roadmap]]\n\nA line of mine\n",
    );

    await h.engine.sync();

    expect(h.neon.textOf(b)).toBe(`See @[Roadmap](page:${roadmap})\n\nA line of mine`);
  });
});
