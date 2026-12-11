/** Attachments the person changes in the vault after they synced: sent again, as new files. */

import { describe, expect, it } from "vitest";

import { NeonApiError } from "../../src/api/errors";
import { harness } from "../fixtures/sync";

const GENERAL = "Neon/Acme/General";
const bytes = (text: string): ArrayBuffer => new TextEncoder().encode(text).buffer;
const text = (buffer: ArrayBuffer): string => new TextDecoder().decode(buffer);

describe("an attachment changed in the vault", () => {
  it("is uploaded again, its note unchanged, and the page shows the new one", async () => {
    const h = harness();
    const id = h.neon.addPage(h.workspace, { teamspace_id: h.teamspace }, "Photos", "Text");
    await h.engine.sync();
    await h.vault.writeBinary("shot.png", bytes("first version"));
    await h.vault.write(`${GENERAL}/Photos.md`, "Text\n\n![[shot.png]]\n");
    await h.engine.sync();
    expect(h.neon.count("uploadFile")).toBe(1);

    // Annotated, under the same name.
    await h.vault.writeBinary("shot.png", bytes("second version"));
    const result = await h.engine.sync();

    expect(result.errors).toEqual([]);
    expect(h.neon.count("uploadFile")).toBe(2);
    const shown = [...h.neon.files.entries()].filter(([url]) => h.neon.textOf(id).includes(url));
    expect(shown.map(([, file]) => text(file.bytes))).toEqual(["second version"]);
    expect(h.vault.text(`${GENERAL}/Photos.md`)).toBe("Text\n\n![[shot.png]]\n");
    expect((await h.engine.sync()).pushed).toEqual([]);
    expect(h.neon.count("uploadFile")).toBe(2);
  });

  it("downloaded from Neon, is sent back as the person's", async () => {
    const h = harness();
    const id = h.neon.addPage(h.workspace, { teamspace_id: h.teamspace }, "Photos", "Text");
    const url = h.neon.addFile(id, "diagram.png", bytes("Neon's diagram"));
    h.neon.edit(id, `Text\n\n![diagram.png](${url})`);
    await h.engine.sync();
    const path = "Neon/Acme/_attachments/diagram.png";
    expect(text(h.vault.files.get(path) as ArrayBuffer)).toBe("Neon's diagram");

    await h.vault.writeBinary(path, bytes("The diagram, fixed"));
    await h.engine.sync();

    const shown = [...h.neon.files.entries()].filter(([file]) => h.neon.textOf(id).includes(file));
    expect(shown.map(([, file]) => text(file.bytes))).toEqual(["The diagram, fixed"]);
    expect(h.vault.notes()).toEqual([`${GENERAL}/Photos.md`]);
  });

  it("refused by Neon, leaves the page the copy it has", async () => {
    const h = harness();
    const id = h.neon.addPage(h.workspace, { teamspace_id: h.teamspace }, "Photos", "Text");
    await h.engine.sync();
    await h.vault.writeBinary("shot.png", bytes("first version"));
    await h.vault.write(`${GENERAL}/Photos.md`, "Text\n\n![[shot.png]]\n");
    await h.engine.sync();
    const before = h.neon.textOf(id);
    await h.vault.writeBinary("shot.png", bytes("a version far too large"));
    h.neon.fault("uploadFile", {
      kind: "error",
      error: new NeonApiError(413, "file_too_large", "Too large."),
    });

    const result = await h.engine.sync();

    expect(result.errors.map((error) => error.code)).toEqual(["file_too_large"]);
    expect(h.neon.textOf(id)).toBe(before);
    expect((await h.engine.sync()).pushed).toEqual([]);
  });
});
