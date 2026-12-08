/**
 * Random runs of renames, moves, edits, deletes and trashes on both sides, each followed by a
 * sync, now and then after a sync of one note or folder alone, checked against what a sync must
 * never do: lose a paragraph written on either side, make a page twice, trash a page nobody
 * deleted, or leave the vault and Neon apart once nothing changes any more. SEEDS, FROM and
 * STEPS in the environment set which runs and how long, for a longer search than the tests make
 * by default; LOG prints each step, with `--silent=false`.
 */

import { describe, expect, it } from "vitest";

import { DELETE_GRACE } from "../../src/sync/engine";
import type { SyncResult } from "../../src/sync/result";
import { harness, settle, type Harness } from "../fixtures/sync";

/** A small seeded random number generator, so a failing run can be replayed. */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

const ROOT = "Neon/Acme/General";

interface World {
  h: Harness;
  next: () => number;
  /** Paragraphs written on either side, which must end up in Neon or a conflict copy. */
  written: string[];
  /** Pages deleted here or trashed in Neon, which may go to the trash. */
  doomed: Set<string>;
  /** The texts of notes the person deleted. */
  deleted: string[];
  /** Pages Neon renamed or moved since the last sync. */
  placed: Set<string>;
  counter: number;
}

function pick<T>(world: World, items: readonly T[]): T | undefined {
  return items.length === 0 ? undefined : items[Math.floor(world.next() * items.length)];
}

function livePages(world: World) {
  return [...world.h.neon.pages.values()].filter((page) => !page.trashed && page.kind === "page");
}

async function remoteStep(world: World): Promise<void> {
  const { neon } = world.h;
  const page = pick(world, livePages(world));
  if (page === undefined) return;
  const roll = world.next();
  world.counter += 1;
  if (roll < 0.4) {
    const line = `Neon paragraph ${world.counter}`;
    world.written.push(line);
    neon.edit(page.id, `${neon.textOf(page.id)}\n\n${line}`);
  } else if (roll < 0.65) {
    world.placed.add(page.id);
    neon.rename(page.id, `${page.title.split(" ")[0]} r${world.counter}`);
  } else if (roll < 0.85) {
    const target = pick(
      world,
      livePages(world).filter(
        (other) => other.id !== page.id && !isUnder(world, other.id, page.id),
      ),
    );
    world.placed.add(page.id);
    if (target !== undefined && world.next() < 0.6) neon.move(page.id, { parent_id: target.id });
    else neon.move(page.id, { teamspace_id: world.h.teamspace });
  } else if (roll < 0.92) {
    for (const doomed of [page.id, ...descendants(world, page.id)]) world.doomed.add(doomed);
    neon.trash(page.id);
  }
}

function isUnder(world: World, id: string, ancestor: string): boolean {
  let current = world.h.neon.pages.get(id);
  while (current?.parentId) {
    if (current.parentId === ancestor) return true;
    current = world.h.neon.pages.get(current.parentId);
  }
  return false;
}

function descendants(world: World, id: string): string[] {
  return livePages(world)
    .filter((page) => isUnder(world, page.id, id))
    .map((page) => page.id);
}

async function localStep(world: World): Promise<void> {
  const { vault, engine } = world.h;
  const notes = vault.notes(ROOT);
  const path = pick(world, notes);
  const roll = world.next();
  world.counter += 1;
  if (path === undefined || roll < 0.15) {
    const title = `Local ${world.counter}`;
    const line = `Local paragraph ${world.counter}`;
    world.written.push(line);
    const folder = path === undefined || world.next() < 0.5 ? ROOT : path.slice(0, -3);
    await vault.write(`${folder}/${title}.md`, `${line}\n`);
    return;
  }
  if (roll < 0.55) {
    const line = `Local paragraph ${world.counter}`;
    world.written.push(line);
    await vault.write(path, `${vault.text(path)!.trimEnd()}\n\n${line}\n`);
  } else if (roll < 0.75) {
    const to = `${path.slice(0, path.lastIndexOf("/"))}/Renamed ${world.counter}.md`;
    await vault.rename(path, to);
    engine.noteRenamed(path, to);
  } else if (roll < 0.9) {
    const target = pick(
      world,
      notes.filter((other) => other !== path && !other.startsWith(`${path.slice(0, -3)}/`)),
    );
    if (target === undefined) return;
    const to = `${target.slice(0, -3)}/${path.slice(path.lastIndexOf("/") + 1)}`;
    if (vault.files.has(to)) return;
    await vault.rename(path, to);
    engine.noteRenamed(path, to);
  } else {
    // Only notes of pages with no sub-pages, which a delete trashes without asking.
    if (notes.some((other) => other.startsWith(`${path.slice(0, -3)}/`))) return;
    // What the person deletes is theirs to lose, unless it reached Neon first.
    world.deleted.push(vault.text(path)!);
    vault.remove(path);
    engine.noteDeleted(path);
    for (const page of livePages(world)) world.doomed.add(page.id);
  }
  await settle();
}

