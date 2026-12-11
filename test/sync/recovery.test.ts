import { describe, expect, it } from "vitest";

import { NeonApiError } from "../../src/api/errors";
import { bytesOf, textOf } from "../../src/api/http";
import { FakeNeon } from "../fixtures/neon";
import { harness, settle } from "../fixtures/sync";
import { MemoryVault } from "../fixtures/vault";

const GENERAL = "Neon/Acme/General";

describe("attachments", () => {
  it("downloads a page's files into the workspace's folder, which the note links to", async () => {
    const h = harness();
    const id = h.neon.addPage(h.workspace, { teamspace_id: h.teamspace }, "Photos", "");
    const url = h.neon.addFile(id, "diagram.png", bytesOf("png bytes"));
    const pdf = h.neon.addFile(id, "Report.pdf", bytesOf("pdf bytes"), "application/pdf");
    h.neon.edit(id, `![diagram.png](${url})\n\n:::file [Report.pdf](${pdf})`);

    const result = await h.engine.sync();

    expect(result.attachments.downloaded).toBe(2);
    expect(h.plans[0]).toEqual(expect.objectContaining({ notes: 1, attachments: 2 }));
    expect(
      textOf({
        status: 200,
        headers: {},
        body: (await h.vault.readBinary("Neon/Acme/_attachments/diagram.png"))!,
      }),
    ).toBe("png bytes");
    expect(h.vault.text(`${GENERAL}/Photos.md`)).toBe(
      "![[diagram.png]]\n\n:::file [Report.pdf](Report.pdf)\n",
    );

    // A second sync downloads nothing again, and sends nothing.
    const again = await h.engine.sync();
    expect(again.attachments.downloaded).toBe(0);
    expect(h.neon.count("editMarkdown")).toBe(0);
  });

  it("uploads a new local file a note links to, once, wherever it is, and never moves it", async () => {
    const h = harness();
    const id = h.neon.addPage(h.workspace, { teamspace_id: h.teamspace }, "Photos", "Text");
    await h.engine.sync();
    await h.vault.writeBinary("Pasted image.png", bytesOf("local png"));
    await h.vault.write(`${GENERAL}/Photos.md`, "Text\n\n![[Pasted image.png]]\n");
    h.neon.fault("uploadFile", { kind: "lose" });

    const result = await h.engine.sync();

    expect(result.errors).toEqual([]);
    expect(result.attachments.uploaded).toBe(1);
    expect([...h.neon.files.values()].filter((file) => file.pageId === id)).toHaveLength(1);
    const [url] = [...h.neon.files.keys()];
    expect(h.neon.textOf(id)).toBe(`Text\n\n![Pasted image.png](${url})`);
    expect(h.vault.text(`${GENERAL}/Photos.md`)).toBe("Text\n\n![[Pasted image.png]]\n");
    expect(h.vault.files.has("Pasted image.png")).toBe(true);

    // Deleting the local file sends nothing.
    h.vault.remove("Pasted image.png");
    h.engine.noteDeleted("Pasted image.png");
    await h.engine.sync();
    expect(h.neon.files.size).toBe(1);
  });

  it("makes a page of a new note with a local image, the image uploaded to it", async () => {
    const h = harness();
    h.neon.addPage(h.workspace, { teamspace_id: h.teamspace }, "Existing", "x");
    await h.engine.sync();
    await h.vault.writeBinary("photo.png", bytesOf("png"));
    await h.vault.write(`${GENERAL}/Trip.md`, "Our trip\n\n![[photo.png]]\n");

    const result = await h.engine.sync();

    expect(result.errors).toEqual([]);
    const trip = h.neon.pageByTitle("Trip")!;
    const [url] = [...h.neon.files.entries()].find(([, file]) => file.pageId === trip.id)!;
    expect(h.neon.textOf(trip.id)).toBe(`Our trip\n\n![photo.png](${url})`);
    expect(h.vault.text(`${GENERAL}/Trip.md`)).toBe("Our trip\n\n![[photo.png]]\n");
    expect((await h.engine.sync()).pushed).toEqual([]);
  });

  it("sends an image Neon does not show as a file", async () => {
    const h = harness();
    const id = h.neon.addPage(h.workspace, { teamspace_id: h.teamspace }, "Photos", "Text");
    await h.engine.sync();
    await h.vault.writeBinary("Neon/photo.heic", bytesOf("heic"));
    await h.vault.write(`${GENERAL}/Photos.md`, "Text\n\n[[photo.heic]]\n");

    const result = await h.engine.sync();

    expect(result.errors).toEqual([]);
    expect(h.neon.textOf(id)).toMatch(/^Text\n\n\[photo\.heic\]\(\/api\/v1\/files\/.+\)$/);
  });
});

