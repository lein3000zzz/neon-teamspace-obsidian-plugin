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

/** What the layout of a workspace's pages needs beside its pages. */
export interface LayoutInput {
  root: string;
  workspace: WorkspaceRecord;
  /** The page's record, for the name it has now. */
  record(id: string): PageRecord | null;
  /** Pages the person renamed or moved, whose notes stay where the person put them. */
  keepPath: ReadonlySet<string>;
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
  const children = new Map<ParentKey, RemotePage[]>();
  for (const page of pages) {
    const key: ParentKey =
      page.parent.startsWith("page:") && known.has(page.parent.slice(5)) ? page.parent : page.space;
    const list = children.get(key) ?? [];
    list.push(page);
    children.set(key, list);
  }

  // The names the person's renamed notes hold in their folders.
  const reserved = new Map<string, string[]>();
  for (const id of input.keepPath) {
    const record = input.record(id);
    if (record === null || !known.has(id)) continue;
    const folder = parentOf(record.path);
    reserved.set(folder, [...(reserved.get(folder) ?? []), stemOf(record.path)]);
  }

  const notes = new Map<string, string>();
  const order: string[] = [];
  const queue: ParentKey[] = [...folders.keys()];
  for (let key = queue.shift(); key !== undefined; key = queue.shift()) {
    const folder = folders.get(key);
    const kids = (children.get(key) ?? []).sort((a, b) =>
      a.position === b.position ? (a.id < b.id ? -1 : 1) : a.position < b.position ? -1 : 1,
    );
    if (folder === undefined || kids.length === 0) continue;
    const namings: Naming[] = [];
    for (const kid of kids) {
      const record = input.record(kid.id);
      if (record !== null && input.keepPath.has(kid.id)) continue;
      const keep =
        record !== null && parentOf(record.path) === folder && record.title === kid.title
          ? stemOf(record.path)
          : null;
      namings.push({ id: kid.id, title: kid.title, keep });
    }
    const names = assignNames(namings, [...input.taken(folder), ...(reserved.get(folder) ?? [])]);
    for (const kid of kids) {
      const record = input.record(kid.id);
      const path =
        record !== null && input.keepPath.has(kid.id)
          ? record.path
          : joinPath(folder, `${names.get(kid.id) ?? safeName(kid.title)}.md`);
      notes.set(kid.id, path);
      order.push(kid.id);
      const pageKey: ParentKey = `page:${kid.id}`;
      folders.set(pageKey, path.slice(0, -3));
      queue.push(pageKey);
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
