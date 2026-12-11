/**
 * Random runs of renames, moves, edits, deletes and trashes on both sides, each followed by a
 * sync, now and then after a sync of one note or folder alone, checked against what a sync must
 * never do: lose a paragraph written on either side, make a page twice, trash a page nobody
 * deleted, or leave the vault and Neon apart once nothing changes any more.
 *
 * Beside plain edits, the person moves notes out of the root folder and back, deletes a note and
 * renames another onto its name, renames and moves notes while Obsidian is closed, or outside it
 * while it runs, as Finder does, which Obsidian tells of as a delete and a create, edits notes
 * and moves them so, deletes a page's folder of notes, links new attachments, and makes empty
 * notes; the plugin starts again now and then, or the app quits before the last events are
 * saved, and a day goes by between syncs. Neon now and then loses the answers of creates,
 * merges and uploads, or answers them with a server error once the work is done. A question
 * about a note missing is asked only of one the sync could not have seen go. SEEDS, FROM and
 * STEPS in the environment set which runs and how long, for a longer search than the tests make
 * by default; LOG prints each step, with `--silent=false`.
 */

import { describe, expect, it } from "vitest";

import { stripBlockIds } from "../../src/codec";
import { DELETE_GRACE } from "../../src/sync/engine";
import { sha256 } from "../../src/sync/hash";
import type { MemoryIndex } from "../../src/sync/index-store";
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
  /**
   * The paths of notes the person deleted before they synced: a create sent for one without an
   * answer may have made its page, which goes to the trash with it.
   */
  deletedNew: Set<string>;
  /** Pages Neon renamed or moved since the last sync. */
  placed: Set<string>;
  /**
   * The page of each synced note, by its path now: the index's after a sync, then following
   * the person's renames and moves, which the index takes in only at the next sync.
   */
  pages: Map<string, string>;
  /**
   * Notes written since the last sync. One of them renamed while Obsidian is closed cannot be
   * told from a new note, by anyone: those are renamed with the vault's event.
   */
  edited: Set<string>;
  /** Notes renamed while Obsidian was closed since the last sync, which are not edited too. */
  closed: Set<string>;
  /** Pages whose notes moved or went since the last sync. */
  touched: Set<string>;
  /**
   * Pages whose notes moved or went where the plugin could not see it, as the app quit before
   * it saved the events: the only ones a sync may ask about as missing.
   */
  unseen: Set<string>;
  counter: number;
}

function pick<T>(world: World, items: readonly T[]): T | undefined {
  return items.length === 0 ? undefined : items[Math.floor(world.next() * items.length)];
}

function livePages(world: World) {
  return [...world.h.neon.pages.values()].filter((page) => !page.trashed && page.kind === "page");
}

/** The engine's index. */
function index(world: World): MemoryIndex {
  return (world.h.engine as unknown as { index: MemoryIndex }).index;
}

/** Where each synced note is, as the index has it after a sync. */
function seed(world: World): void {
  const index = (world.h.engine as unknown as { index: MemoryIndex }).index;
  world.pages = new Map(index.pages().map((record) => [record.path, record.id]));
  world.edited.clear();
  world.closed.clear();
  world.touched.clear();
}

