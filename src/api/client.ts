/**
 * A client of Neon Teamspace's REST API, for the calls a sync makes. Every request carries the
 * bearer token its credentials give; an answer of `401` asks them to refresh once and the
 * request is sent again. Errors come back as `NeonApiError` with the server's error code.
 */

import { NeonApiError, retryAfter } from "./errors";
import { TimedOut, jsonOf, multipartBody, type Http, type HttpResponse, type Method } from "./http";
import type {
  CreatePage,
  Database,
  EditPage,
  EditedPage,
  FileKind,
  ListedPage,
  Page,
  PageMarkdown,
  Place,
  Placement,
  Teamspace,
  TreePage,
  UploadedFile,
  WhoAmI,
  WorkspacePages,
  WorkspaceSummary,
} from "./types";

/** Where the bearer token comes from: an API token, or OAuth tokens that refresh. */
export interface Credentials {
  /** The access token to send, or null when signed out. */
  accessToken(): Promise<string | null>;
  /** Gets a new access token after the server refused one; false when none can be had. */
  refresh(): Promise<boolean>;
}

/** Credentials of a token that never changes: an API token pasted in the settings. */
export function staticToken(token: string): Credentials {
  return {
    accessToken: () => Promise.resolve(token),
    refresh: () => Promise.resolve(false),
  };
}

interface RequestOptions {
  query?: Record<string, string | number | boolean | undefined>;
  json?: unknown;
  body?: ArrayBuffer;
  contentType?: string;
  /** For a download, about how many bytes it brings. */
  expectedBytes?: number | null;
}

/** A server's base URL without a trailing slash: `https://neon.example.com`. */
export function baseUrl(server: string): string {
  return server.trim().replace(/\/+$/, "");
}

/** The longest page of a tree the server gives at once. */
const TREE_PAGE = 1000;

export class NeonClient {
  private readonly base: string;

  constructor(
    server: string,
    private readonly http: Http,
    private readonly credentials: Credentials,
    private readonly now: () => number = Date.now,
  ) {
    this.base = baseUrl(server);
  }

