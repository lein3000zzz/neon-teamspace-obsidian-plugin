/**
 * Neon's pages as a tree of folders and notes: where each page of a workspace goes in the
 * vault, `<root>/<Workspace>/<Teamspace>/…` and `<root>/<Workspace>/Private/…`, a page with
 * sub-pages as `Page.md` beside a `Page/` folder. Pure, for the tests.
 */

import type { ListedPage, Teamspace } from "../api/types";
import type { PageRecord, ParentKey } from "./index-store";
import { assignNames, joinPath, parentOf, safeName, stemOf, type Naming } from "./paths";
import type { RemotePage, TeamspaceRecord, WorkspaceRecord } from "./state";

/** The name of the folder each workspace keeps the person's private pages in. */
export const PRIVATE_FOLDER = "Private";

/** Where a page listed for `person` is: its parent, and the space it is in. */
export function remotePage(listed: ListedPage, person: string): RemotePage | null {
  const space: ParentKey | null =
    listed.teamspace_id !== undefined && listed.teamspace_id !== null
      ? `teamspace:${listed.teamspace_id}`
      : listed.owner_id === person || listed.owner_id === undefined || listed.owner_id === null
        ? "private"
        : null;
  if (space === null) return null;
  const parent: ParentKey =
    listed.parent_id !== undefined && listed.parent_id !== null
      ? `page:${listed.parent_id}`
      : space;
  return {
    id: listed.id,
    kind: listed.kind,
    parent,
    space,
    position: listed.position,
    title: listed.title,
    access: listed.access,
    contentSeq: listed.content_seq,
    trashed: listed.trashed_at !== undefined && listed.trashed_at !== null,
  };
}

/**
 * The folders of a workspace's teamspaces the person is in, and of their private pages: each
 * keeps the folder it had while its name stays, and none takes the attachments folder's name.
 */
export function spaceFolders(
  teamspaces: readonly Teamspace[],
  previous: WorkspaceRecord | null,
  attachments: string,
): { teamspaces: TeamspaceRecord[]; privateFolder: string } {
  const joined = teamspaces.filter((teamspace) => typeof teamspace.role === "string");
  const kept = new Map(previous?.teamspaces.map((teamspace) => [teamspace.id, teamspace]) ?? []);
  const namings: Naming[] = [
    { id: "", title: PRIVATE_FOLDER, keep: previous?.privateFolder ?? PRIVATE_FOLDER },
    ...joined.map((teamspace) => {
      const before = kept.get(teamspace.id);
      return {
        id: teamspace.id,
        title: teamspace.name,
        keep: before !== undefined && before.name === teamspace.name ? before.folder : null,
      };
    }),
  ];
  const names = assignNames(namings, [attachments]);
  return {
    privateFolder: names.get("")!,
    teamspaces: joined.map((teamspace) => ({
      id: teamspace.id,
      name: teamspace.name,
      folder: names.get(teamspace.id)!,
    })),
  };
}

/** The folder a space or a page's sub-pages go in. */
export type Folders = Map<ParentKey, string>;

/** Whether a page has a note in the vault: a page, in a space that syncs, out of the trash. */
export function syncable(page: RemotePage, workspace: WorkspaceRecord): boolean {
  if (page.kind !== "page" || page.trashed) return false;
  if (page.space === "private") return true;
  return workspace.teamspaces.some((teamspace) => page.space === `teamspace:${teamspace.id}`);
}

/**
 * A note the person renamed or moved, which stays as they put it until the push sends it,
 * wherever the folder it is in goes now.
 */
export interface KeptNote {
  /**
   * The page or space it stays under: its folder's; `neon` for where Neon has it, when only
   * its name is the person's; null for a folder that has no page yet, where it stays at `path`.
   */
  parent: ParentKey | "neon" | null;
  path: string;
  /** Its name, as the person gave it; null for the name its title in Neon gives. */
  name: string | null;
}

