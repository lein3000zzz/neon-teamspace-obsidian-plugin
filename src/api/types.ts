/**
 * The parts of Neon Teamspace's REST API the plugin reads, as `api/openapi.json` describes them.
 * Fields a newer server adds are optional here, so an older server still answers.
 */

import type { RowProperty } from "../codec/properties";

export type PageKind = "page" | "database" | "row";
export type PageAccess = "view" | "comment" | "edit";

export interface Person {
  id: string;
  kind: string;
  display_name: string;
  email?: string | null;
}

export interface TokenAccess {
  level: "workspaces" | "full";
  all_workspaces: boolean;
  workspace_ids: string[];
}

export interface WhoAmI {
  identity: Person;
  credential: "session" | "token";
  scopes: Array<"read" | "write" | "admin">;
  access?: TokenAccess | null;
  workspace?: { id: string; name: string; slug: string } | null;
  /** The version of the server's markdown; absent before Neon 0.2.3, which speak dialect 1. */
  markdown_dialect?: number;
}

export interface WorkspaceSummary {
  id: string;
  name: string;
  slug: string;
  icon?: string | null;
  role: string;
}

export interface Teamspace {
  id: string;
  workspace_id: string;
  name: string;
  icon?: string | null;
  /** The caller's role; absent when they are not in it. */
  role?: string | null;
}

export interface TreePage {
  id: string;
  kind: PageKind;
  parent_id?: string | null;
  teamspace_id?: string | null;
  owner_id?: string | null;
  title: string;
  icon?: string | null;
  child_count: number;
  access: PageAccess;
  /** From Neon 0.2.3. */
  updated_at?: string;
  content_seq?: number;
}

export interface Page {
  id: string;
  workspace_id: string;
  kind: PageKind;
  parent_id?: string | null;
  teamspace_id?: string | null;
  title: string;
  access: PageAccess;
  created_at: string;
  updated_at: string;
  content_updated_at: string;
  trashed_at?: string | null;
}

export interface PageMarkdown {
  page: Page;
  /** The page's blocks as markdown, each after its `<!-- block <id> -->` line. */
  markdown: string;
  revision: string;
  /** For a row: its database's properties with the row's values. */
  properties?: RowProperty[] | null;
}

/** One change to a page's blocks. */
export type EditOperation =
  | { op: "append"; markdown: string }
  | { op: "insert_after"; block_id: string; markdown: string }
  | { op: "replace_range"; from: string; to?: string | null; markdown?: string }
  | { op: "find_replace"; find: string; replace: string; all?: boolean }
  | { op: "replace_body"; markdown: string }
  | { op: "merge"; base: string; markdown: string };

export interface EditPage {
  operations: EditOperation[];
  base?: string | null;
  client_ref?: string;
}

export interface EditResult {
  added: string[];
  removed: number;
  removed_ids: string[];
  replaced: number;
}

export interface EditedPage {
  page: Page;
  results: EditResult[];
  /** The revision after the edit, when it was made on its `base`; null otherwise. */
  revision?: string | null;
  /** From Neon 0.2.3: the page's markdown after the edit, block-id lines included. */
  markdown?: string;
  /** From Neon 0.2.3: the revision of `markdown`, which the next edit may name as its base. */
  markdown_revision?: string;
}

/** A page of a workspace's listing, for a client that keeps a copy of the workspace. */
export interface ListedPage {
  id: string;
  kind: PageKind;
  parent_id?: string | null;
  teamspace_id?: string | null;
  owner_id?: string | null;
  /** Its key among its siblings, which sort by it, byte by byte. */
  position: string;
  title: string;
  icon?: string | null;
  access: PageAccess;
  /** When its title, icon, cover, style or place last changed. */
  updated_at: string;
  /** The number of its content's latest change, which grows whenever the content changes. */
  content_seq: number;
  /** Set while it is in the trash. */
  trashed_at?: string | null;
}

/** A whole listing of a workspace's pages, every part of it read. */
export interface WorkspacePages {
  pages: ListedPage[];
  /** What to pass as `changedSince` to a later listing. */
  cursor: string;
  /** Whether every page the caller may see is listed, so one missing is out of their reach. */
  complete: boolean;
}

/** Where a new page goes: under a page, at the top of a teamspace, or among private pages. */
export type Place = { parent_id: string } | { teamspace_id: string } | { private: true };

export type Placement = "first" | "last" | { after: string } | { before: string };

export interface CreatePage {
  title?: string;
  markdown?: string;
  placement?: Placement;
  client_ref?: string;
}

export type FileKind = "image" | "video" | "audio" | "file";

export interface UploadedFile {
  id: string;
  page_id: string;
  url: string;
  kind: FileKind;
  name: string;
  content_type: string;
  size: number;
  sha256: string;
}

export interface PropertyDefinition {
  id: string;
  name: string;
  type: string;
  options?: Array<{ id: string; name: string }>;
}

export interface Database {
  page: Page;
  properties: PropertyDefinition[];
  views?: Array<{ id: string; name: string; layout?: string }>;
}