/** The person renamed or moved a note or a folder: its pages follow. */
function follow(world: World, from: string, to: string): void {
  for (const [path, id] of [...world.pages]) {
    if (path !== from && !path.startsWith(`${from}/`)) continue;
    world.pages.delete(path);
    world.pages.set(`${to}${path.slice(from.length)}`, id);
    world.touched.add(id);
  }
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

/** The person deletes a note: its page, and Neon's pages under it, may go to the trash. */
function remove(world: World, path: string): void {
  const { vault, engine } = world.h;
  // What the person deletes is theirs to lose, unless it reached Neon first.
  const text = vault.text(path)!;
  world.deleted.push(text);
  vault.remove(path);
  engine.noteDeleted(path);
  const id = world.pages.get(path);
  world.pages.delete(path);
  if (id !== undefined) {
    world.touched.add(id);
    for (const doomed of [id, ...descendants(world, id)]) world.doomed.add(doomed);
  } else world.deletedNew.add(path);
}

async function rename(world: World, from: string, to: string, event = true): Promise<void> {
  await world.h.vault.rename(from, to);
  if (event) world.h.engine.noteRenamed(from, to);
  follow(world, from, to);
  for (const marks of [world.edited, world.closed]) {
    for (const path of [...marks]) {
      if (path !== from && !path.startsWith(`${from}/`)) continue;
      marks.delete(path);
      marks.add(`${to}${path.slice(from.length)}`);
    }
  }
  if (!event) {
    world.closed.add(to);
    const id = world.pages.get(to);
    if (id !== undefined) world.unseen.add(id);
  }
}

/** Moved outside Obsidian while it runs, by Finder or a shell: a delete and a create. */
async function moveOutside(world: World, from: string, to: string): Promise<void> {
  const { vault, engine, bases } = world.h;
  // A note of an empty page is any note: moved outside Obsidian, edited, it may be a new one.
  const id = world.pages.get(from);
  const record = id === undefined ? null : index(world).page(id);
  const base = record === null ? null : await bases.get(record.id, record.revision);
  if (record !== null && base !== null && stripBlockIds(base).body.trim() === "")
    world.doomed.add(record.id);
  // So is a new note's empty text: the page a lost create made of it may go as it moves.
  if (id === undefined && vault.text(from)!.trim() === "") world.deletedNew.add(from);
  await vault.rename(from, to);
  follow(world, from, to);
  for (const marks of [world.edited, world.closed]) if (marks.delete(from)) marks.add(to);
  if (world.next() < 0.5) {
    engine.noteDeleted(from);
    engine.noteCreated(to);
  } else {
    engine.noteCreated(to);
    engine.noteDeleted(from);
  }
}

/**
 * Whether a note may be renamed while Obsidian is closed: it holds text, the same the last sync
 * left in it, as its record has it.
 */
async function closable(world: World, path: string): Promise<boolean> {
  const text = world.h.vault.text(path)!;
  if (text.trim() === "" || world.edited.has(path)) return false;
  const id = world.pages.get(path);
  const index = (world.h.engine as unknown as { index: MemoryIndex }).index;
  const record = id === undefined ? null : index.page(id);
  return record !== null && record.stamp === (await sha256(text));
}

async function localStep(world: World): Promise<void> {
  const { vault } = world.h;
  const notes = vault.notes(ROOT);
  const path = pick(world, notes);
  const roll = world.next();
  world.counter += 1;
  const leaf = (note: string): boolean =>
    !notes.some((other) => other.startsWith(`${note.slice(0, -3)}/`));
  const extra = world.next();
  if (path !== undefined && extra < 0.06 && leaf(path) && !world.closed.has(path)) {
    // Renamed outside Obsidian while it runs, and now and then edited first.
    if (world.next() < 0.5 && vault.text(path)!.trim() !== "") {
      const line = `Local paragraph ${world.counter}`;
      world.written.push(line);
      await vault.write(path, `${vault.text(path)!.trimEnd()}\n\n${line}\n`);
      world.edited.add(path);
    }
    await moveOutside(
      world,
      path,
      `${path.slice(0, path.lastIndexOf("/"))}/Moved ${world.counter}.md`,
    );
    await settle();
    return;
  }
  if (path !== undefined && extra < 0.11 && !world.closed.has(path)) {
    // A new attachment, linked from the note.
    const file = `img ${world.counter}.png`;
    await vault.writeBinary(file, new TextEncoder().encode(`png ${world.counter}`).buffer);
    await vault.write(path, `${vault.text(path)!.trimEnd()}\n\n![[${file}]]\n`);
    world.edited.add(path);
    return;
  }
  if (path !== undefined && extra < 0.14 && !leaf(path)) {
    // A page's folder of notes deleted, the folder told of last, as Obsidian does.
    const folder = path.slice(0, -3);
    for (const note of notes.filter((other) => other.startsWith(`${folder}/`))) {
      remove(world, note);
    }
    for (const sub of [...vault.folders])
      if (sub === folder || sub.startsWith(`${folder}/`)) vault.folders.delete(sub);
    world.h.engine.noteDeleted(folder);
    await settle();
    return;
  }
  if (path === undefined || roll < 0.12) {
    const title = `Local ${world.counter}`;
    const folder = path === undefined || world.next() < 0.5 ? ROOT : path.slice(0, -3);
    if (world.next() < 0.2) {
      // An empty note: every empty note holds the same text.
      await vault.write(`${folder}/${title}.md`, "");
      world.edited.add(`${folder}/${title}.md`);
      return;
    }
    const line = `Local paragraph ${world.counter}`;
    world.written.push(line);
    await vault.write(`${folder}/${title}.md`, `${line}\n`);
    world.edited.add(`${folder}/${title}.md`);
    return;
  }
  if (roll < 0.45) {
    // A note renamed while Obsidian was closed and edited too cannot be told from a new one.
    if (world.closed.has(path)) return;
    const line = `Local paragraph ${world.counter}`;
    world.written.push(line);
    await vault.write(path, `${vault.text(path)!.trimEnd()}\n\n${line}\n`);
    world.edited.add(path);
  } else if (roll < 0.6) {
    // Renamed, now and then while Obsidian is closed, which only a note's own text tells.
    const closed = world.next() < 0.3 && (await closable(world, path));
    await rename(
      world,
      path,
      `${path.slice(0, path.lastIndexOf("/"))}/Renamed ${world.counter}.md`,
      !closed,
    );
  } else if (roll < 0.72) {
    const target = pick(
      world,
      notes.filter((other) => other !== path && !other.startsWith(`${path.slice(0, -3)}/`)),
    );
    if (target === undefined) return;
    const to = `${target.slice(0, -3)}/${path.slice(path.lastIndexOf("/") + 1)}`;
    if (vault.files.has(to)) return;
    const closed = world.next() < 0.3 && (await closable(world, path));
    await rename(world, path, to, !closed);
  } else if (roll < 0.8) {
    // Out of the root folder, and back in, now or later.
    if (!leaf(path)) return;
    const outside = `Archive/${world.counter} ${path.slice(path.lastIndexOf("/") + 1)}`;
    await rename(world, path, outside);
    if (world.next() < 0.7) await rename(world, outside, path);
  } else if (roll < 0.88) {
    // A note deleted, and another renamed onto its name.
    const other = pick(
      world,
      notes.filter((note) => note !== path && leaf(note) && leaf(path)),
    );
    if (other === undefined) return;
    remove(world, path);
    await settle();
    await rename(world, other, path);
  } else {
    // Only notes of pages with no sub-pages, which a delete trashes without asking.
    if (!leaf(path)) return;
    remove(world, path);
  }
  await settle();
}

/** Now and then Neon loses an answer, or answers with a server error once the work is done. */
function fault(world: World): void {
  const { neon } = world.h;
  if (world.next() >= 0.15) return;
  const method = pick(world, ["createPage", "editMarkdown", "uploadFile"] as const)!;
  const status = pick(world, [0, 500, 504])!;
  // Once, which the sync sends again; or every time it is sent in a sync, for the next.
  const times = world.next() < 0.5 ? 1 : 5;
  for (let n = 0; n < times; n += 1) neon.fault(method, { kind: "lose", status });
}

async function run(seed_: number, log?: (line: string) => void): Promise<void> {
  const h = harness();
  const world: World = {
    h,
    next: random(seed_),
    written: [],
    doomed: new Set(),
    deleted: [],
    deletedNew: new Set(),
    placed: new Set(),
    pages: new Map(),
    edited: new Set(),
    closed: new Set(),
    touched: new Set(),
    unseen: new Set(),
    counter: 0,
  };
  for (const title of ["Alpha", "Beta", "Gamma"]) {
    const line = `${title} paragraph`;
    world.written.push(line);
    h.neon.addPage(h.workspace, { teamspace_id: h.teamspace }, title, line);
  }
  await h.engine.sync();
  seed(world);
  const before = h.neon.pages.size;
  let created = 0;
  // The page a lost create made of a note the person deleted since is theirs to trash.
  const doomDeletedNew = (result: SyncResult): void => {
    for (const change of result.pushed)
      if (change.kind === "trashed" && world.deletedNew.has(change.path))
        world.doomed.add(change.pageId);
  };
  // A rename made here gives way only to one Neon made too.
  const checkRenames = (result: SyncResult): void => {
    doomDeletedNew(result);
    // A page made by a create whose answer was lost is bound with the title it was made with:
    // a rename Neon made before then is Neon's too.
    const made = new Set(
      result.pushed.filter((change) => change.kind === "created").map((change) => change.pageId),
    );
    for (const conflict of result.conflicts) {
      if (conflict.kind !== "copy" || conflict.reason !== "renamed-both") continue;
      if (made.has(conflict.pageId)) continue;
      expect(world.placed.has(conflict.pageId), `seed ${seed_}: ${conflict.path}`).toBe(true);
    }
  };
  // The person answers a question about a note they deleted or moved by keeping the page and
  // bringing the note back. One gone without a delete may be a note renamed while Obsidian was
  // closed whose text another note holds too: its page is trashed, and the note, if any, made a
  // page anew.
  const answer = async (result: SyncResult): Promise<void> => {
    const known = new Set(world.pages.values());
    for (const item of result.ask) {
      const trash = item.kind === "missing";
      // Asked only of a note the sync could not see go, or of the page a lost create made.
      if (trash)
        expect(
          world.unseen.has(item.pageId) || !known.has(item.pageId),
          `seed ${seed_}: missing ${item.path}`,
        ).toBe(true);
      if (trash)
        for (const id of [item.pageId, ...descendants(world, item.pageId)]) world.doomed.add(id);
      await h.engine.resolve(item, trash ? "trash" : "restore");
    }
  };

  for (let step = 0; step < Number(process.env.STEPS ?? 6); step += 1) {
    for (let n = 0; n < 2; n += 1) await remoteStep(world);
    for (let n = 0; n < 2; n += 1) await localStep(world);
    const life = world.next();
    if (life < 0.05) {
      // The app quits before it saves the last events: what moved since may go unseen.
      try {
        h.kill();
      } catch {
        // Killed.
      }
      h.engine.stop();
      for (const id of world.touched) world.unseen.add(id);
      h.restart();
      await h.engine.load();
    } else if (life < 0.15) {
      // The plugin starts again: its events are saved as it stops, and a delete still in its
      // grace is asked about at the next sync.
      for (const id of world.touched) world.unseen.add(id);
      h.restart();
      await settle();
      await h.engine.load();
    }
    h.timers.advance(DELETE_GRACE);
    await settle();
    // A day between syncs now and then, past a key's life.
    if (world.next() < 0.05) h.timers.now += 21 * 60 * 60 * 1000;
    fault(world);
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
        // Neon may refuse a move, or fail, as in any sync, and a note made under a page Neon
        // trashed has no page above it until the next sync makes one for its folder; nothing
        // else is wrong.
        const wrong = scoped.errors.filter(
          (error) => error.code === undefined && !error.message.endsWith("no place in Neon."),
        );
        expect(wrong, `seed ${seed_}: ${target}`).toEqual([]);
        created += scoped.pushed.filter((change) => change.kind === "created").length;
        checkRenames(scoped);
        seed(world);
      }
      await remoteStep(world);
    }
    log?.(`--- step ${step}: vault ${JSON.stringify(h.vault.notes())}`);
    log?.(
      `events ${JSON.stringify((h.engine as unknown as { state: { events: unknown } }).state.events)}`,
    );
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
    // A page Neon renamed or moved stays so until its record has Neon's title and place: while
    // no note has it yet, as one a lost create made, or while its note's move waits for a
    // folder's page.
    const index = (h.engine as unknown as { index: MemoryIndex }).index;
    for (const id of [...world.placed]) {
      const record = index.page(id);
      const page = h.neon.pages.get(id);
      if (record === null || page === undefined) continue;
      const parent =
        page.parentId !== null ? `page:${page.parentId}` : `teamspace:${page.teamspaceId}`;
      if (record.title === page.title && record.parent === parent) world.placed.delete(id);
    }
    await answer(result);
    seed(world);
  }
  // Neon answers from now on; the questions left are answered, and everything settles.
  h.neon.clearFaults();
  for (let n = 0; n < 2; n += 1) {
    const settled = await h.engine.sync();
    doomDeletedNew(settled);
    created += settled.pushed.filter((change) => change.kind === "created").length;
    await answer(settled);
  }
  const last = await h.engine.sync();

  // Nothing is made twice: no paragraph is in two pages out of the trash, and Neon has at
  // least a page for each note created. A create whose answer was lost may have made a page
  // whose note the person deleted before it was sent again; that page comes back as Neon's.
  const live = livePages(world);
  expect(h.neon.pages.size).toBeGreaterThanOrEqual(before + created);
  for (const line of world.written) {
    const holding = live.filter((page) => h.neon.textOf(page.id).split("\n").includes(line));
    expect(
      holding.length,
      `seed ${seed_}: ${line} in ${holding.map((p) => p.title).join(", ")}`,
    ).toBeLessThanOrEqual(1);
  }
  // Once nothing changes, nothing goes either way.
  expect(last.pushed).toEqual([]);
  expect(last.pulled).toEqual([]);
  expect(last.errors).toEqual([]);
  // No paragraph is lost: each is in Neon, in a page or in its trash, or in a conflict copy.
  const everywhere = [
    ...[...h.neon.pages.keys()].map((id) => h.neon.textOf(id)),
    // The conflicts folder, and the notes the person moved out of the root folder.
    ...h.vault
      .notes()
      .filter((path) => !path.startsWith("Neon/"))
      .map((path) => h.vault.text(path)!),
  ].join("\n");
  for (const line of world.written) {
    if (world.deleted.some((text) => text.includes(line))) continue;
    expect(everywhere, `seed ${seed_}: ${line}`).toContain(line);
  }
  // Each page out of the trash has one note, which says what the page says, an attachment as
  // its link to the file.
  const notes = h.vault.notes("Neon").map((path) => h.vault.text(path)!.trimEnd());
  expect(notes.length, `seed ${seed_}: notes`).toBe(live.length);
  for (const page of live) {
    const said = h.neon
      .textOf(page.id)
      .replace(/!\[([^\]]*)\]\(\/api\/v1\/files\/[^)]*\)/g, "![[$1]]")
      .trimEnd();
    expect(notes, `seed ${seed_}: ${page.title}`).toContain(said);
  }
  // No file is stored twice for a page, however its uploads' answers went.
  const stored = new Set<string>();
  for (const file of h.neon.files.values()) {
    const key = `${file.pageId} ${file.sha256}`;
    expect(stored.has(key), `seed ${seed_}: ${file.name} twice`).toBe(false);
    stored.add(key);
  }
  // Nothing went to the trash that nobody deleted or trashed.
  for (const page of h.neon.pages.values()) {
    if (page.trashed) expect(world.doomed.has(page.id), `seed ${seed_}: ${page.title}`).toBe(true);
  }
}

describe("random runs of changes on both sides", () => {
  for (
    let seed_ = Number(process.env.FROM ?? 1);
    seed_ <= Number(process.env.SEEDS ?? 40);
    seed_ += 1
  ) {
    it(`converges and loses nothing, seed ${seed_}`, async () => {
      await run(seed_, process.env.LOG ? (line) => console.log(line) : undefined);
    });
  }
});
