/**
 * What the panel shows without syncing: the vault's changes, Neon's changes from a listing, and
 * the conflicts kept until dismissed. Looking writes nothing, to the vault, Neon or the state.
 */

import { describe, expect, it } from "vitest";

import { DELETE_GRACE } from "../../src/sync/engine";
import { harness, settle } from "../fixtures/sync";

const GENERAL = "Neon/Acme/General";

async function twoPages() {
  const h = harness();
  const { neon, workspace, teamspace } = h;
  const a = neon.addPage(workspace, { teamspace_id: teamspace }, "Alpha", "Alpha's text");
  const b = neon.addPage(workspace, { teamspace_id: teamspace }, "Beta", "Beta's text");
  await h.engine.sync();
  return { h, a, b };
}

/** Waits for the engine's events to be written down, then what a look must leave as it was. */
async function settled(h: ReturnType<typeof harness>): Promise<string> {
  await settle();
  await h.engine.save();
  return snapshot(h);
}

/** What a look must leave as it was: the vault, the state files and Neon's pages. */
function snapshot(h: ReturnType<typeof harness>): string {
  return JSON.stringify({
    vault: [...h.vault.files.entries()],
    state: [...h.files.texts.entries()],
    neon: [...h.neon.pages.values()],
  });
}

describe("the vault's changes", () => {
  it("are none before the first sync", async () => {
    const h = harness();
    await h.vault.write(`${GENERAL}/Mine.md`, "x");
    expect(await h.engine.localChanges()).toEqual({ fresh: true, changes: [] });
  });

  it("list edits, new notes, renames, moves and deletes, as a sync would find them", async () => {
    const { h, a, b } = await twoPages();
    await h.vault.write(`${GENERAL}/Alpha.md`, "Alpha's text\n\nMore\n");
    await h.vault.write(`${GENERAL}/New.md`, "New\n");
    await h.vault.rename(`${GENERAL}/Beta.md`, `${GENERAL}/Beta two.md`);
    h.engine.noteRenamed(`${GENERAL}/Beta.md`, `${GENERAL}/Beta two.md`);
    const before = await settled(h);

    const { fresh, changes } = await h.engine.localChanges();

    expect(fresh).toBe(false);
    expect(changes).toEqual([
      { path: `${GENERAL}/Alpha.md`, pageId: a, kinds: ["changed"] },
      {
        path: `${GENERAL}/Beta two.md`,
        pageId: b,
        kinds: ["renamed"],
        from: `${GENERAL}/Beta.md`,
      },
      { path: `${GENERAL}/New.md`, pageId: null, kinds: ["created"] },
    ]);
    expect(snapshot(h)).toBe(before);
  });

  it("leave out a change Neon would not see, and tell a delete in its grace", async () => {
    const { h, b } = await twoPages();
    await h.vault.write(`${GENERAL}/Alpha.md`, "---\nmine: yes\n---\nAlpha's text\n");
    h.vault.remove(`${GENERAL}/Beta.md`);
    h.engine.noteDeleted(`${GENERAL}/Beta.md`);
    await settle();

    expect((await h.engine.localChanges()).changes).toEqual([
      { path: `${GENERAL}/Beta.md`, pageId: b, kinds: ["deleted"], pending: true },
    ]);

    h.timers.advance(DELETE_GRACE);
    await settle();
    expect((await h.engine.localChanges()).changes).toEqual([
      { path: `${GENERAL}/Beta.md`, pageId: b, kinds: ["deleted"] },
    ]);
  });

  it("tell a note gone without a delete, which the sync will ask about", async () => {
    const { h, a } = await twoPages();
    h.vault.remove(`${GENERAL}/Alpha.md`);

    expect((await h.engine.localChanges()).changes).toEqual([
      { path: `${GENERAL}/Alpha.md`, pageId: a, kinds: ["missing"] },
    ]);
    expect(await h.engine.askList()).toEqual([]);
  });
});

