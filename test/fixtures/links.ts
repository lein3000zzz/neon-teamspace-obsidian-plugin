import type { LinkIndex } from "../../src/codec/types";

/** The pages the test vault holds, by id: their notes' paths and titles. */
export const PAGES: Record<string, { path: string; title: string }> = {
  "0193a5b2-0000-7000-8000-0000000000b1": {
    path: "Neon/Acme/General/Roadmap.md",
    title: "Roadmap",
  },
  "0193a5b2-0000-7000-8000-0000000000b2": {
    path: "Neon/Acme/General/Roadmap/Q1 plan.md",
    title: "Q1 plan",
  },
  "0193a5b2-0000-7000-8000-0000000000b3": { path: "Neon/Acme/General/Notes.md", title: "Notes" },
  "0193a5b2-0000-7000-8000-0000000000b4": { path: "Neon/Acme/Design/Notes.md", title: "Notes" },
};

/** The attachments the test vault holds, by URL. */
export const FILES: Record<string, string> = {
  "/api/v1/files/0193a5b2-0000-7000-8000-0000000000f1": "Neon/Acme/_attachments/diagram.png",
  "/api/v1/files/0193a5b2-0000-7000-8000-0000000000f2":
    "Neon/Acme/_attachments/Quarterly report.pdf",
};

/** The note the corpus's notes are written as. */
export const NOTE_PATH = "Neon/Acme/General/Note.md";

const withoutMd = (path: string): string => (path.endsWith(".md") ? path.slice(0, -3) : path);
const nameOf = (path: string): string => path.slice(path.lastIndexOf("/") + 1);

function everyPath(): string[] {
  return [...Object.values(PAGES).map((page) => page.path), ...Object.values(FILES)];
}

/** The link text Obsidian writes for a path: its name alone when no other file shares it. */
function linkText(path: string): string {
  const name = nameOf(path);
  const shared = everyPath().filter((other) => nameOf(other) === name).length > 1;
  return withoutMd(shared ? path : name);
}

/** The file a link names, as Obsidian resolves it: by its path, or by a name only one file has. */
function resolve(link: string): string | null {
  const paths = everyPath();
  const exact = paths.find((path) => path === link || withoutMd(path) === link);
  if (exact !== undefined) return exact;
  const named = paths.filter((path) => nameOf(path) === link || withoutMd(nameOf(path)) === link);
  return named.length === 1 ? named[0]! : null;
}

/** The test vault's links, as the sync engine's index would give them. */
export const fixtureLinks: LinkIndex = {
  pageLink: (id) => {
    const page = PAGES[id];
    return page === undefined ? null : linkText(page.path);
  },
  resolvePage: (link) => {
    const path = resolve(link);
    const found = Object.entries(PAGES).find(([, page]) => page.path === path);
    return found === undefined ? null : { id: found[0], title: found[1].title };
  },
  fileLink: (url) => {
    const path = FILES[url];
    return path === undefined ? null : linkText(path);
  },
  resolveFile: (link) => {
    const path = resolve(link);
    const found = Object.entries(FILES).find(([, file]) => file === path);
    return found === undefined ? null : { url: found[0], name: nameOf(found[1]) };
  },
};

/**
 * An index that knows every page and file: page `<id>` is the note `Page <id>`, and file
 * `/api/v1/files/<id>` is `file-<id>`. Every mention and file link goes through both
 * directions of the codec with it.
 */
export const everyLink: LinkIndex = {
  pageLink: (id) => `Page ${id}`,
  resolvePage: (link) => {
    const match = /^Page (\S+)$/.exec(link);
    return match ? { id: match[1]!, title: link } : null;
  },
  fileLink: (url) => `file-${url.slice("/api/v1/files/".length)}`,
  resolveFile: (link) => {
    const match = /^file-(\S+)$/.exec(link);
    return match ? { url: `/api/v1/files/${match[1]!}`, name: link } : null;
  },
};
