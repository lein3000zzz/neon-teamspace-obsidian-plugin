/**
 * Neon in memory, for the sync engine's tests: workspaces, teamspaces, pages as blocks with
 * ids, a listing with cursors, `client_ref` replays, files, and a merge that works block by
 * block as Neon's does in the cases the tests reach: a top-level block is a run of lines between
 * blank lines. Faults are injected per call: a refusal, or a lost answer, where the request is
 * made and the answer never comes.
 */

import { NeonApiError } from "../../src/api/errors";
import type {
  CreatePage,
  EditPage,
  EditedPage,
  FileKind,
  ListedPage,
  MergeConflict,
  Page,
  PageMarkdown,
  Place,
  Teamspace,
  UploadedFile,
  WhoAmI,
  WorkspacePages,
  WorkspaceSummary,
} from "../../src/api/types";
import type { SyncApi } from "../../src/sync/engine";

interface Block {
  id: string;
  text: string;
}

export interface FakePage {
  id: string;
  workspaceId: string;
  kind: "page" | "database" | "row";
  parentId: string | null;
  teamspaceId: string | null;
  ownerId: string | null;
  position: string;
  title: string;
  access: "view" | "comment" | "edit";
  trashed: boolean;
  blocks: Block[];
  contentSeq: number;
  /** The listing's sequence of its last change of any kind. */
  changed: number;
}

interface FakeFile {
  id: string;
  pageId: string;
  name: string;
  bytes: ArrayBuffer;
  contentType: string;
  sha256: string;
}

type Method = keyof SyncApi;

/**
 * A fault for the next call of a method: a refusal, or a lost answer, where the request is made
 * and no answer comes, or one with `status`, as a proxy that gave up after the work was done.
 */
export type Fault = { kind: "error"; error: NeonApiError } | { kind: "lose"; status?: number };

function hash(text: string): string {
  let h = 5381;
  for (let i = 0; i < text.length; i += 1) h = ((h * 33) ^ text.charCodeAt(i)) >>> 0;
  return h.toString(36);
}

