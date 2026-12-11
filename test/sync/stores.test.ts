import { describe, expect, it } from "vitest";

import { IndexedDbBases } from "../../src/obsidian/bases";
import {
  MemoryBases,
  MemoryIndex,
  type BaseStore,
  type PageRecord,
} from "../../src/sync/index-store";
import { IndexLinks, PathLinks, matchLink } from "../../src/sync/links";
import { FakeIndexedDb, fakeRanges } from "../fixtures/idb";

function bases(kind: "memory" | "indexeddb"): BaseStore {
  if (kind === "memory") return new MemoryBases();
  return new IndexedDbBases(
    "neon-teamspace-bases-test",
    new FakeIndexedDb() as unknown as IDBFactory,
    fakeRanges as unknown as typeof IDBKeyRange,
  );
}

describe.each(["memory", "indexeddb"] as const)("base texts in %s", (kind) => {
  it("keeps a text per page and revision, and prunes all but one", async () => {
    const store = bases(kind);
    await store.put("a", "r1", "one");
    await store.put("a", "r2", "two");
    await store.put("b", "r1", "other");
    expect(await store.get("a", "r1")).toBe("one");
    expect(await store.get("a", "r3")).toBeNull();

    expect((await store.revisions("a")).sort()).toEqual(["r1", "r2"]);
    await store.prune("a", "r2");
    expect(await store.revisions("a")).toEqual(["r2"]);
    expect(await store.get("a", "r1")).toBeNull();
    expect(await store.get("a", "r2")).toBe("two");
    expect(await store.get("b", "r1")).toBe("other");

    await store.prune("a", null);
    expect(await store.get("a", "r2")).toBeNull();
  });
});

describe("base texts in IndexedDB once closed", () => {
  it("are neither read nor written again, as the plugin unloaded", async () => {
    const store = bases("indexeddb") as IndexedDbBases;
    await store.put("a", "r1", "one");
    store.close();

    await expect(store.put("a", "r2", "two")).rejects.toThrow(/closed/);
    await expect(store.prune("a", null)).rejects.toThrow(/closed/);
    await expect(store.get("a", "r1")).rejects.toThrow(/closed/);
  });
});

const record = (id: string, path: string, formerPaths: string[] = []): PageRecord => ({
  id,
  workspaceId: "w",
  kind: "page",
  path,
  syncedPath: path,
  title: path.slice(path.lastIndexOf("/") + 1, -3),
  parent: "teamspace:t",
  access: "edit",
  revision: "r",
  contentSeq: null,
  stamp: "s",
  previousStamps: [],
  formerPaths,
});

describe("links", () => {
  it("match a link as Obsidian does: by path, or by a name, the shortest path first", () => {
    const paths = ["Neon/A/Notes.md", "Other/Notes.md", "Neon/A/Roadmap.md", "x/diagram.png"];
    expect(matchLink("Roadmap", paths)).toBe("Neon/A/Roadmap.md");
    expect(matchLink("roadmap", paths)).toBe("Neon/A/Roadmap.md");
    expect(matchLink("Neon/A/Notes", paths)).toBe("Neon/A/Notes.md");
    expect(matchLink("Notes", paths)).toBe("Other/Notes.md");
    expect(matchLink("A/Notes", paths)).toBe("Neon/A/Notes.md");
    expect(matchLink("diagram.png", paths)).toBe("x/diagram.png");
    expect(matchLink("Nowhere", paths)).toBeNull();
  });

  it("are written by name when no other file has it, else by path", () => {
    const links = new PathLinks(() => [
      "Neon/A/Notes.md",
      "Other/Notes.md",
      "Neon/A/Roadmap.md",
      "x/d.png",
    ]);
    expect(links.linkText("Neon/A/Roadmap.md")).toBe("Roadmap");
    expect(links.linkText("Neon/A/Notes.md")).toBe("Neon/A/Notes");
    expect(links.linkText("x/d.png")).toBe("d.png");
  });

  it("name a renamed page by the path it had, while nothing else answers to it", () => {
    const index = new MemoryIndex();
    index.putPage(record("a", "Neon/A/Alpha prime.md", ["Neon/A/Alpha.md"]));
    const links = new IndexLinks(index, new PathLinks(() => ["Neon/A/Alpha prime.md"]));
    expect(links.resolvePage("Alpha", "Neon/A/Beta.md")).toEqual({ id: "a", title: "Alpha prime" });
    expect(links.resolvePage("Gamma", "Neon/A/Beta.md")).toBeNull();
  });

  it("give a page its own copy of a shared file, and tell of a file it lacks", () => {
    const index = new MemoryIndex();
    index.putFile({
      url: "/api/v1/files/1",
      pageId: "a",
      path: "img.png",
      sha256: "s",
      downloaded: false,
    });
    const missing: string[] = [];
    const resolver = new PathLinks(() => ["img.png", "new.png"]);
    const forA = new IndexLinks(index, resolver, {
      pageId: "a",
      missingFile: (path) => missing.push(path),
    });
    const forB = new IndexLinks(index, resolver, {
      pageId: "b",
      missingFile: (path) => missing.push(path),
    });
    expect(forA.resolveFile("img.png", "n.md")).toEqual({
      url: "/api/v1/files/1",
      name: "img.png",
    });
    expect(forB.resolveFile("img.png", "n.md")).toBeNull();
    expect(forA.resolveFile("new.png", "n.md")).toBeNull();
    expect(missing).toEqual(["img.png", "new.png"]);
  });
});