async function run(seed: number, log?: (line: string) => void): Promise<void> {
  const h = harness();
  const world: World = {
    h,
    next: random(seed),
    written: [],
    doomed: new Set(),
    deleted: [],
    placed: new Set(),
    counter: 0,
  };
  for (const title of ["Alpha", "Beta", "Gamma"]) {
    const line = `${title} paragraph`;
    world.written.push(line);
    h.neon.addPage(h.workspace, { teamspace_id: h.teamspace }, title, line);
  }
  await h.engine.sync();
  const before = h.neon.pages.size;
  let created = 0;
  // A rename made here gives way only to one Neon made too.
  const checkRenames = (result: SyncResult): void => {
    for (const conflict of result.conflicts) {
      if (conflict.kind === "copy" && conflict.reason === "renamed-both")
        expect(world.placed.has(conflict.pageId), `seed ${seed}: ${conflict.path}`).toBe(true);
    }
  };

  for (let step = 0; step < Number(process.env.STEPS ?? 6); step += 1) {
    for (let n = 0; n < 2; n += 1) await remoteStep(world);
    for (let n = 0; n < 2; n += 1) await localStep(world);
    h.timers.advance(DELETE_GRACE);
    await settle();
    if (world.next() < 0.5) {
      // "Sync this only", on a note or a folder, then more changes in Neon.
      const folders = [...h.vault.folders].filter((folder) => folder.startsWith(`${ROOT}/`));
      const target = pick(world, [...h.vault.notes(ROOT), ...folders]);
      if (target !== undefined) {
        log?.(`--- step ${step}: sync ${target} only; vault ${JSON.stringify(h.vault.notes())}`);
        const scoped = await h.engine.sync("sync", [target]);
        log?.(
          JSON.stringify({ pulled: scoped.pulled, pushed: scoped.pushed, errors: scoped.errors }),
        );
        // Neon may refuse a move, as in any sync, and a note made under a page Neon trashed has
        // no page above it until the next sync makes one for its folder; nothing else is wrong.
        const wrong = scoped.errors.filter(
          (error) => error.code === undefined && !error.message.endsWith("no place in Neon."),
        );
        expect(wrong, `seed ${seed}: ${target}`).toEqual([]);
        created += scoped.pushed.filter((change) => change.kind === "created").length;
        checkRenames(scoped);
      }
      await remoteStep(world);
    }
    log?.(`--- step ${step}: vault ${JSON.stringify(h.vault.notes())}`);
    const result = await h.engine.sync();
    log?.(
      JSON.stringify({
        pulled: result.pulled,
        pushed: result.pushed,
        conflicts: result.conflicts,
        errors: result.errors,
        ask: result.ask,
        waiting: result.waiting,
      }),
    );
    log?.(
      `after: vault ${JSON.stringify(h.vault.notes())}; neon ${JSON.stringify([...h.neon.pages.values()].map((p) => `${p.title}${p.trashed ? "(t)" : ""}<${p.parentId?.slice(-2) ?? "-"}`))}`,
    );
    created += result.pushed.filter((change) => change.kind === "created").length;
    checkRenames(result);
    world.placed.clear();
    for (const item of result.ask)
      await h.engine.resolve(item, item.kind === "moved-out" ? "keep" : "restore");
  }
  const settled = await h.engine.sync();
  created += settled.pushed.filter((change) => change.kind === "created").length;
  const last = await h.engine.sync();

  // Nothing is made twice: Neon has the pages it began with and one for each note created.
  expect(h.neon.pages.size).toBe(before + created);
  // Once nothing changes, nothing goes either way.
  expect(last.pushed).toEqual([]);
  expect(last.pulled).toEqual([]);
  expect(last.errors).toEqual([]);
  // No paragraph is lost: each is in Neon, in a page or in its trash, or in a conflict copy.
  const everywhere = [
    ...[...h.neon.pages.keys()].map((id) => h.neon.textOf(id)),
    ...h.vault.notes("Neon conflicts").map((path) => h.vault.text(path)!),
  ].join("\n");
  for (const line of world.written) {
    if (world.deleted.some((text) => text.includes(line))) continue;
    expect(everywhere, `seed ${seed}: ${line}`).toContain(line);
  }
  // Each page out of the trash has one note, which says what the page says.
  const live = livePages(world);
  const notes = h.vault.notes("Neon").map((path) => h.vault.text(path)!.trimEnd());
  expect(notes.length, `seed ${seed}: notes`).toBe(live.length);
  for (const page of live) {
    expect(notes, `seed ${seed}: ${page.title}`).toContain(h.neon.textOf(page.id).trimEnd());
  }
  // Nothing went to the trash that nobody deleted or trashed.
  for (const page of h.neon.pages.values()) {
    if (page.trashed) expect(world.doomed.has(page.id), `seed ${seed}: ${page.title}`).toBe(true);
  }
}

describe("random runs of changes on both sides", () => {
  for (
    let seed = Number(process.env.FROM ?? 1);
    seed <= Number(process.env.SEEDS ?? 40);
    seed += 1
  ) {
    it(`converges and loses nothing, seed ${seed}`, async () => {
      await run(seed, process.env.LOG ? (line) => console.log(line) : undefined);
    });
  }
});