describe("attachments too large for the device", () => {
  it("are neither read nor uploaded, and the note's other changes go", async () => {
    const h = harness();
    h.settings.maxFileBytes = 1024;
    const id = h.neon.addPage(h.workspace, { teamspace_id: h.teamspace }, "Photos", "Text");
    await h.engine.sync();
    await h.vault.writeBinary("big.mov", new ArrayBuffer(4096));
    await h.vault.write(`${GENERAL}/Photos.md`, "Text\n\nMore\n\n![[big.mov]]\n");

    const result = await h.engine.sync();

    expect(h.vault.binaryReads).not.toContain("big.mov");
    expect(h.neon.count("uploadFile")).toBe(0);
    expect(result.errors).toEqual([expect.objectContaining({ path: "big.mov" })]);
    expect(h.neon.textOf(id)).toContain("More");
  });

  it("are not downloaded, over the limit or, on a phone, of unknown size", async () => {
    const h = harness();
    h.settings.maxFileBytes = 1024;
    const id = h.neon.addPage(h.workspace, { teamspace_id: h.teamspace }, "Photos", "");
    const big = h.neon.addFile(id, "big.png", new ArrayBuffer(4096));
    const small = h.neon.addFile(id, "small.png", new ArrayBuffer(16));
    h.neon.edit(id, `![big.png](${big})\n\n![small.png](${small})`);

    const result = await h.engine.sync();

    expect(h.neon.calls).not.toContain(`downloadFile ${big}`);
    expect(h.neon.calls).toContain(`downloadFile ${small}`);
    expect(result.errors).toEqual([
      expect.objectContaining({ message: expect.stringMatching(/^Left big\.png/) as unknown }),
    ]);

    h.settings.strictFileSizes = true;
    const other = h.neon.addPage(h.workspace, { teamspace_id: h.teamspace }, "Other", "");
    const unknown = h.neon.addFile(other, "unknown.png", new ArrayBuffer(16));
    h.neon.edit(other, `![unknown.png](${unknown})`);
    h.neon.fileInfo = () => Promise.reject(new Error("no size"));
    await h.engine.sync();
    expect(h.neon.calls).not.toContain(`downloadFile ${unknown}`);
  });

  it("refused by Neon as too large, are not read again while their size stays", async () => {
    const h = harness();
    h.neon.addPage(h.workspace, { teamspace_id: h.teamspace }, "Photos", "Text");
    await h.engine.sync();
    await h.vault.writeBinary("big.mov", new ArrayBuffer(64));
    await h.vault.write(`${GENERAL}/Photos.md`, "Text\n\n![[big.mov]]\n");
    h.neon.uploadFile = () =>
      Promise.reject(new NeonApiError(413, "file_too_large", "The file is too large."));

    await h.engine.sync();
    expect(h.vault.binaryReads.filter((path) => path === "big.mov")).toHaveLength(1);
    await h.vault.write(`${GENERAL}/Photos.md`, "Text, edited\n\n![[big.mov]]\n");
    await h.engine.sync();

    expect(h.vault.binaryReads.filter((path) => path === "big.mov")).toHaveLength(1);
  });
});