  private url(path: string, query: RequestOptions["query"]): string {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value !== undefined) params.append(key, String(value));
    }
    const search = params.toString();
    return `${this.base}${path}${search === "" ? "" : `?${search}`}`;
  }

  private async send(method: Method, path: string, options: RequestOptions): Promise<HttpResponse> {
    const headers: Record<string, string> = { Accept: "application/json" };
    let body: string | ArrayBuffer | undefined;
    if (options.json !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(options.json);
    } else if (options.body !== undefined) {
      headers["Content-Type"] = options.contentType ?? "application/octet-stream";
      body = options.body;
    }
    const url = this.url(path, options.query);
    const attempt = async (): Promise<HttpResponse> => {
      let token: string | null;
      try {
        token = await this.credentials.accessToken();
      } catch (error) {
        // A token that could not be renewed for want of an answer: Neon was not reached.
        if (error instanceof NeonApiError) throw error;
        const reason = error instanceof Error ? error.message : String(error);
        throw new NeonApiError(0, "unreachable", `Neon did not answer: ${reason}`);
      }
      if (token === null) throw new NeonApiError(401, "signed_out", "Not signed in to Neon.");
      const request = {
        url,
        method,
        headers: { ...headers, Authorization: `Bearer ${token}` },
        ...(options.expectedBytes === undefined ? {} : { expectedBytes: options.expectedBytes }),
      };
      try {
        return await this.http(body === undefined ? request : { ...request, body });
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        // No answer in time: the request may still be under way, and is not sent again beside it.
        const code = error instanceof TimedOut ? "timed_out" : "unreachable";
        throw new NeonApiError(0, code, `Neon did not answer: ${reason}`);
      }
    };
    let response = await attempt();
    if (response.status === 401 && (await this.credentials.refresh())) response = await attempt();
    if (response.status >= 200 && response.status < 300) return response;
    throw this.error(response);
  }

  private error(response: HttpResponse): NeonApiError {
    const body = jsonOf(response) as { error?: { code?: unknown; message?: unknown } } | null;
    const code =
      typeof body?.error?.code === "string" ? body.error.code : `http_${response.status}`;
    const message =
      typeof body?.error?.message === "string"
        ? body.error.message
        : `Neon answered ${response.status}.`;
    return new NeonApiError(
      response.status,
      code,
      message,
      retryAfter(response.headers["retry-after"], this.now()),
    );
  }

  private async json<T>(method: Method, path: string, options: RequestOptions = {}): Promise<T> {
    return jsonOf(await this.send(method, path, options)) as T;
  }

  /** Whom the credentials act as, what they reach, and the server's markdown dialect. */
  whoami(): Promise<WhoAmI> {
    return this.json("GET", "/api/v1/whoami");
  }

  /** The workspaces the credentials reach. */
  async workspaces(): Promise<WorkspaceSummary[]> {
    return (await this.json<{ workspaces: WorkspaceSummary[] }>("GET", "/api/v1/workspaces"))
      .workspaces;
  }

  /** The teamspaces of a workspace the caller sees, those they are in with a `role`. */
  async teamspaces(workspaceId: string): Promise<Teamspace[]> {
    const path = `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/teamspaces`;
    return (await this.json<{ teamspaces: Teamspace[] }>("GET", path)).teamspaces;
  }

  private async tree(path: string): Promise<TreePage[]> {
    const pages: TreePage[] = [];
    let after: string | undefined;
    do {
      const part = await this.json<{ pages: TreePage[]; next?: string | null }>("GET", path, {
        query: { limit: TREE_PAGE, after },
      });
      pages.push(...part.pages);
      after = part.next ?? undefined;
    } while (after !== undefined);
    return pages;
  }

  /** A teamspace's whole page tree, every part of it, parents before their children. */
  teamspacePages(teamspaceId: string): Promise<TreePage[]> {
    return this.tree(`/api/v1/teamspaces/${encodeURIComponent(teamspaceId)}/pages`);
  }

  /**
   * Every page of a workspace the caller sees, the trashed ones included, or with
   * `changedSince`, a listing's cursor, those changed since it began; every part read.
   * Neon 0.2.3 and later.
   */
  async workspacePages(
    workspaceId: string,
    options: { changedSince?: string; rows?: boolean } = {},
  ): Promise<WorkspacePages> {
    const path = `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/pages`;
    const pages: ListedPage[] = [];
    const read = (after: string | undefined) =>
      this.json<{ pages: ListedPage[]; next?: string | null; cursor: string; complete: boolean }>(
        "GET",
        path,
        {
          query: {
            limit: TREE_PAGE,
            after,
            changed_since: options.changedSince,
            rows: options.rows === true ? true : undefined,
          },
        },
      );
    let part = await read(undefined);
    pages.push(...part.pages);
    while (part.next !== undefined && part.next !== null) {
      part = await read(part.next);
      pages.push(...part.pages);
    }
    return { pages, cursor: part.cursor, complete: part.complete };
  }

  /** The caller's private pages in a workspace, every part of the tree. */
  privatePages(workspaceId: string): Promise<TreePage[]> {
    return this.tree(`/api/v1/workspaces/${encodeURIComponent(workspaceId)}/private-pages`);
  }

  /** A page's markdown, with block ids and its revision; a row's properties too. */
  pageMarkdown(pageId: string): Promise<PageMarkdown> {
    return this.json("GET", `/api/v1/pages/${encodeURIComponent(pageId)}/markdown`);
  }

  /** Edits a page's blocks, all operations or none. */
  editMarkdown(pageId: string, edit: EditPage): Promise<EditedPage> {
    return this.json("PATCH", `/api/v1/pages/${encodeURIComponent(pageId)}/markdown`, {
      json: edit,
    });
  }

  /** Creates a page in a workspace, at a place. */
  createPage(workspaceId: string, place: Place, page: CreatePage): Promise<Page> {
    return this.json("POST", `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/pages`, {
      json: { ...place, ...page },
    });
  }

  renamePage(pageId: string, title: string): Promise<Page> {
    return this.json("PATCH", `/api/v1/pages/${encodeURIComponent(pageId)}`, { json: { title } });
  }

  movePage(pageId: string, place: Place, placement?: Placement): Promise<Page> {
    const json = placement === undefined ? place : { ...place, placement };
    return this.json("POST", `/api/v1/pages/${encodeURIComponent(pageId)}/move`, { json });
  }

  /** Moves a page, and those under it, to the trash; nothing is deleted for good. */
  trashPage(pageId: string): Promise<Page> {
    return this.json("POST", `/api/v1/pages/${encodeURIComponent(pageId)}/trash`);
  }

  restorePage(pageId: string): Promise<Page> {
    return this.json("POST", `/api/v1/pages/${encodeURIComponent(pageId)}/restore`);
  }

  database(databaseId: string): Promise<Database> {
    return this.json("GET", `/api/v1/databases/${encodeURIComponent(databaseId)}`);
  }

  /**
   * Sets a row's values by property id; null clears one. With `expect`, each property's etag
   * as it was read (Neon 0.2.3): one that changed since is refused with `property_conflict`,
   * and with `partial` the others are set anyway.
   */
  updateRow(
    rowId: string,
    values: Record<string, unknown>,
    check: { expect?: Record<string, string>; partial?: boolean } = {},
  ): Promise<unknown> {
    const json: Record<string, unknown> = { values };
    if (check.expect !== undefined && Object.keys(check.expect).length > 0)
      json.expect = check.expect;
    if (check.partial === true) json.partial = true;
    return this.json("PATCH", `/api/v1/rows/${encodeURIComponent(rowId)}`, { json });
  }

  /** Uploads a file to a page, as an attachment of the kind given. */
  async uploadFile(
    pageId: string,
    file: { name: string; bytes: ArrayBuffer; contentType?: string },
    kind: FileKind = "file",
    clientRef?: string,
  ): Promise<UploadedFile> {
    const boundary = `neon-${Math.random().toString(36).slice(2)}${this.now().toString(36)}`;
    const form = multipartBody(
      [
        {
          name: "file",
          value: file.bytes,
          filename: file.name,
          contentType: file.contentType ?? "application/octet-stream",
        },
      ],
      boundary,
    );
    return jsonOf(
      await this.send("POST", `/api/v1/pages/${encodeURIComponent(pageId)}/files`, {
        query: { kind, client_ref: clientRef },
        body: form.body,
        contentType: form.contentType,
      }),
    ) as UploadedFile;
  }

  /**
   * What a file is, from its URL on the server, without reading it: its size in bytes, its
   * type and the name it was uploaded with, each null when the server does not say.
   */
  async fileInfo(
    url: string,
  ): Promise<{ size: number | null; contentType: string | null; name: string | null }> {
    if (!url.startsWith("/api/v1/files/")) {
      throw new NeonApiError(400, "invalid_input", "Not a Neon file URL.");
    }
    const { headers } = await this.send("HEAD", url, {});
    const length = Number(headers["content-length"] ?? Number.NaN);
    return {
      size: Number.isFinite(length) && length >= 0 ? length : null,
      contentType: headers["content-type"] ?? null,
      name: dispositionName(headers["content-disposition"]),
    };
  }

  /** A file's bytes, from its URL on the server, `/api/v1/files/<id>`. */
  async downloadFile(url: string, size: number | null = null): Promise<ArrayBuffer> {
    if (!url.startsWith("/api/v1/files/")) {
      throw new NeonApiError(400, "invalid_input", "Not a Neon file URL.");
    }
    return (await this.send("GET", url, { expectedBytes: size })).body;
  }
}

/** The file name a `Content-Disposition` header gives, its UTF-8 form first, or null. */
export function dispositionName(header: string | undefined): string | null {
  if (header === undefined) return null;
  const extended = /filename\*\s*=\s*UTF-8''([^;]+)/i.exec(header);
  if (extended) {
    try {
      return decodeURIComponent(extended[1]!.trim());
    } catch {
      // Fall back to the plain name.
    }
  }
  const plain =
    /filename\s*=\s*"((?:\\.|[^"\\])*)"/i.exec(header) ?? /filename\s*=\s*([^;]+)/i.exec(header);
  return plain ? plain[1]!.replace(/\\(.)/g, "$1").trim() : null;
}
