/** Answers to the ask list, and the questions a sync puts on it. */

import { describe, expect, it } from "vitest";

import type { AskChoice } from "../../src/sync/engine";
import { harness, settle } from "../fixtures/sync";

const GENERAL = "Neon/Acme/General";

describe("an answer to a question about a note that came back since", () => {
  for (const choice of ["restore", "trash", "unlink"] as AskChoice[]) {
    it(`changes nothing, and the next sync takes the note as it is: ${choice}`, async () => {
      const h = harness();
      const id = h.neon.addPage(h.workspace, { teamspace_id: h.teamspace }, "Plan", "Line one");
      await h.engine.sync();
      const text = h.vault.text(`${GENERAL}/Plan.md`)!;
      // Gone with no event, which the sync asks about.
      h.vault.remove(`${GENERAL}/Plan.md`);
      const asked = await h.engine.sync();
      expect(asked.ask).toEqual([expect.objectContaining({ kind: "missing", pageId: id })]);
      // The note comes back, a teammate adds a line, and the person answers the old question.
      await h.vault.write(`${GENERAL}/Plan.md`, text);
      h.neon.edit(id, "Line one\n\nTeammate's line");

      await h.engine.resolve(asked.ask[0]!, choice);
      const result = await h.engine.sync();

      expect(await h.engine.askList()).toEqual([]);
      expect(result.errors).toEqual([]);
      expect(h.neon.pages.get(id)!.trashed).toBe(false);
      expect(h.neon.textOf(id)).toBe("Line one\n\nTeammate's line");
      expect(h.vault.text(`${GENERAL}/Plan.md`)).toBe("Line one\n\nTeammate's line\n");
      expect(h.neon.count("createPage")).toBe(0);
      expect(h.neon.pages.size).toBe(1);
    });
  }

  it("restores nothing over a note that appears while the answer writes it", async () => {
    const h = harness();
    const id = h.neon.addPage(h.workspace, { teamspace_id: h.teamspace }, "Plan", "Line one");
    await h.engine.sync();
    h.vault.remove(`${GENERAL}/Plan.md`);
    const asked = await h.engine.sync();
    h.neon.edit(id, "Line one\n\nTeammate's line");
    h.vault.beforeChange = (what, path) => {
      if (what === "write" && path === `${GENERAL}/Plan.md`)
        h.vault.files.set(path, "Typed just now\n");
    };

    await expect(h.engine.resolve(asked.ask[0]!, "restore")).rejects.toThrow(/sync to settle/);
    h.vault.beforeChange = null;

    expect(h.vault.text(`${GENERAL}/Plan.md`)).toBe("Typed just now\n");
    await h.engine.sync();
    // The note typed is merged into the page, and the teammate's line stays.
    expect(h.neon.textOf(id)).toContain("Teammate's line");
    expect(h.neon.pages.size).toBe(1);
  });
});

describe("an answer to a question about a note moved out that came back since", () => {
  for (const how of ["with Obsidian's event", "while Obsidian was closed"] as const) {
    it(`trashes nothing, and the note syncs as before: back ${how}`, async () => {
      const h = harness();
      const id = h.neon.addPage(h.workspace, { teamspace_id: h.teamspace }, "Alpha", "Words");
      await h.engine.sync();
      await h.vault.rename(`${GENERAL}/Alpha.md`, "Archive/Alpha.md");
      h.engine.noteRenamed(`${GENERAL}/Alpha.md`, "Archive/Alpha.md");
      await settle();
      const asked = await h.engine.sync();
      expect(asked.ask).toEqual([expect.objectContaining({ kind: "moved-out", pageId: id })]);
      await h.vault.rename("Archive/Alpha.md", `${GENERAL}/Alpha.md`);
      if (how === "with Obsidian's event") {
        h.engine.noteRenamed("Archive/Alpha.md", `${GENERAL}/Alpha.md`);
        await settle();
      }

      await expect(h.engine.resolve(asked.ask[0]!, "trash")).rejects.toThrow(/moved since/);
      const result = await h.engine.sync();

      expect(h.neon.pages.get(id)!.trashed).toBe(false);
      expect(h.neon.count("createPage")).toBe(0);
      expect(result.ask).toEqual([]);
    });
  }
});