describe("a crash in the middle of a sync", () => {
  it("loses nothing and makes nothing twice when the vault fails halfway through a pull", async () => {
    const h = harness();
    for (const title of ["One", "Two", "Three"])
      h.neon.addPage(h.workspace, { teamspace_id: h.teamspace }, title, `${title}'s text`);
    let writes = 0;
    h.vault.beforeChange = (what) => {
      if (what === "write" && ++writes === 2) h.kill();
    };

    await h.engine.sync();
    h.restart();
    const result = await h.engine.sync();

    expect(result.errors).toEqual([]);
    expect(h.vault.notes()).toEqual([
      `${GENERAL}/One.md`,
      `${GENERAL}/Three.md`,
      `${GENERAL}/Two.md`,
    ]);
    expect(h.neon.count("editMarkdown")).toBe(0);
    expect(h.neon.count("createPage")).toBe(0);
  });

  it("merges a note edited after the app quit halfway through a pull, on the base it had", async () => {
    const h = harness();
    const one = h.neon.addPage(h.workspace, { teamspace_id: h.teamspace }, "One", "One's text");
    const two = h.neon.addPage(h.workspace, { teamspace_id: h.teamspace }, "Two", "Two's text");
    await h.engine.sync();
    h.neon.edit(one, "One's text\n\nOne's teammate line");
    h.neon.edit(two, "Two's text\n\nTwo's teammate line");
    let writes = 0;
    h.vault.beforeChange = (what) => {
      if (what === "write" && ++writes === 2) h.kill();
    };
    await h.engine.sync();
    h.restart();
    // One was written before the app quit; the person adds a line to it.
    await h.vault.write(
      `${GENERAL}/One.md`,
      "One's text\n\nOne's teammate line\n\nAdded after the restart\n",
    );

    const result = await h.engine.sync();

    expect(result.conflicts).toEqual([]);
    expect(h.neon.textOf(one)).toBe("One's text\n\nOne's teammate line\n\nAdded after the restart");
    expect(h.neon.textOf(two)).toBe("Two's text\n\nTwo's teammate line");
    expect(h.vault.notes("Neon conflicts")).toEqual([]);
  });

  for (const how of ["the app quit", "the plugin stopped"] as const) {
    it(`takes a note written as Neon has it before ${how} for no edit, though Neon moved on`, async () => {
      const h = harness();
      const one = h.neon.addPage(h.workspace, { teamspace_id: h.teamspace }, "One", "Alpha");
      const two = h.neon.addPage(h.workspace, { teamspace_id: h.teamspace }, "Two", "Two's text");
      await h.engine.sync();
      h.neon.edit(one, "Beta");
      h.neon.edit(two, "Two's text, changed");
      let writes = 0;
      h.vault.beforeChange = (what) => {
        if (what !== "write" || ++writes !== 2) return;
        if (how === "the app quit") h.kill();
        h.engine.stop();
      };
      await h.engine.sync().catch(() => undefined);
      h.vault.beforeChange = null;
      expect(h.vault.text(`${GENERAL}/One.md`)).toBe("Beta\n");
      h.neon.edit(one, "Gamma");
      h.restart();

      const result = await h.engine.sync();

      expect(result.conflicts).toEqual([]);
      expect(h.neon.textOf(one)).toBe("Gamma");
      expect(h.vault.text(`${GENERAL}/One.md`)).toBe("Gamma\n");
      expect(h.neon.textOf(two)).toBe("Two's text, changed");
    });
  }

  it("makes one page of a new note when the app quit with the create sent", async () => {
    const h = harness();
    h.neon.addPage(h.workspace, { teamspace_id: h.teamspace }, "Existing", "x");
    await h.engine.sync();
    await h.vault.write(`${GENERAL}/New.md`, "Brand new");
    // The create lands, then the app quits before the answer is read.
    const create = h.neon.createPage.bind(h.neon);
    h.neon.createPage = async (...args) => {
      await create(...args);
      return h.kill();
    };

    await h.engine.sync();
    h.neon.createPage = create;
    h.restart();
    const result = await h.engine.sync();

    expect(result.errors).toEqual([]);
    expect([...h.neon.pages.values()].filter((page) => page.title === "New")).toHaveLength(1);
  });

  it("merges a note once when the answer to its merge was lost", async () => {
    const h = harness();
    const id = h.neon.addPage(
      h.workspace,
      { teamspace_id: h.teamspace },
      "Notes",
      "The first paragraph",
    );
    await h.engine.sync();
    await h.vault.write(`${GENERAL}/Notes.md`, "The first paragraph\n\nAdded here\n");
    for (let i = 0; i < 5; i += 1) h.neon.fault("editMarkdown", { kind: "lose" });

    const first = await h.engine.sync();
    expect(first.errors).toHaveLength(1);
    const second = await h.engine.sync();

    expect(second.errors).toEqual([]);
    expect(h.neon.textOf(id)).toBe("The first paragraph\n\nAdded here");
  });

  for (const more of [false, true]) {
    it(`sends a lost merge again as it was, so a teammate's later edit stands${more ? ", the note edited since" : ""}`, async () => {
      const h = harness();
      const id = h.neon.addPage(
        h.workspace,
        { teamspace_id: h.teamspace },
        "Notes",
        "Draft line\n\nAnother paragraph",
      );
      await h.engine.sync();
      await h.vault.write(`${GENERAL}/Notes.md`, "Draft line, fixed by me\n\nAnother paragraph\n");
      for (let i = 0; i < 5; i += 1) h.neon.fault("editMarkdown", { kind: "lose" });
      const first = await h.engine.sync();
      expect(first.errors).toHaveLength(1);
      h.neon.edit(id, "Draft line, fixed by me and polished by a teammate\n\nAnother paragraph");
      if (more)
        await h.vault.write(
          `${GENERAL}/Notes.md`,
          "Draft line, fixed by me\n\nAnother paragraph\n\nAdded after\n",
        );
      h.restart();

      const second = await h.engine.sync();

      expect(second.errors).toEqual([]);
      expect(second.conflicts).toEqual([]);
      expect(h.neon.textOf(id)).toBe(
        `Draft line, fixed by me and polished by a teammate\n\nAnother paragraph${more ? "\n\nAdded after" : ""}`,
      );
      expect(h.vault.text(`${GENERAL}/Notes.md`)).toBe(`${h.neon.textOf(id)}\n`);
      expect((await h.engine.sync()).pushed).toEqual([]);
    });
  }
});