/** What the layout of a workspace's pages needs beside its pages. */
export interface LayoutInput {
  root: string;
  workspace: WorkspaceRecord;
  /** The page's record, for the name it has now. */
  record(id: string): PageRecord | null;
  /** The notes the person renamed or moved, by page id. */
  kept: ReadonlyMap<string, KeptNote>;
  /** The names notes Neon does not know take in a folder, which no page's note takes. */
  taken(folder: string): readonly string[];
}

/** Where each page of a workspace goes: its note, and the folder its sub-pages go in. */
export interface Layout {
  /** Each syncable page's note. */
  notes: Map<string, string>;
  folders: Folders;
  /** The pages, parents before their children. */
  order: string[];
}

function byPosition(a: RemotePage, b: RemotePage): number {
  if (a.position !== b.position) return a.position < b.position ? -1 : 1;
  return a.id < b.id ? -1 : 1;
}

/** Lays a workspace's pages out in the vault. */
export function layout(input: LayoutInput): Layout {
  const { workspace, root } = input;
  const base = joinPath(root, workspace.folder);
  const folders: Folders = new Map();
  for (const teamspace of workspace.teamspaces)
    folders.set(`teamspace:${teamspace.id}`, joinPath(base, teamspace.folder));
  folders.set("private", joinPath(base, workspace.privateFolder));

  const pages = Object.values(workspace.pages).filter((page) => syncable(page, workspace));
  const known = new Set(pages.map((page) => page.id));
  const notes = new Map<string, string>();
  const order: string[] = [];
  const queue: ParentKey[] = [...folders.keys()];
  const place = (id: string, path: string): void => {
    notes.set(id, path);
    order.push(id);
    folders.set(`page:${id}`, path.slice(0, -3));
    queue.push(`page:${id}`);
  };

  // Each page under its parent in Neon, or the person's renamed note under its parent here.
  const children = new Map<ParentKey, RemotePage[]>();
  for (const page of pages) {
    const kept = input.kept.get(page.id);
    if (kept !== undefined && kept.parent === null) {
      // In a folder without a page yet: where the person put it.
      place(page.id, kept.path);
      continue;
    }
    const remote: ParentKey =
      page.parent.startsWith("page:") && known.has(page.parent.slice(5)) ? page.parent : page.space;
    const key = kept === undefined || kept.parent === "neon" ? remote : (kept.parent ?? remote);
    children.set(key, [...(children.get(key) ?? []), page]);
  }

  for (let key = queue.shift(); key !== undefined; key = queue.shift()) {
    const folder = folders.get(key);
    const kids = (children.get(key) ?? []).sort(byPosition);
    if (folder === undefined || kids.length === 0) continue;
    // The person's renamed notes keep their names; the others are named around them.
    const named = (id: string): string | null => input.kept.get(id)?.name ?? null;
    const reserved = kids.flatMap((kid) => {
      const name = named(kid.id);
      return name === null ? [] : [name];
    });
    const namings: Naming[] = [];
    for (const kid of kids) {
      if (named(kid.id) !== null) continue;
      const record = input.record(kid.id);
      const keep =
        record !== null && parentOf(record.path) === folder && record.title === kid.title
          ? stemOf(record.path)
          : null;
      namings.push({ id: kid.id, title: kid.title, keep });
    }
    const names = assignNames(namings, [...input.taken(folder), ...reserved]);
    for (const kid of kids) {
      const name = named(kid.id) ?? names.get(kid.id) ?? safeName(kid.title);
      place(kid.id, joinPath(folder, `${name}.md`));
    }
  }
  return { notes, folders, order };
}

/** Whether `ancestor` is a page above `id` in the workspace's tree. */
export function isUnder(workspace: WorkspaceRecord, id: string, ancestor: string): boolean {
  const seen = new Set<string>();
  let current = workspace.pages[id];
  while (current !== undefined && current.parent.startsWith("page:") && !seen.has(current.id)) {
    seen.add(current.id);
    const parent = current.parent.slice(5);
    if (parent === ancestor) return true;
    current = workspace.pages[parent];
  }
  return false;
}