/** A top-level block per run of lines between blank lines, outside fenced code. */
export function splitBlocks(markdown: string): string[] {
  const blocks: string[] = [];
  let current: string[] = [];
  let fence = false;
  for (const line of markdown.replace(/\r\n?/g, "\n").split("\n")) {
    if (/^(`{3,}|~{3,})/.test(line)) fence = !fence;
    if (!fence && line.trim() === "") {
      if (current.length > 0) blocks.push(current.join("\n"));
      current = [];
    } else current.push(line);
  }
  if (current.length > 0) blocks.push(current.join("\n"));
  return blocks;
}

/** Markdown's blocks with the ids their lines name; a block without one has a null id. */
function readBlocks(markdown: string): Array<{ id: string | null; text: string }> {
  return splitBlocks(markdown).map((chunk) => {
    const lines = chunk.split("\n");
    const match = /^<!-- block (\S+) -->$/.exec(lines[0]!);
    if (!match) return { id: null, text: chunk };
    return { id: match[1]!, text: lines.slice(1).join("\n") };
  });
}

export class FakeNeon implements SyncApi {
  readonly person = "0193a5b2-0000-7000-8000-00000000aaaa";
  /** The markdown dialect whoami tells; undefined for a server older than 0.2.3, which tells none. */
  dialect: number | undefined = 2;
  readonly workspaceList: WorkspaceSummary[] = [];
  readonly teamspaceList = new Map<string, Teamspace[]>();
  readonly pages = new Map<string, FakePage>();
  readonly files = new Map<string, FakeFile>();
  /** Every block id a page ever had: its history. */
  private readonly history = new Map<string, Set<string>>();
  private readonly refs = new Map<string, { key: string; answer: unknown }>();
  private readonly faults = new Map<Method, Fault[]>();
  /** Each call, as `method id`. */
  readonly calls: string[] = [];
  private seq = 1;
  private ids = 0;

  newId(): string {
    this.ids += 1;
    return `0193a5b2-0000-7000-8000-${this.ids.toString(16).padStart(12, "0")}`;
  }

  /** Makes the next call of a method fail, or lose its answer. */
  fault(method: Method, fault: Fault): void {
    this.faults.set(method, [...(this.faults.get(method) ?? []), fault]);
  }

  private async call<T>(method: Method, detail: string, work: () => T | Promise<T>): Promise<T> {
    this.calls.push(`${method} ${detail}`);
    const fault = this.faults.get(method)?.shift();
    if (fault?.kind === "error") throw fault.error;
    const answer = await work();
    if (fault?.kind === "lose") {
      const status = fault.status ?? 0;
      throw status === 0
        ? new NeonApiError(0, "unreachable", "Neon did not answer.")
        : new NeonApiError(status, `http_${status}`, `Neon answered ${status}.`);
    }
    return answer;
  }

  /** Takes back every fault not yet used. */
  clearFaults(): void {
    this.faults.clear();
  }

  /** Answers a request with a key as its first answer, made once. */
  private once<T>(ref: string | undefined | null, key: string, work: () => T): T {
    if (ref === undefined || ref === null) return work();
    const known = this.refs.get(ref);
    if (known !== undefined) {
      if (known.key !== key) throw new NeonApiError(409, "client_ref_reused", "client_ref reused");
      return known.answer as T;
    }
    const answer = work();
    this.refs.set(ref, { key, answer });
    return answer;
  }

  // Setting the scene, and a teammate's changes.

  addWorkspace(name: string): string {
    const id = this.newId();
    this.workspaceList.push({ id, name, slug: name.toLowerCase(), role: "owner" });
    this.teamspaceList.set(id, []);
    return id;
  }

  addTeamspace(workspaceId: string, name: string, joined = true): string {
    const id = this.newId();
    const list = this.teamspaceList.get(workspaceId)!;
    list.push({ id, workspace_id: workspaceId, name, role: joined ? "member" : null });
    return id;
  }

  renameTeamspace(id: string, name: string): void {
    for (const list of this.teamspaceList.values()) {
      for (const teamspace of list) if (teamspace.id === id) teamspace.name = name;
    }
  }

  /** Makes a page, as a teammate would. */
  addPage(
    workspaceId: string,
    place: Place,
    title: string,
    markdown = "",
    options: { access?: "view" | "edit" } = {},
  ): string {
    const id = this.newId();
    const parent = "parent_id" in place ? this.pages.get(place.parent_id)! : null;
    const siblings = [...this.pages.values()].filter((page) =>
      "parent_id" in place
        ? page.parentId === place.parent_id
        : "teamspace_id" in place
          ? page.teamspaceId === place.teamspace_id && page.parentId === null
          : page.ownerId === this.person && page.parentId === null,
    );
    const page: FakePage = {
      id,
      workspaceId,
      kind: "page",
      parentId: parent?.id ?? null,
      teamspaceId: "teamspace_id" in place ? place.teamspace_id : (parent?.teamspaceId ?? null),
      ownerId: "private" in place ? this.person : (parent?.ownerId ?? null),
      position: `a${siblings.length.toString().padStart(3, "0")}`,
      title,
      access: options.access ?? "edit",
      trashed: false,
      blocks: [],
      contentSeq: 0,
      changed: this.tick(),
    };
    this.pages.set(id, page);
    this.setBlocks(
      page,
      splitBlocks(markdown).map((text) => ({ id: this.newId(), text })),
      false,
    );
    return id;
  }

  private tick(): number {
    this.seq += 1;
    return this.seq;
  }

  private setBlocks(page: FakePage, blocks: Block[], content = true): void {
    if (blocks.length === 0) blocks = [{ id: this.newId(), text: "" }];
    page.blocks = blocks;
    const seen = this.history.get(page.id) ?? new Set<string>();
    for (const block of blocks) seen.add(block.id);
    this.history.set(page.id, seen);
    if (content) page.contentSeq = this.tick();
    page.changed = this.tick();
  }

  /** A teammate's edit: the page's blocks become these texts, each kept by id where it is the same. */
  edit(id: string, markdown: string): void {
    const page = this.pages.get(id)!;
    const texts = splitBlocks(markdown);
    const blocks = texts.map((text, index) => {
      const same = page.blocks.find((block) => block.text === text);
      const at = page.blocks[index];
      return (
        same ??
        (at !== undefined && !texts.includes(at.text)
          ? { ...at, text }
          : { id: this.newId(), text })
      );
    });
    this.setBlocks(page, blocks);
  }

  rename(id: string, title: string): void {
    const page = this.pages.get(id)!;
    page.title = title;
    page.changed = this.tick();
  }

  move(id: string, place: Place): void {
    const page = this.pages.get(id)!;
    if ("parent_id" in place) {
      const parent = this.pages.get(place.parent_id)!;
      page.parentId = parent.id;
      page.teamspaceId = parent.teamspaceId;
      page.ownerId = parent.ownerId;
    } else if ("teamspace_id" in place) {
      page.parentId = null;
      page.teamspaceId = place.teamspace_id;
      page.ownerId = null;
    } else {
      page.parentId = null;
      page.teamspaceId = null;
      page.ownerId = this.person;
    }
    page.changed = this.tick();
  }

  trash(id: string): void {
    for (const page of this.pages.values()) {
      if (page.id === id || this.isUnder(page.id, id)) {
        page.trashed = true;
        page.changed = this.tick();
      }
    }
  }

  restore(id: string): void {
    for (const page of this.pages.values()) {
      if (page.id === id || this.isUnder(page.id, id)) {
        page.trashed = false;
        page.changed = this.tick();
      }
    }
  }

  private isUnder(id: string, ancestor: string): boolean {
    let current = this.pages.get(id);
    while (current?.parentId) {
      if (current.parentId === ancestor) return true;
      current = this.pages.get(current.parentId);
    }
    return false;
  }

  /** The page's markdown with block ids. */
  markdownOf(id: string): string {
    const page = this.pages.get(id)!;
    return `${page.blocks.map((block) => `<!-- block ${block.id} -->${block.text === "" ? "" : `\n${block.text}`}`).join("\n\n")}\n`;
  }

  /** The page's text without block ids. */
  textOf(id: string): string {
    return this.pages
      .get(id)!
      .blocks.map((block) => block.text)
      .filter((text) => text !== "")
      .join("\n\n");
  }

  pageByTitle(title: string): FakePage | undefined {
    return [...this.pages.values()].find((page) => page.title === title && !page.trashed);
  }

  private apiPage(page: FakePage): Page {
    return {
      id: page.id,
      workspace_id: page.workspaceId,
      kind: page.kind,
      parent_id: page.parentId,
      teamspace_id: page.teamspaceId,
      position: page.position,
      title: page.title,
      access: page.access,
      created_at: "2026-12-08T00:00:00Z",
      updated_at: "2026-12-08T00:00:00Z",
      content_updated_at: "2026-12-08T00:00:00Z",
      trashed_at: page.trashed ? "2026-12-08T00:00:00Z" : null,
    };
  }

  private page(id: string): FakePage {
    const page = this.pages.get(id);
    if (page === undefined) throw new NeonApiError(404, "not_found", "No such page.");
    return page;
  }

  // The API.

  whoami(): Promise<WhoAmI> {
    return this.call("whoami", "", () => ({
      identity: { id: this.person, kind: "human", display_name: "Ada" },
      credential: "token" as const,
      scopes: ["read" as const, "write" as const],
      ...(this.dialect === undefined ? {} : { markdown_dialect: this.dialect }),
    }));
  }

  workspaces(): Promise<WorkspaceSummary[]> {
    return this.call("workspaces", "", () => this.workspaceList.map((entry) => ({ ...entry })));
  }

  teamspaces(workspaceId: string): Promise<Teamspace[]> {
    return this.call("teamspaces", workspaceId, () =>
      (this.teamspaceList.get(workspaceId) ?? []).map((entry) => ({ ...entry })),
    );
  }

  workspacePages(
    workspaceId: string,
    options: { changedSince?: string } = {},
  ): Promise<WorkspacePages> {
    return this.call("workspacePages", workspaceId, () => {
      const since = options.changedSince === undefined ? null : Number(options.changedSince);
      const pages: ListedPage[] = [...this.pages.values()]
        .filter((page) => page.workspaceId === workspaceId && page.kind !== "row")
        .filter((page) => since === null || page.changed > since)
        .filter((page) => page.ownerId === null || page.ownerId === this.person)
        .map((page) => ({
          id: page.id,
          kind: page.kind,
          parent_id: page.parentId,
          teamspace_id: page.teamspaceId,
          owner_id: page.ownerId,
          position: page.position,
          title: page.title,
          access: page.access,
          updated_at: "2026-12-08T00:00:00Z",
          content_seq: page.contentSeq,
          trashed_at: page.trashed ? "2026-12-08T00:00:00Z" : null,
        }));
      return { pages, cursor: String(this.seq), complete: since === null };
    });
  }

  pageMarkdown(pageId: string): Promise<PageMarkdown> {
    return this.call("pageMarkdown", pageId, () => {
      const page = this.page(pageId);
      if (page.kind === "database") throw new NeonApiError(400, "invalid_input", "A database.");
      const markdown = this.markdownOf(pageId);
      return { page: this.apiPage(page), markdown, revision: hash(markdown) };
    });
  }

  editMarkdown(pageId: string, edit: EditPage): Promise<EditedPage> {
    return this.call("editMarkdown", pageId, () => {
      const page = this.page(pageId);
      if (page.trashed || page.access !== "edit")
        throw new NeonApiError(403, "forbidden", "Not editable.");
      const operation = edit.operations[0];
      if (operation?.op !== "merge") throw new Error("the fake merges only");
      const key = JSON.stringify(["edit", pageId, edit.operations]);
      const results = this.once(edit.client_ref, key, () =>
        this.merge(page, operation.base, operation.markdown),
      );
      const markdown = this.markdownOf(pageId);
      return {
        page: this.apiPage(page),
        results: [results],
        revision: hash(markdown),
        markdown,
        markdown_revision: hash(markdown),
      };
    });
  }

  /** Neon's merge, block by block, for top-level blocks. */
  private merge(page: FakePage, baseText: string, copyText: string): EditedPage["results"][number] {
    // Markdown written another way, as `*` for bullets, is the same block.
    const same = (text: string): string => text.replace(/^(\s*)[*+] /gm, "$1- ");
    const base = readBlocks(baseText)
      .filter((block): block is Block => block.id !== null)
      .map((block) => ({ ...block, text: same(block.text) }));
    const copy = readBlocks(copyText).map((block) => same(block.text));
    const known = this.history.get(page.id)!;
    const live = new Map(page.blocks.map((block) => [block.id, block]));
    if (
      !base.some((block) => known.has(block.id)) &&
      !base.some(
        (block) => block.text !== "" && page.blocks.some((live) => live.text === block.text),
      )
    ) {
      throw new NeonApiError(409, "base_unrelated", "The base is not this page's.");
    }
    // Pair the copy's blocks with the base's: the same text in order, then edited ones between.
    const baseTexts = base.filter((block) => block.text !== "");
    const pairs: Array<[Block | null, string | null]> = [];
    let i = 0;
    let j = 0;
    while (i < baseTexts.length || j < copy.length) {
      if (i < baseTexts.length && j < copy.length && baseTexts[i]!.text === copy[j]) {
        pairs.push([baseTexts[i]!, copy[j]!]);
        i += 1;
        j += 1;
        continue;
      }
      const nextSameInCopy = i < baseTexts.length ? copy.indexOf(baseTexts[i]!.text, j) : -1;
      const nextSameInBase =
        j < copy.length
          ? baseTexts.findIndex((block, at) => at >= i && block.text === copy[j])
          : -1;
      if (j < copy.length && (nextSameInCopy > j || i >= baseTexts.length)) {
        pairs.push([null, copy[j]!]);
        j += 1;
      } else if (i < baseTexts.length && (nextSameInBase > i || j >= copy.length)) {
        pairs.push([baseTexts[i]!, null]);
        i += 1;
      } else {
        pairs.push([baseTexts[i]!, copy[j]!]);
        i += 1;
        j += 1;
      }
    }
    const result = {
      added: [] as string[],
      removed: 0,
      removed_ids: [] as string[],
      replaced: 0,
      changed: [] as string[],
      moved: [] as string[],
      conflicts: [] as MergeConflict[],
    };
    const blocks = [...page.blocks];
    let anchor: string | null = null;
    const insertAfter = (after: string | null, block: Block): void => {
      const at = after === null ? -1 : blocks.findIndex((entry) => entry.id === after);
      blocks.splice(at + 1, 0, block);
    };
    for (const [from, to] of pairs) {
      if (from !== null && to !== null && from.text === to) {
        if (live.has(from.id)) anchor = from.id;
        continue;
      }
      if (from === null && to !== null) {
        const at = anchor === null ? 0 : blocks.findIndex((entry) => entry.id === anchor) + 1;
        const there = blocks[at];
        if (there?.text === to) {
          anchor = there.id;
          continue;
        }
        const block = { id: this.newId(), text: to };
        insertAfter(anchor, block);
        result.added.push(block.id);
        anchor = block.id;
        continue;
      }
      if (from !== null && to === null) {
        const now = live.get(from.id);
        if (now === undefined) continue;
        if (now.text === from.text) {
          blocks.splice(
            blocks.findIndex((entry) => entry.id === from.id),
            1,
          );
          result.removed += 1;
          result.removed_ids.push(from.id);
        } else {
          result.conflicts.push({
            kind: "deleted_in_copy",
            block_id: from.id,
            thread_id: this.newId(),
          });
          anchor = from.id;
        }
        continue;
      }
      // Edited in the copy.
      const now = live.get(from!.id);
      if (now === undefined) {
        const block = { id: this.newId(), text: to! };
        insertAfter(anchor, block);
        result.conflicts.push({
          kind: "deleted_in_page",
          block_id: block.id,
          thread_id: this.newId(),
        });
        anchor = block.id;
      } else if (now.text === from!.text) {
        blocks[blocks.findIndex((entry) => entry.id === now.id)] = { ...now, text: to! };
        result.changed.push(now.id);
        anchor = now.id;
      } else if (now.text === to) {
        anchor = now.id;
      } else {
        const at = blocks.findIndex((entry) => entry.id === now.id);
        if (blocks[at + 1]?.text === to) {
          anchor = blocks[at + 1]!.id;
          continue;
        }
        const copyBlock = { id: this.newId(), text: to! };
        blocks.splice(at + 1, 0, copyBlock);
        result.added.push(copyBlock.id);
        result.conflicts.push({
          kind: "changed",
          block_id: now.id,
          copy_id: copyBlock.id,
          thread_id: this.newId(),
        });
        anchor = copyBlock.id;
      }
    }
    const changed = JSON.stringify(blocks) !== JSON.stringify(page.blocks);
    if (changed) this.setBlocks(page, blocks);
    return result;
  }

  createPage(workspaceId: string, place: Place, body: CreatePage): Promise<Page> {
    return this.call("createPage", body.title ?? "", () => {
      const key = JSON.stringify(["create", workspaceId, place, body]);
      return this.once(body.client_ref, key, () =>
        this.apiPage(
          this.page(this.addPage(workspaceId, place, body.title ?? "", body.markdown ?? "")),
        ),
      );
    });
  }

  renamePage(pageId: string, title: string): Promise<Page> {
    return this.call("renamePage", pageId, () => {
      this.page(pageId);
      this.rename(pageId, title);
      return this.apiPage(this.page(pageId));
    });
  }

  movePage(pageId: string, place: Place): Promise<Page> {
    return this.call("movePage", pageId, () => {
      const page = this.page(pageId);
      if ("parent_id" in place) {
        const parent = this.page(place.parent_id);
        if (parent.workspaceId !== page.workspaceId)
          throw new NeonApiError(400, "invalid_input", "Another workspace.");
        if (parent.id === page.id || this.isUnder(parent.id, page.id))
          throw new NeonApiError(409, "cycle", "A page never moves under itself.");
      }
      this.move(pageId, place);
      return this.apiPage(page);
    });
  }

  trashPage(pageId: string): Promise<Page> {
    return this.call("trashPage", pageId, () => {
      const page = this.page(pageId);
      if (page.trashed) throw new NeonApiError(403, "forbidden", "In the trash already.");
      this.trash(pageId);
      return this.apiPage(page);
    });
  }

  restorePage(pageId: string): Promise<Page> {
    return this.call("restorePage", pageId, () => {
      const page = this.page(pageId);
      if (!page.trashed) throw new NeonApiError(400, "invalid_input", "Not in the trash.");
      this.restore(pageId);
      return this.apiPage(page);
    });
  }

  /** Adds a file to a page, as the web app's upload does. */
  addFile(pageId: string, name: string, bytes: ArrayBuffer, contentType = "image/png"): string {
    const id = this.newId();
    this.files.set(`/api/v1/files/${id}`, { id, pageId, name, bytes, contentType, sha256: "" });
    return `/api/v1/files/${id}`;
  }

  uploadFile(
    pageId: string,
    file: { name: string; bytes: ArrayBuffer; contentType?: string },
    kind: FileKind = "file",
    clientRef?: string,
  ): Promise<UploadedFile> {
    return this.call("uploadFile", `${pageId} ${file.name}`, async () => {
      this.page(pageId);
      if (kind === "image" && /\.(heic|tiff?|bmp)$/i.test(file.name))
        throw new NeonApiError(415, "unsupported_type", "Not an image Neon shows.");
      const digest = [...new Uint8Array(await crypto.subtle.digest("SHA-256", file.bytes))]
        .map((byte) => byte.toString(16).padStart(2, "0"))
        .join("");
      const key = JSON.stringify(["upload", pageId, kind, file.name, digest]);
      return this.once(clientRef, key, () => {
        const url = this.addFile(
          pageId,
          file.name,
          file.bytes,
          file.contentType ?? "application/octet-stream",
        );
        const stored = this.files.get(url)!;
        stored.sha256 = digest;
        return {
          id: stored.id,
          page_id: pageId,
          url,
          kind,
          name: file.name,
          content_type: stored.contentType,
          size: file.bytes.byteLength,
          sha256: digest,
        };
      });
    });
  }

  downloadFile(url: string): Promise<ArrayBuffer> {
    return this.call("downloadFile", url, () => {
      const file = this.files.get(url);
      if (file === undefined) throw new NeonApiError(404, "not_found", "No such file.");
      return file.bytes;
    });
  }

  fileInfo(
    url: string,
  ): Promise<{ size: number | null; contentType: string | null; name: string | null }> {
    return this.call("fileInfo", url, () => {
      const file = this.files.get(url);
      if (file === undefined) throw new NeonApiError(404, "not_found", "No such file.");
      return { size: file.bytes.byteLength, contentType: file.contentType, name: file.name };
    });
  }

  /** How many calls of a method were made. */
  count(method: Method): number {
    return this.calls.filter((call) => call.startsWith(`${method} `)).length;
  }
}
