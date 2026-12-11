/**
 * The sync engine against a real Neon Teamspace: two vaults on the file system, each a person's
 * device, and a teammate who works through the REST API. It runs when NEON_IT_URL names a server
 * whose first admin NEON_IT_ADMIN_EMAIL and NEON_IT_ADMIN_PASSWORD sign in; `make integration`
 * starts one from Neon's images and removes it afterwards. Without them it is skipped.
 */

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { NeonClient, staticToken } from "../../src/api/client";
import type { Http } from "../../src/api/http";
import type { EditedPage, PageMarkdown, Teamspace } from "../../src/api/types";
import { SyncEngine, type SyncSettings } from "../../src/sync/engine";
import { MemoryBases } from "../../src/sync/index-store";
import { PathLinks } from "../../src/sync/links";
import { MemoryStateFiles, StateStore } from "../../src/sync/state";
import { FsVault } from "../fixtures/fs-vault";
import { ManualTimers } from "../fixtures/sync";

const SERVER = process.env.NEON_IT_URL ?? "";

/** Node's fetch: the test runs outside Obsidian, which has no `requestUrl` here. */
const send = globalThis.fetch.bind(globalThis);
const ADMIN_EMAIL = process.env.NEON_IT_ADMIN_EMAIL ?? "";
const ADMIN_PASSWORD = process.env.NEON_IT_ADMIN_PASSWORD ?? "";

/**
 * Requests answer through Node's fetch; `drop` loses the answer of the requests it names, the
 * next one, or the next `times`.
 */
function nodeHttp(drop: {
  next: ((method: string, url: string) => boolean) | null;
  times?: number;
}): Http {
  return async (request) => {
    const response = await send(request.url, {
      method: request.method,
      headers: request.headers ?? {},
      ...(request.body === undefined ? {} : { body: request.body }),
    });
    const headers: Record<string, string> = {};
    response.headers.forEach((value, name) => {
      headers[name.toLowerCase()] = value;
    });
    const body = await response.arrayBuffer();
    if (drop.next?.(request.method, request.url) === true) {
      drop.times = (drop.times ?? 1) - 1;
      if (drop.times <= 0) {
        drop.next = null;
        delete drop.times;
      }
      throw new Error("The connection dropped before the answer came.");
    }
    return { status: response.status, headers, body };
  };
}

/** A session of the web app's, for the setup only. */
class Session {
  private cookie = "";

  async signIn(email: string, password: string): Promise<void> {
    const response = await send(`${SERVER}/api/v1/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: SERVER },
      body: JSON.stringify({ email, password }),
    });
    expect(response.status, "sign-in").toBe(200);
    this.cookie = (response.headers.get("set-cookie") ?? "").split(";")[0]!;
  }

  async post<T>(path: string, body: unknown): Promise<T> {
    const response = await send(`${SERVER}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: SERVER, Cookie: this.cookie },
      body: JSON.stringify(body),
    });
    const text = await response.text();
    expect(response.status, `${path}: ${text}`).toBeLessThan(300);
    return JSON.parse(text) as T;
  }
}

interface Device {
  vault: FsVault;
  bases: MemoryBases;
  engine: SyncEngine;
  settings: SyncSettings;
  timers: ManualTimers;
  drop: { next: ((method: string, url: string) => boolean) | null; times?: number };
  plans: number;
}

const run = Date.now().toString(36);
const devices: Device[] = [];

function device(token: string, workspace: string, name: string): Device {
  const base = mkdtempSync(join(tmpdir(), `neon-it-${name}-`));
  const vault = new FsVault(join(base, "vault"), join(base, "trash"));
  const drop: Device["drop"] = { next: null };
  const timers = new ManualTimers();
  const settings: SyncSettings = {
    server: SERVER,
    root: "Neon",
    attachments: "_attachments",
    workspaces: [workspace],
    syncs: true,
  };
  const client = new NeonClient(SERVER, nodeHttp(drop), staticToken(token));
  const bases = new MemoryBases();
  const made: Device = {
    vault,
    bases,
    settings,
    timers,
    drop,
    plans: 0,
    engine: undefined as unknown as SyncEngine,
  };
  made.engine = new SyncEngine({
    api: () => client,
    vault,
    links: new PathLinks(() => vault.allFiles()),
    states: new StateStore(new MemoryStateFiles(), name),
    bases,
    settings: () => settings,
    lineBreaks: () => "hard",
    claimRoot: () => Promise.resolve(true),
    confirmFirstSync: () => {
      made.plans += 1;
      return Promise.resolve(true);
    },
    timers,
    now: () => timers.now,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 200))),
  });
  devices.push(made);
  return made;
}