describe("a device whose index is gone", () => {
  it("takes in the notes that match their pages, keeps the others as copies, and sends nothing", async () => {
    const neon = new FakeNeon();
    const first = harness({ neon });
    first.neon.addPage(first.workspace, { teamspace_id: first.teamspace }, "Same", "Same text");
    first.neon.addPage(
      first.workspace,
      { teamspace_id: first.teamspace },
      "Changed",
      "Neon's text",
    );
    await first.engine.sync();
    const vault = new MemoryVault();
    for (const [path, value] of first.vault.files) vault.files.set(path, value);
    for (const folder of first.vault.folders) vault.folders.add(folder);
    await vault.write(`${GENERAL}/Changed.md`, "A local text\n");
    await vault.write(`${GENERAL}/Local only.md`, "Mine\n");

    const second = harness({ neon, vault, device: "device-2" });
    const result = await second.engine.sync();

    expect(second.plans[0]).toEqual(expect.objectContaining({ existing: 3 }));
    expect(result.conflicts).toEqual([
      expect.objectContaining({ kind: "copy", reason: "no-base" }),
    ]);
    expect(vault.text(`${GENERAL}/Changed.md`)).toBe("Neon's text\n");
    expect(result.ask).toEqual([
      expect.objectContaining({ kind: "unmatched", path: `${GENERAL}/Local only.md` }),
    ]);
    expect(neon.count("editMarkdown")).toBe(0);
    expect(neon.count("createPage")).toBe(0);

    // Not at the next sync either, until the person says to make a page of it.
    await second.engine.sync();
    expect(neon.count("createPage")).toBe(0);
    await second.engine.resolve(result.ask[0]!, "restore");
    await second.engine.sync();
    expect(neon.pageByTitle("Local only")).toBeDefined();
    expect(neon.count("createPage")).toBe(1);
  });

  it("takes in a note of a page Neon renamed or moved since, and makes no second page", async () => {
    const neon = new FakeNeon();
    const first = harness({ neon });
    const plan = neon.addPage(
      first.workspace,
      { teamspace_id: first.teamspace },
      "Plan",
      "The plan",
    );
    const goals = neon.addPage(first.workspace, { teamspace_id: first.teamspace }, "Goals", "Ours");
    await first.engine.sync();
    neon.rename(plan, "Plan 2027");
    neon.move(goals, { parent_id: plan });
    const old = neon.addPage(first.workspace, { teamspace_id: first.teamspace }, "Old", "Gone");
    await first.engine.sync();
    neon.trash(old);
    const vault = new MemoryVault();
    for (const [path, value] of first.vault.files) vault.files.set(path, value);
    for (const folder of first.vault.folders) vault.folders.add(folder);
    // This vault is as it was before Neon's changes, and Old's note is still in it.
    vault.files.clear();
    await vault.write(`${GENERAL}/Plan.md`, "The plan\n");
    await vault.write(`${GENERAL}/Goals.md`, "Ours\n");
    await vault.write(`${GENERAL}/Old.md`, "Gone\n");

    const second = harness({ neon, vault, device: "device-2" });
    const result = await second.engine.sync();
    await second.engine.sync();

    expect(neon.count("createPage")).toBe(0);
    expect(neon.count("editMarkdown")).toBe(0);
    expect(vault.notes(GENERAL)).toEqual([
      `${GENERAL}/Old.md`,
      `${GENERAL}/Plan 2027.md`,
      `${GENERAL}/Plan 2027/Goals.md`,
    ]);
    expect(result.ask).toEqual([
      expect.objectContaining({ kind: "unmatched", path: `${GENERAL}/Old.md` }),
    ]);
    // Left out of Neon, it stays as it is.
    await second.engine.resolve(result.ask[0]!, "keep");
    await second.engine.sync();
    expect(neon.count("createPage")).toBe(0);
    expect(await second.engine.askList()).toEqual([]);
  });
});

