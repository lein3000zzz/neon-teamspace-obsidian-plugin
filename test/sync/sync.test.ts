import { describe, expect, it } from "vitest";

import { MemoryIndex, type IndexSnapshot, type PageRecord } from "../../src/sync/index-store";
import { IndexLinks, type LinkResolver } from "../../src/sync/links";
import { isEmptyFolder } from "../../src/sync/vault";
import { MemoryVault } from "../fixtures/vault";

const record = (id: string, path: string): PageRecord => ({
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
  stamp: "r",
  previousStamps: [],
  formerPaths: [],
});

describe("MemoryIndex", () => {
  it("finds pages by id and by path, and follows a rename", () => {
    const index = new MemoryIndex();
    index.putPage(record("a", "Neon/A.md"));
    expect(index.pageAt("Neon/A.md")?.id).toBe("a");
    index.putPage(record("a", "Neon/Renamed.md"));
    expect(index.pageAt("Neon/A.md")).toBeNull();
    expect(index.page("a")?.path).toBe("Neon/Renamed.md");
    index.removePage("a");
    expect(index.pages()).toEqual([]);
    expect(index.pageAt("Neon/Renamed.md")).toBeNull();
  });

  it("refuses two pages at one path, which would mix their notes", () => {
    const index = new MemoryIndex();
    index.putPage(record("a", "Neon/A.md"));
    expect(() => index.putPage(record("b", "Neon/A.md"))).toThrow(/share/);
    expect(index.pageAt("Neon/A.md")?.id).toBe("a");
  });

  it("finds files by URL and by path, a local file uploaded to two pages under both", () => {
    const index = new MemoryIndex();
    const file = {
      url: "/api/v1/files/f",
      pageId: "a",
      path: "Neon/_attachments/f.png",
      sha256: "s",
      downloaded: true,
    };
    index.putFile(file);
    expect(index.fileAt(file.path)).toEqual(file);
    index.putFile({ ...file, path: "Neon/_attachments/g.png" });
    expect(index.fileAt(file.path)).toBeNull();
    index.putFile({
      ...file,
      url: "/api/v1/files/other",
      pageId: "b",
      path: "Neon/_attachments/g.png",
    });
    expect(index.filesAt("Neon/_attachments/g.png").map((entry) => entry.pageId)).toEqual([
      "a",
      "b",
    ]);
    index.removeFile(file.url);
    expect(index.file(file.url)).toBeNull();
    expect(index.files()).toHaveLength(1);
  });

  it("saves to a snapshot and loads from it", () => {
    const index = new MemoryIndex();
    index.putPage(record("a", "Neon/A.md"));
    index.putFile({
      url: "/api/v1/files/f",
      pageId: "a",
      path: "Neon/f.png",
      sha256: "s",
      downloaded: true,
    });
    const restored = new MemoryIndex(JSON.parse(JSON.stringify(index.snapshot())) as IndexSnapshot);
    expect(restored.snapshot()).toEqual(index.snapshot());
  });
});

describe("IndexLinks", () => {
  const index = new MemoryIndex();
  index.putPage(record("a", "Neon/Team/Roadmap.md"));
  index.putFile({
    url: "/api/v1/files/f",
    pageId: "a",
    path: "Neon/_attachments/diagram.png",
    sha256: "s",
    downloaded: true,
  });
  const resolver: LinkResolver = {
    resolve: (link) =>
      ({
        Roadmap: "Neon/Team/Roadmap.md",
        "diagram.png": "Neon/_attachments/diagram.png",
        Other: "Other.md",
      })[link] ?? null,
    linkText: (path, from) => `${path.replace(/\.md$/, "")} from ${from}`,
  };
  const links = new IndexLinks(index, resolver);

  it("names a page or file by the link the vault would write", () => {
    expect(links.pageLink("a", "Note.md")).toBe("Neon/Team/Roadmap from Note.md");
    expect(links.pageLink("missing", "Note.md")).toBeNull();
    expect(links.fileLink("/api/v1/files/f", "Note.md")).toBe(
      "Neon/_attachments/diagram.png from Note.md",
    );
  });

  it("resolves a link to a synced page or file, and to nothing for other notes", () => {
    expect(links.resolvePage("Roadmap", "Note.md")).toEqual({ id: "a", title: "Roadmap" });
    expect(links.resolvePage("Other", "Note.md")).toBeNull();
    expect(links.resolvePage("Nowhere", "Note.md")).toBeNull();
    expect(links.resolveFile("diagram.png", "Note.md")).toEqual({
      url: "/api/v1/files/f",
      name: "diagram.png",
    });
  });
});

describe("isEmptyFolder", () => {
  it("takes a missing or empty folder, and refuses one with anything in it", async () => {
    const vault = new MemoryVault();
    expect(await isEmptyFolder(vault, "Neon")).toBe(true);
    await vault.createFolder("Neon");
    expect(await isEmptyFolder(vault, "Neon")).toBe(true);
    await vault.createFolder("Neon/Sub");
    expect(await isEmptyFolder(vault, "Neon")).toBe(false);
    const withNote = new MemoryVault();
    await withNote.write("Neon/Note.md", "text");
    expect(await isEmptyFolder(withNote, "Neon")).toBe(false);
  });
});

describe("MemoryVault", () => {
  it("writes only over the text the caller last read", async () => {
    const vault = new MemoryVault();
    expect(await vault.write("a.md", "one", null)).toBe(true);
    expect(await vault.write("a.md", "two", "stale")).toBe(false);
    expect(await vault.write("a.md", "two", "one")).toBe(true);
    expect(await vault.read("a.md")).toBe("two");
    await vault.rename("a.md", "b/a.md");
    expect(await vault.exists("b")).toBe(true);
    await vault.trash("b/a.md");
    expect(vault.trashed).toEqual(["b/a.md"]);
  });
});