/** 1×1 PNG. */
const PNG = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==",
  ),
  (c) => c.charCodeAt(0),
).buffer;

describe.skipIf(SERVER === "")("syncing with a real Neon", () => {
  let mate: NeonClient;
  let workspace: string;
  let teamspace: string;
  let a: Device;
  let b: Device;
  const general = (path: string): string => `Neon/Acme ${run}/General/${path}`;

  beforeAll(async () => {
    const admin = new Session();
    await admin.signIn(ADMIN_EMAIL, ADMIN_PASSWORD);
    const password = "a passphrase long enough for the test";
    const people = ["bea", "mate"].map((role) => ({
      role,
      email: `${role}-${run}@it.example`,
    }));
    for (const person of people) {
      await admin.post("/api/v1/admin/users", {
        email: person.email,
        password,
        display_name: person.role,
      });
    }
    workspace = (await admin.post<{ id: string }>("/api/v1/workspaces", { name: `Acme ${run}` }))
      .id;
    const tokens = [
      (
        await admin.post<{ token: string }>("/api/v1/account/tokens", {
          name: `it-${run}`,
          scopes: ["read", "write"],
        })
      ).token,
    ];
    for (const person of people) {
      const link = await admin.post<{ token: string }>(
        `/api/v1/workspaces/${workspace}/invite-links`,
        { role: "member" },
      );
      const session = new Session();
      await session.signIn(person.email, password);
      await session.post("/api/v1/workspace-invite-links/join", { token: link.token });
      tokens.push(
        (
          await session.post<{ token: string }>("/api/v1/account/tokens", {
            name: `it-${run}`,
            scopes: ["read", "write"],
          })
        ).token,
      );
    }
    a = device(tokens[0]!, workspace, "a");
    b = device(tokens[1]!, workspace, "b");
    mate = new NeonClient(SERVER, nodeHttp({ next: null }), staticToken(tokens[2]!));
    const spaces: Teamspace[] = await mate.teamspaces(workspace);
    teamspace = spaces.find((entry) => entry.name === "General")!.id;
  });

  afterAll(() => {
    for (const entry of devices) {
      entry.engine.stop();
      entry.vault.dispose();
    }
  });

  const markdown = (id: string): Promise<PageMarkdown> => mate.pageMarkdown(id);
  const text = async (id: string): Promise<string> =>
    (await markdown(id)).markdown.replace(/^<!-- block \S+ -->\n?/gm, "");
  const edit = (id: string, find: string, replace: string): Promise<EditedPage> =>
    mate.editMarkdown(id, { operations: [{ op: "find_replace", find, replace }] });

  let roadmap: string;
  let q1: string;

  it("pulls a teammate's pages, sub-pages and attachments into both vaults", async () => {
    roadmap = (
      await mate.createPage(
        workspace,
        { teamspace_id: teamspace },
        {
          title: "Roadmap",
          markdown: "# Plan\n\nThe first goal is speed.\n\nThe second goal is calm.\n",
        },
      )
    ).id;
    q1 = (
      await mate.createPage(
        workspace,
        { parent_id: roadmap },
        { title: "Q1", markdown: "Quarter one." },
      )
    ).id;
    const file = await mate.uploadFile(roadmap, { name: "dot.png", bytes: PNG }, "image");
    await mate.editMarkdown(roadmap, {
      operations: [{ op: "append", markdown: `![dot.png](${file.url})` }],
    });

    const result = await a.engine.sync();
    await b.engine.sync();

    expect(result.errors).toEqual([]);
    expect(a.plans).toBe(1);
    expect(a.vault.notes("Neon")).toEqual([general("Roadmap.md"), general("Roadmap/Q1.md")]);
    expect(a.vault.text(general("Roadmap.md"))).toBe(
      "# Plan\n\nThe first goal is speed.\n\nThe second goal is calm.\n\n![[dot.png]]\n",
    );
    expect(a.vault.allFiles()).toContain(`Neon/Acme ${run}/_attachments/dot.png`);
    expect(b.vault.text(general("Roadmap/Q1.md"))).toBe("Quarter one.\n");
  });

  it("merges edits from both sides, and flags a paragraph both changed", async () => {
    await a.vault.write(
      general("Roadmap.md"),
      "# Plan\n\nThe first goal is speed, above all.\n\n%%a private aside%%\n\nThe second goal is calm.\n\n![[dot.png]]\n",
    );
    await edit(roadmap, "The second goal is calm.", "The second goal is calm, says the team.");

    const merged = await a.engine.sync();

    expect(merged.errors).toEqual([]);
    expect(merged.conflicts).toEqual([]);
    expect(await text(roadmap)).toContain("The first goal is speed, above all.");
    expect(await text(roadmap)).toContain("The second goal is calm, says the team.");
    expect(await text(roadmap)).not.toContain("private aside");
    expect(a.vault.text(general("Roadmap.md"))).toContain(
      "The second goal is calm, says the team.",
    );
    expect(a.vault.text(general("Roadmap.md"))).toContain("%%a private aside%%");

    // Both change one paragraph, each another way.
    await edit(roadmap, "says the team.", "says the team, again.");
    const note = a.vault.text(general("Roadmap.md"))!;
    await a.vault.write(general("Roadmap.md"), note.replace("says the team.", "says Ada."));

    const conflicted = await a.engine.sync();

    expect(conflicted.conflicts).toEqual([
      expect.objectContaining({ kind: "block", conflict: "changed", path: general("Roadmap.md") }),
    ]);
    const both = await text(roadmap);
    expect(both).toContain("says the team, again.");
    expect(both).toContain("says Ada.");
    expect(a.vault.text(general("Roadmap.md"))).toContain("says Ada.");
    expect(a.vault.text(general("Roadmap.md"))).toContain("says the team, again.");

    // The other device takes it all in, and nothing goes back.
    const pulled = await b.engine.sync();
    expect(pulled.pushed).toEqual([]);
    expect(b.vault.text(general("Roadmap.md"))).toContain("says Ada.");
  });

  it("sends renames and moves both ways", async () => {
    await a.vault.rename(general("Roadmap/Q1.md"), general("Roadmap/Q1 goals.md"));
    a.engine.noteRenamed(general("Roadmap/Q1.md"), general("Roadmap/Q1 goals.md"));
    const renamed = await a.engine.sync();
    expect(renamed.errors).toEqual([]);
    expect((await markdown(q1)).page.title).toBe("Q1 goals");

    await mate.renamePage(roadmap, "Roadmap 2027");
    await a.engine.sync();
    await b.engine.sync();
    for (const vault of [a.vault, b.vault]) {
      expect(vault.notes("Neon")).toEqual([
        general("Roadmap 2027.md"),
        general("Roadmap 2027/Q1 goals.md"),
      ]);
    }

    // B moves the sub-page to the top of the teamspace, with no event, as Finder would.
    await b.vault.rename(general("Roadmap 2027/Q1 goals.md"), general("Q1 goals.md"));
    const moved = await b.engine.sync();
    expect(moved.pushed).toEqual([expect.objectContaining({ kind: "moved", pageId: q1 })]);
    expect((await markdown(q1)).page.parent_id ?? null).toBeNull();
    await a.engine.sync();
    expect(a.vault.notes("Neon")).toEqual([general("Q1 goals.md"), general("Roadmap 2027.md")]);
  });

  it("follows a trash and a restore, and trashes a page deleted here after the grace", async () => {
    await mate.trashPage(q1);
    await a.engine.sync();
    expect(a.vault.notes("Neon")).toEqual([general("Roadmap 2027.md")]);
    expect(a.vault.trashed).toContain(general("Q1 goals.md"));

    await mate.restorePage(q1);
    await a.engine.sync();
    expect(a.vault.text(general("Q1 goals.md"))).toBe("Quarter one.\n");

    // Deleted here: trashed in Neon once the grace passed, never deleted for good.
    await a.vault.trash(general("Q1 goals.md"));
    a.engine.noteDeleted(general("Q1 goals.md"));
    await new Promise((resolve) => setTimeout(resolve, 10));
    a.timers.advance(10_000);
    await new Promise((resolve) => setTimeout(resolve, 10));
    const trashed = await a.engine.sync();
    expect(trashed.pushed).toEqual([expect.objectContaining({ kind: "trashed", pageId: q1 })]);
    expect((await markdown(q1)).page.trashed_at).not.toBeNull();
  });

  it("uploads a new local file once, which the other vault downloads", async () => {
    await a.vault.writeBinary("Pasted image.png", PNG);
    const note = a.vault.text(general("Roadmap 2027.md"))!;
    await a.vault.write(general("Roadmap 2027.md"), `${note}\n![[Pasted image.png]]\n`);
    // The first answer of the upload is lost; it is sent again with its key.
    a.drop.next = (method, url) => method === "POST" && url.includes("/files");

    const result = await a.engine.sync();

    expect(result.errors).toEqual([]);
    expect(result.attachments.uploaded).toBe(1);
    const page = await text(roadmap);
    const urls = page.match(/\/api\/v1\/files\/[0-9a-f-]+/g) ?? [];
    expect(new Set(urls).size).toBe(2);
    expect(page).toContain("![Pasted image.png](");
    expect(a.vault.allFiles()).toContain("Pasted image.png");

    await b.engine.sync();
    expect(b.vault.allFiles()).toContain(`Neon/Acme ${run}/_attachments/Pasted image.png`);
    expect(b.vault.text(general("Roadmap 2027.md"))).toContain("![[Pasted image.png]]");

    // A new note with the same file: its page gets a copy of its own.
    await a.vault.write(general("Gallery.md"), "Pictures\n\n![[Pasted image.png]]\n");
    const made = await a.engine.sync();
    expect(made.errors).toEqual([]);
    const gallery = (await mate.workspacePages(workspace)).pages.find(
      (entry) => entry.title === "Gallery",
    )!;
    expect(await text(gallery.id)).toMatch(
      /^Pictures\n\n!\[Pasted image\.png\]\(\/api\/v1\/files\/[0-9a-f-]+\)\n$/,
    );
    expect(a.vault.text(general("Gallery.md"))).toBe("Pictures\n\n![[Pasted image.png]]\n");
  });

  it("makes one page of a new note when the answer to its create is lost", async () => {
    await a.vault.write(general("Retro.md"), "What went well.\n");
    a.drop.next = (method, url) =>
      method === "POST" && url.endsWith(`/workspaces/${workspace}/pages`);

    const result = await a.engine.sync();

    expect(result.errors).toEqual([]);
    expect(result.pushed).toEqual([expect.objectContaining({ kind: "created" })]);
    const listing = await mate.workspacePages(workspace);
    expect(listing.pages.filter((page) => page.title === "Retro")).toHaveLength(1);
    await b.engine.sync();
    expect(b.vault.text(general("Retro.md"))).toBe("What went well.\n");
  });

  it("makes one page of a note edited after a sync lost every answer to its create", async () => {
    await a.vault.write(general("Lost.md"), "The first line.\n");
    a.drop.next = (method, url) =>
      method === "POST" && url.endsWith(`/workspaces/${workspace}/pages`);
    a.drop.times = 5;

    const lost = await a.engine.sync();
    expect(lost.errors).toEqual([expect.objectContaining({ code: "unreachable" })]);
    await a.vault.write(general("Lost.md"), "The first line.\n\nThe second line.\n");
    await a.engine.sync();
    const again = await a.engine.sync();

    expect(again.errors).toEqual([]);
    const pages = (await mate.workspacePages(workspace)).pages.filter(
      (page) => page.title === "Lost" && (page.trashed_at ?? null) === null,
    );
    expect(pages).toHaveLength(1);
    expect(await text(pages[0]!.id)).toBe("The first line.\n\nThe second line.\n");
    expect(a.vault.notes().filter((path) => path.includes("Lost"))).toEqual([general("Lost.md")]);
    await b.engine.sync();
    expect(b.vault.text(general("Lost.md"))).toBe("The first line.\n\nThe second line.\n");
  });

  it("keeps a note's version as a copy when its base is not the page's, and takes Neon's", async () => {
    const id = (await mate.workspacePages(workspace)).pages.find(
      (page) => page.title === "Retro",
    )!.id;
    // A base from another page entirely: Neon refuses it.
    for (const key of [...a.bases.texts.keys()]) {
      if (key.startsWith(`${id} `)) {
        a.bases.texts.set(
          key,
          "<!-- block 0193a5b2-0000-7000-8000-0000000000b1 -->\nSomething unrelated\n",
        );
      }
    }
    await a.vault.write(general("Retro.md"), "What went well, and what did not.\n");

    const result = await a.engine.sync();

    expect(result.conflicts).toEqual([
      expect.objectContaining({ kind: "copy", reason: "base-unrelated" }),
    ]);
    const copy = (result.conflicts[0] as { copy: string }).copy;
    expect(a.vault.text(copy)).toBe("What went well, and what did not.\n");
    expect(a.vault.text(general("Retro.md"))).toBe("What went well.\n");
  });

  it("tells both sides' changes without syncing, and syncs one note alone", async () => {
    await a.engine.sync();
    const retro = (await mate.workspacePages(workspace)).pages.find(
      (page) => page.title === "Retro",
    )!.id;
    await edit(retro, "What went well.", "What went well, says the team.");
    const ideas = (
      await mate.createPage(
        workspace,
        { teamspace_id: teamspace },
        { title: "Ideas", markdown: "Some ideas." },
      )
    ).id;
    await a.vault.write(general("Gallery.md"), "Pictures\n\n![[Pasted image.png]]\n\nMore soon.\n");

    // The check lists Neon's changes, this device's own pushes not among them, and pulls nothing.
    const check = await a.engine.check();
    expect(check.errors).toEqual([]);
    expect(check.changes.map((change) => [change.pageId, change.kinds])).toEqual([
      [ideas, ["created"]],
      [retro, ["changed"]],
    ]);
    expect(a.vault.text(general("Retro.md"))).toBe("What went well.\n");
    expect((await a.engine.localChanges()).changes).toEqual([
      expect.objectContaining({ path: general("Gallery.md"), kinds: ["changed"] }),
    ]);

    // Syncing Retro alone brings its change, and nothing else either way.
    const one = await a.engine.sync("sync", [general("Retro.md")]);
    expect(one.errors).toEqual([]);
    expect(a.vault.text(general("Retro.md"))).toBe("What went well, says the team.\n");
    expect(a.vault.text(general("Ideas.md"))).toBeNull();
    expect(one.pushed).toEqual([]);

    const all = await a.engine.sync();
    expect(all.errors).toEqual([]);
    expect(a.vault.text(general("Ideas.md"))).toBe("Some ideas.\n");
    expect(all.pushed).toEqual([
      expect.objectContaining({ kind: "merged", path: general("Gallery.md") }),
    ]);
    expect((await a.engine.check()).changes).toEqual([]);
  });

  it("keeps the conflicts found, linking to their comment threads in Neon's web app", async () => {
    const kept = await a.engine.conflicts();
    const block = kept.find((conflict) => conflict.kind === "block");
    expect(block).toBeDefined();
    if (block?.kind !== "block") return;
    expect(block.threadId).not.toBeNull();
    const url = a.engine.pageUrl(null, block.pageId, { thread: block.threadId });
    expect(url).toMatch(new RegExp(`^${SERVER}/w/[^/]+/p/${roadmap}\\?comment=${block.threadId}$`));
    // The web app answers the address with its page.
    const page = await send(url!);
    expect(page.status).toBe(200);
    expect(page.headers.get("content-type")).toMatch(/text\/html/);
  });

  it("settles: a sync with nothing new changes nothing on either side", async () => {
    for (const entry of [a, b]) {
      const first = await entry.engine.sync();
      expect(first.errors).toEqual([]);
      const again = await entry.engine.sync();
      expect(again.pushed).toEqual([]);
      expect(again.pulled).toEqual([]);
      expect(again.errors).toEqual([]);
    }
  });
});