describe("syncing switched back to a device that synced the vault before", () => {
  for (const renamed of [true, false]) {
    it(`takes the folder in afresh, as the other device left it${renamed ? ", a page renamed" : ""}`, async () => {
      const neon = new FakeNeon();
      const shared = { mark: null as string | null };
      const a = harness({ neon, shared, device: "device-a" });
      const p = neon.addPage(a.workspace, { teamspace_id: a.teamspace }, "P", "Alpha");
      await a.engine.sync();
      a.settings.syncs = false;
      // Another tool carries the vault; the other device syncs it now.
      const b = harness({ neon, vault: a.vault, shared, device: "device-b" });
      await b.engine.sync();
      if (renamed) neon.rename(p, "Q");
      neon.edit(p, "Beta");
      await b.engine.sync();
      const path = `${GENERAL}/${renamed ? "Q" : "P"}.md`;
      expect(a.vault.text(path)).toBe("Beta\n");
      b.settings.syncs = false;
      neon.edit(p, "Gamma");
      a.settings.syncs = true;

      const result = await a.engine.sync();

      expect(neon.count("createPage")).toBe(0);
      expect(neon.textOf(p)).toBe("Gamma");
      expect([...neon.pages.values()].filter((page) => !page.trashed)).toHaveLength(1);
      expect(result.ask).toEqual([]);
      expect(a.vault.text(path)).toBe("Gamma\n");
      expect(a.plans).toHaveLength(2);
    });
  }
});