describe("Neon's changes", () => {
  it("list pages made, changed, renamed, moved and trashed, and pull nothing", async () => {
    const { h, a, b } = await twoPages();
    const { neon, workspace, teamspace } = h;
    const c = neon.addPage(workspace, { teamspace_id: teamspace }, "Gamma", "New in Neon");
    neon.edit(a, "Alpha edited");
    neon.rename(b, "Beta renamed");
    const before = await settled(h);
    const reads = neon.count("pageMarkdown");

    const check = await h.engine.check();

    expect(check.errors).toEqual([]);
    expect(check.changes).toEqual([
      {
        pageId: a,
        workspaceId: workspace,
        title: "Alpha",
        path: `${GENERAL}/Alpha.md`,
        kinds: ["changed"],
      },
      {
        pageId: b,
        workspaceId: workspace,
        title: "Beta renamed",
        path: `${GENERAL}/Beta.md`,
        kinds: ["renamed"],
      },
      {
        pageId: c,
        workspaceId: workspace,
        title: "Gamma",
        path: `${GENERAL}/Gamma.md`,
        kinds: ["created"],
      },
    ]);
    expect(snapshot(h)).toBe(before);
    expect(neon.count("pageMarkdown")).toBe(reads);

    neon.trash(a);
    neon.move(b, { parent_id: c });
    const later = await h.engine.check();
    expect(later.changes.map((change) => [change.title, change.kinds])).toEqual([
      ["Alpha", ["trashed"]],
      ["Beta renamed", ["renamed", "moved"]],
      ["Gamma", ["created"]],
    ]);
  });

  it("are none after a sync, the device's own pushes included", async () => {
    const { h } = await twoPages();
    await h.vault.write(`${GENERAL}/Alpha.md`, "Alpha's text\n\nFrom here\n");
    await h.vault.write(`${GENERAL}/New.md`, "New\n");
    await h.engine.sync();

    expect((await h.engine.check()).changes).toEqual([]);
  });

  it("tell a teammate's edit after the device's own push", async () => {
    const { h, a } = await twoPages();
    await h.vault.write(`${GENERAL}/Alpha.md`, "Alpha's text\n\nFrom here\n");
    await h.engine.sync();
    h.neon.edit(a, "Alpha's text\n\nFrom here\n\nFrom Neon");

    expect((await h.engine.check()).changes).toEqual([
      expect.objectContaining({ pageId: a, kinds: ["changed"] }),
    ]);
  });

  it("are not looked for on a device that does not sync", async () => {
    const { h } = await twoPages();
    h.settings.syncs = false;
    await expect(h.engine.check()).rejects.toThrow(/turn on 'This device syncs with Neon'/);
  });
});

describe("conflicts", () => {
  it("are kept until dismissed, and settled when their copy is deleted", async () => {
    const { h, a, b } = await twoPages();
    // Both change the same paragraph of Alpha; Beta's base is lost, so its note is copied.
    h.neon.edit(a, "Alpha in Neon");
    await h.vault.write(`${GENERAL}/Alpha.md`, "Alpha here\n");
    await h.vault.write(`${GENERAL}/Beta.md`, "Beta here\n");
    for (const key of [...h.bases.texts.keys()])
      if (key.startsWith(`${b} `)) h.bases.texts.delete(key);

    const result = await h.engine.sync();
    expect(result.conflicts.map((conflict) => conflict.kind).sort()).toEqual(["block", "copy"]);

    const kept = await h.engine.conflicts();
    expect(kept.map((conflict) => conflict.pageId).sort()).toEqual([a, b].sort());

    // Another sync keeps them, once each.
    await h.engine.sync();
    expect(await h.engine.conflicts()).toHaveLength(2);

    const block = kept.find((conflict) => conflict.kind === "block")!;
    await h.engine.dismissConflict(block.id);
    const copy = kept.find((conflict) => conflict.kind === "copy")!;
    expect(copy.kind === "copy" && copy.copy).toMatch(/^Neon conflicts\//);
    if (copy.kind === "copy") h.vault.remove(copy.copy!);

    expect(await h.engine.conflicts()).toEqual([]);
    // They stay gone after a restart.
    expect(await h.restart().conflicts()).toEqual([]);
  });

  it("link to the page in Neon, at its thread", async () => {
    const { h, a } = await twoPages();
    expect(h.engine.pageUrl(null, a, { thread: "t1" })).toBe(
      `https://neon.example.com/w/acme/p/${a}?comment=t1`,
    );
    expect(h.engine.pageUrl(h.workspace, a, { block: "b1" })).toBe(
      `https://neon.example.com/w/acme/p/${a}?block=b1`,
    );
    expect(h.engine.pageUrl(null, "unknown")).toBeNull();
  });
});

describe("the ask list", () => {
  it("brings a page back into the folder when a note moved out syncs again", async () => {
    const { h, a } = await twoPages();
    await h.vault.rename(`${GENERAL}/Alpha.md`, "Archive/Alpha.md");
    h.engine.noteRenamed(`${GENERAL}/Alpha.md`, "Archive/Alpha.md");
    await settle();
    const result = await h.engine.sync();
    expect(result.ask).toEqual([expect.objectContaining({ kind: "moved-out", pageId: a })]);

    await h.engine.resolve(result.ask[0]!, "restore");
    await h.engine.sync();

    expect(h.vault.notes()).toEqual([
      "Archive/Alpha.md",
      `${GENERAL}/Alpha.md`,
      `${GENERAL}/Beta.md`,
    ]);
    expect(h.neon.pages.get(a)!.trashed).toBe(false);
  });
});

describe("looks at the vault, one after another", () => {
  it("read again only the notes changed since the last look", async () => {
    const h = harness();
    for (const title of ["One", "Two", "Three", "Four", "Five"])
      h.neon.addPage(h.workspace, { teamspace_id: h.teamspace }, title, `${title}'s text`);
    await h.engine.sync();
    await h.engine.localChanges();
    await h.vault.write("Neon/Acme/General/Two.md", "Two's text\n\nMore\n");
    const reads = h.vault.reads.length;

    const { changes } = await h.engine.localChanges();

    expect(h.vault.reads.slice(reads)).toEqual(["Neon/Acme/General/Two.md"]);
    expect(changes).toEqual([expect.objectContaining({ kinds: ["changed"] })]);
  });
});
