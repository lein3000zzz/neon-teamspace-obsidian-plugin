/**
 * What the vault's events cost while Obsidian waits: a folder renamed or deleted tells of each
 * file in it, and each event is taken in before the next, on the app's own thread.
 */

import { describe, expect, it } from "vitest";

import { harness, settle } from "../fixtures/sync";

const NOTES = 600;
const FOLDER = "Neon/Acme/General/Box";

async function synced() {
  const h = harness();
  const box = h.neon.addPage(h.workspace, { teamspace_id: h.teamspace }, "Box", "The box");
  for (let n = 0; n < NOTES; n += 1)
    h.neon.addPage(h.workspace, { parent_id: box }, `Note ${n}`, `Text ${n}`);
  await h.engine.sync();
  expect(h.vault.notes(FOLDER)).toHaveLength(NOTES);
  return h;
}

describe("the vault's events, many at once", () => {
  it("take a folder's rename, then a delete of it, in a moment each", async () => {
    const h = await synced();
    const files = h.vault.notes(FOLDER);

    let started = performance.now();
    await h.vault.rename(FOLDER, `${FOLDER} 2`);
    // Obsidian tells of the folder first, then of each file in it.
    h.engine.noteRenamed(FOLDER, `${FOLDER} 2`);
    for (const path of files) h.engine.noteRenamed(path, `${FOLDER} 2${path.slice(FOLDER.length)}`);
    await settle();
    const renaming = performance.now() - started;

    started = performance.now();
    for (const path of h.vault.notes(`${FOLDER} 2`)) {
      h.vault.remove(path);
      h.engine.noteDeleted(path);
    }
    h.engine.noteDeleted(`${FOLDER} 2`);
    await settle();
    const deleting = performance.now() - started;

    expect(renaming).toBeLessThan(2_000);
    expect(deleting).toBeLessThan(2_000);
    const changes = await h.engine.localChanges();
    expect(changes.changes.filter((change) => change.kinds.includes("deleted"))).toHaveLength(
      NOTES,
    );
  }, 60_000);
});