describe("a note a device with no index could not match", () => {
  for (const answer of [null, "keep"] as const) {
    it(`stays unmatched when renamed with no event${answer === null ? "" : ", left out of Neon"}`, async () => {
      const neon = new FakeNeon();
      const first = harness({ neon });
      neon.addPage(first.workspace, { teamspace_id: first.teamspace }, "Kept", "Kept's text");
      await first.engine.sync();
      const vault = new MemoryVault();
      for (const [path, value] of first.vault.files) vault.files.set(path, value);
      for (const folder of first.vault.folders) vault.folders.add(folder);
      await vault.write(`${GENERAL}/Mine.md`, "A note of mine alone\n");
      const second = harness({ neon, vault, device: "device-2" });
      const asked = await second.engine.sync();
      expect(asked.ask).toEqual([
        expect.objectContaining({ kind: "unmatched", path: `${GENERAL}/Mine.md` }),
      ]);
      if (answer !== null) await second.engine.resolve(asked.ask[0]!, answer);
      second.restart();
      await vault.rename(`${GENERAL}/Mine.md`, `${GENERAL}/Mine old.md`);

      const result = await second.engine.sync();

      expect(neon.count("createPage")).toBe(0);
      expect(result.ask).toEqual(
        answer === null
          ? [expect.objectContaining({ kind: "unmatched", path: `${GENERAL}/Mine old.md` })]
          : [],
      );
      await second.engine.sync();
      expect(neon.count("createPage")).toBe(0);
    });
  }
});

describe("the vault's events", () => {
  it("are saved at once, and once more as a burst of them ends, a folder's moves together", async () => {
    const h = harness();
    const top = h.neon.addPage(h.workspace, { teamspace_id: h.teamspace }, "Top", "t");
    for (const title of ["A", "B", "C", "D", "E"])
      h.neon.addPage(h.workspace, { parent_id: top }, title, title);
    await h.engine.sync();
    const saves = (): number => (h.files.texts.size === 0 ? 0 : savesOf(h));
    const before = saves();
    // Obsidian tells of the folder, then of each file in it.
    h.engine.noteRenamed(`${GENERAL}/Top`, `${GENERAL}/Renamed`);
    for (const title of ["A", "B", "C", "D", "E"])
      h.engine.noteRenamed(`${GENERAL}/Top/${title}.md`, `${GENERAL}/Renamed/${title}.md`);
    await settle();
    // The first at once, as the app may quit a moment later; the rest as the burst ends.
    expect(saves()).toBe(before + 1);

    h.timers.advance(1_000);
    await settle();
    expect(saves()).toBe(before + 2);
    h.timers.advance(1_000);
    await settle();
    expect(saves()).toBe(before + 2);
  });

  it("keep a rename made a moment before the app quits", async () => {
    const h = harness();
    h.neon.addPage(h.workspace, { teamspace_id: h.teamspace }, "One", "x");
    await h.engine.sync();
    // Renamed in place, with a new text: only the event tells it was a rename.
    await h.vault.rename(`${GENERAL}/One.md`, `${GENERAL}/Two.md`);
    await h.vault.write(`${GENERAL}/Two.md`, "x, and a line nothing else holds\n\nAnd another\n");
    h.engine.noteRenamed(`${GENERAL}/One.md`, `${GENERAL}/Two.md`);
    await settle();
    // Killed before the burst's save: nothing written from now on lands.
    expect(() => h.kill()).toThrow();
    h.engine.stop();
    await settle();

    h.restart();
    const result = await h.engine.sync();

    expect(result.pushed.map((change) => change.kind).sort()).toEqual(["merged", "renamed"]);
    expect(result.ask).toEqual([]);
    expect(h.neon.count("createPage")).toBe(0);
  });

  it("waiting to be saved are saved as the plugin stops", async () => {
    const h = harness();
    h.neon.addPage(h.workspace, { teamspace_id: h.teamspace }, "One", "x");
    await h.engine.sync();
    // Renamed in place, with a new text: only the event tells it was a rename.
    await h.vault.rename(`${GENERAL}/One.md`, `${GENERAL}/Two.md`);
    h.engine.noteRenamed(`${GENERAL}/One.md`, `${GENERAL}/Two.md`);
    await settle();
    // The second of the burst waits for the next second's save.
    await h.vault.rename(`${GENERAL}/Two.md`, `${GENERAL}/Three.md`);
    await h.vault.write(`${GENERAL}/Three.md`, "x, and more\n");
    h.engine.noteRenamed(`${GENERAL}/Two.md`, `${GENERAL}/Three.md`);
    await settle();

    h.restart();
    await settle();

    expect((await h.engine.localChanges()).changes).toEqual([
      expect.objectContaining({ path: `${GENERAL}/Three.md`, kinds: ["changed", "renamed"] }),
    ]);
  });
});

/** How many times the state was saved: its sequence number. */
function savesOf(h: ReturnType<typeof harness>): number {
  return Math.max(
    ...[...h.files.texts.values()].map((text) => (JSON.parse(text) as { seq: number }).seq),
  );
}

describe("the state between starts", () => {
  it("keeps the index across a restart, so nothing is pulled again", async () => {
    const h = harness();
    h.neon.addPage(h.workspace, { teamspace_id: h.teamspace }, "One", "x");
    await h.engine.sync();
    const reads = h.neon.count("pageMarkdown");

    h.restart();
    const result = await h.engine.sync();

    expect(result.pulled).toEqual([]);
    expect(h.neon.count("pageMarkdown")).toBe(reads);
    expect(h.plans).toHaveLength(1);
  });
});

describe("the plugin unloading during a sync", () => {
  it("changes nothing in the vault, the bases or the state once it stopped", async () => {
    const h = harness();
    h.neon.addPage(h.workspace, { teamspace_id: h.teamspace }, "One", "x");
    await h.engine.sync();
    h.neon.addPage(h.workspace, { teamspace_id: h.teamspace }, "Two", "Two's text");
    h.neon.addPage(h.workspace, { teamspace_id: h.teamspace }, "Three", "Three's text");
    await h.vault.write(`${GENERAL}/Mine.md`, "Mine\n");
    // The pull waits on Neon; the plugin unloads meanwhile.
    let release = (): void => undefined;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reached = (): void => undefined;
    const waiting = new Promise<void>((resolve) => {
      reached = resolve;
    });
    const read = h.neon.pageMarkdown.bind(h.neon);
    h.neon.pageMarkdown = async (id) => {
      reached();
      await blocked;
      return read(id);
    };
    const running = h.engine.sync();
    await waiting;
    h.engine.stop();
    const notes = h.vault.notes();
    const writes = h.vault.writes.length;
    const bases = new Map(h.bases.texts);
    const state = new Map(h.files.texts);
    const calls = h.neon.calls.length;

    release();
    const result = await running;

    expect(result.ran).toBe(false);
    expect(h.vault.notes()).toEqual(notes);
    expect(h.vault.writes.length).toBe(writes);
    expect(h.bases.texts).toEqual(bases);
    expect(h.files.texts).toEqual(state);
    // Only the reads already on their way were answered: nothing else was sent.
    expect(h.neon.calls.slice(calls).every((call) => call.startsWith("pageMarkdown"))).toBe(true);
    await expect(
      h.engine.resolve({ kind: "missing", pageId: "x", path: "y", title: "z" }, "trash"),
    ).rejects.toThrow(/stopped/);
  });
});
