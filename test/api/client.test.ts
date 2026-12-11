import { describe, expect, it } from "vitest";

import {
  NeonClient,
  baseUrl,
  dispositionName,
  staticToken,
  type Credentials,
} from "../../src/api/client";
import { NeonApiError, retryAfter } from "../../src/api/errors";
import { bytesOf, formBody, jsonOf, multipartBody, textOf } from "../../src/api/http";
import { apiError, fakeServer, type Answer, type Received } from "../fixtures/server";

const SERVER = "https://neon.example.com/";

function client(
  handler: (request: Received) => Answer,
  credentials: Credentials = staticToken("nw_token"),
) {
  const server = fakeServer(handler);
  return {
    api: new NeonClient(SERVER, server.http, credentials, () => 1_000_000),
    received: server.received,
  };
}

describe("NeonClient", () => {
  it("sends the bearer token to the server's API, and reads the answer", async () => {
    const { api, received } = client(() => ({
      status: 200,
      json: {
        identity: { id: "u", kind: "person", display_name: "Ada" },
        credential: "token",
        scopes: ["read"],
        markdown_dialect: 2,
      },
    }));
    const whoami = await api.whoami();
    expect(whoami.markdown_dialect).toBe(2);
    expect(received[0]).toMatchObject({
      method: "GET",
      url: "https://neon.example.com/api/v1/whoami",
    });
    expect(received[0]!.headers.Authorization).toBe("Bearer nw_token");
  });

  it("lists workspaces and a workspace's teamspaces", async () => {
    const { api, received } = client((request) =>
      request.path === "/api/v1/workspaces"
        ? {
            status: 200,
            json: {
              workspaces: [{ id: "w", name: "Acme", slug: "acme", role: "owner" }],
              can_create: false,
            },
          }
        : {
            status: 200,
            json: { teamspaces: [{ id: "t", workspace_id: "w", name: "General" }], hidden: [] },
          },
    );
    expect((await api.workspaces()).map((workspace) => workspace.name)).toEqual(["Acme"]);
    expect((await api.teamspaces("w")).map((teamspace) => teamspace.name)).toEqual(["General"]);
    expect(received[1]!.path).toBe("/api/v1/workspaces/w/teamspaces");
  });

  it("reads every part of a page tree", async () => {
    const { api, received } = client((request) => {
      const after = request.query.get("after");
      return after === null
        ? { status: 200, json: { pages: [{ id: "a", title: "A" }], next: "cursor-1" } }
        : { status: 200, json: { pages: [{ id: "b", title: "B" }], next: null } };
    });
    expect((await api.teamspacePages("t")).map((page) => page.id)).toEqual(["a", "b"]);
    expect(received.map((request) => request.query.get("after"))).toEqual([null, "cursor-1"]);
    expect(received[0]!.query.get("limit")).toBe("1000");
    await api.privatePages("w");
    expect(received[2]!.path).toBe("/api/v1/workspaces/w/private-pages");
  });

  it("lists a workspace's pages part by part, with the cursor for the next listing", async () => {
    const { api, received } = client((request) =>
      request.query.get("after") === null
        ? {
            status: 200,
            json: {
              pages: [{ id: "a", content_seq: 1 }],
              next: "n1",
              cursor: "c9",
              complete: true,
            },
          }
        : {
            status: 200,
            json: {
              pages: [{ id: "b", content_seq: 0 }],
              next: null,
              cursor: "c9",
              complete: true,
            },
          },
    );
    const listing = await api.workspacePages("w", { changedSince: "c1", rows: true });
    expect(listing).toEqual({
      pages: [
        { id: "a", content_seq: 1 },
        { id: "b", content_seq: 0 },
      ],
      cursor: "c9",
      complete: true,
    });
    expect(received[0]!.path).toBe("/api/v1/workspaces/w/pages");
    expect(Object.fromEntries(received[0]!.query)).toEqual({
      limit: "1000",
      changed_since: "c1",
      rows: "true",
    });
    expect(received[1]!.query.get("after")).toBe("n1");
    await api.workspacePages("w");
    expect(Object.fromEntries(received[2]!.query)).toEqual({ limit: "1000" });
  });

  it("reads and edits a page's markdown", async () => {
    const { api, received } = client((request) =>
      request.method === "GET"
        ? {
            status: 200,
            json: { page: { id: "p" }, markdown: "<!-- block a -->\nText\n", revision: "r1" },
          }
        : {
            status: 200,
            json: {
              page: { id: "p" },
              results: [],
              revision: "r2",
              markdown: "x",
              markdown_revision: "r2",
            },
          },
    );
    expect((await api.pageMarkdown("p")).revision).toBe("r1");
    const edited = await api.editMarkdown("p", {
      operations: [{ op: "merge", base: "old", markdown: "new" }],
      client_ref: "ref-1",
    });
    expect(edited.revision).toBe("r2");
    expect(edited.markdown_revision).toBe("r2");
    expect(received[1]).toMatchObject({ method: "PATCH", path: "/api/v1/pages/p/markdown" });
    expect(received[1]!.headers["Content-Type"]).toBe("application/json");
    expect(received[1]!.json).toEqual({
      operations: [{ op: "merge", base: "old", markdown: "new" }],
      client_ref: "ref-1",
    });
  });

  it("reads what a merge changed, moved and found changed apart", async () => {
    const { api } = client(() => ({
      status: 200,
      json: {
        page: { id: "p" },
        results: [
          {
            added: ["n"],
            removed: 0,
            removed_ids: [],
            replaced: 0,
            changed: ["a"],
            moved: ["b"],
            conflicts: [
              { kind: "changed", block_id: "c", copy_id: "c2", thread_id: "t" },
              { kind: "deleted_in_copy", block_id: "d", copy_id: null, thread_id: null },
            ],
          },
        ],
        revision: "r3",
        markdown: "<!-- block a -->\nText\n",
        markdown_revision: "r3",
      },
    }));
    const edited = await api.editMarkdown("p", {
      operations: [{ op: "merge", base: "old", markdown: "new" }],
    });
    const [result] = edited.results;
    expect(result!.changed).toEqual(["a"]);
    expect(result!.moved).toEqual(["b"]);
    expect(result!.conflicts!.map((conflict) => [conflict.kind, conflict.thread_id])).toEqual([
      ["changed", "t"],
      ["deleted_in_copy", null],
    ]);
    expect(result!.conflicts![0]!.copy_id).toBe("c2");
  });

  it("creates, renames, moves, trashes and restores pages", async () => {
    const { api, received } = client(() => ({ status: 200, json: { id: "p" } }));
    await api.createPage(
      "w",
      { parent_id: "q" },
      { title: "New", markdown: "# New\n", client_ref: "c" },
    );
    await api.renamePage("p", "Renamed");
    await api.movePage("p", { teamspace_id: "t" }, { after: "o" });
    await api.movePage("p", { private: true });
    await api.trashPage("p");
    await api.restorePage("p");
    expect(received.map((request) => `${request.method} ${request.path}`)).toEqual([
      "POST /api/v1/workspaces/w/pages",
      "PATCH /api/v1/pages/p",
      "POST /api/v1/pages/p/move",
      "POST /api/v1/pages/p/move",
      "POST /api/v1/pages/p/trash",
      "POST /api/v1/pages/p/restore",
    ]);
    expect(received[0]!.json).toEqual({
      parent_id: "q",
      title: "New",
      markdown: "# New\n",
      client_ref: "c",
    });
    expect(received[1]!.json).toEqual({ title: "Renamed" });
    expect(received[2]!.json).toEqual({ teamspace_id: "t", placement: { after: "o" } });
    expect(received[3]!.json).toEqual({ private: true });
  });

  it("reads a database and sets a row's values, with their checks", async () => {
    const { api, received } = client(() => ({
      status: 200,
      json: { page: { id: "d" }, properties: [], views: [] },
    }));
    await api.database("d");
    await api.updateRow("r", { p1: "o3", p2: null });
    await api.updateRow("r", { p1: "o3" }, { expect: { p1: "e1" }, partial: true });
    await api.updateRow("r", { p1: "o3" }, { expect: {} });
    expect(received[1]).toMatchObject({ method: "PATCH", path: "/api/v1/rows/r" });
    expect(received[1]!.json).toEqual({ values: { p1: "o3", p2: null } });
    expect(received[2]!.json).toEqual({
      values: { p1: "o3" },
      expect: { p1: "e1" },
      partial: true,
    });
    expect(received[3]!.json).toEqual({ values: { p1: "o3" } });
  });

  it("uploads a file as a multipart form, and downloads one", async () => {
    const { api, received } = client((request) =>
      request.method === "POST"
        ? { status: 201, json: { id: "f", url: "/api/v1/files/f", name: "a.png" } }
        : { status: 200, body: bytesOf("bytes") },
    );
    const uploaded = await api.uploadFile(
      "p",
      { name: "a.png", bytes: bytesOf("PNG"), contentType: "image/png" },
      "image",
      "ref",
    );
    expect(uploaded.url).toBe("/api/v1/files/f");
    const upload = received[0]!;
    expect(upload.path).toBe("/api/v1/pages/p/files");
    expect(upload.query.get("kind")).toBe("image");
    expect(upload.query.get("client_ref")).toBe("ref");
    expect(upload.headers["Content-Type"]).toMatch(/^multipart\/form-data; boundary=/);
    expect(upload.text).toContain('Content-Disposition: form-data; name="file"; filename="a.png"');
    expect(upload.text).toContain("Content-Type: image/png\r\n\r\nPNG\r\n");
    expect(
      textOf({ status: 200, headers: {}, body: await api.downloadFile("/api/v1/files/f") }),
    ).toBe("bytes");
    expect(received[1]!.url).toBe("https://neon.example.com/api/v1/files/f");
    await expect(api.downloadFile("https://elsewhere.example/x")).rejects.toThrow(/Neon file URL/);
  });

  it("answers errors with the server's code, and when to try again", async () => {
    const { api } = client((request) => {
      if (request.path.includes("/conflict/"))
        return apiError(409, "edit_conflict", "The page changed.");
      if (request.path.includes("/busy/"))
        return { ...apiError(429, "rate_limited"), headers: { "Retry-After": "7" } };
      return { status: 500, text: "<html>oops</html>" };
    });
    const conflict = await api.pageMarkdown("conflict").catch((error: unknown) => error);
    expect(conflict).toBeInstanceOf(NeonApiError);
    expect(conflict).toMatchObject({
      status: 409,
      code: "edit_conflict",
      message: "The page changed.",
      transient: false,
    });
    expect(await api.pageMarkdown("busy").catch((error: unknown) => error)).toMatchObject({
      status: 429,
      retryAfter: 7,
      transient: true,
    });
    expect(await api.pageMarkdown("other").catch((error: unknown) => error)).toMatchObject({
      status: 500,
      code: "http_500",
      transient: false,
    });
  });

  it("takes a gateway that gave up waiting for Neon as an answer that may come later", () => {
    for (const status of [504, 520, 522, 524])
      expect(new NeonApiError(status, `http_${status}`, "Gave up.").transient).toBe(true);
    for (const status of [500, 501, 505])
      expect(new NeonApiError(status, `http_${status}`, "Failed.").transient).toBe(false);
  });

  it("refreshes once after a 401 and sends the request again", async () => {
    let token = "old";
    let refreshes = 0;
    const credentials: Credentials = {
      accessToken: () => Promise.resolve(token),
      refresh: () => {
        refreshes += 1;
        token = "new";
        return Promise.resolve(true);
      },
    };
    const { api, received } = client(
      (request) =>
        request.headers.Authorization === "Bearer new"
          ? { status: 200, json: { workspaces: [] } }
          : apiError(401, "unauthenticated"),
      credentials,
    );
    await api.workspaces();
    expect(refreshes).toBe(1);
    expect(received.map((request) => request.headers.Authorization)).toEqual([
      "Bearer old",
      "Bearer new",
    ]);
  });

  it("gives up on a 401 the credentials cannot refresh", async () => {
    const { api, received } = client(() => apiError(401, "unauthenticated"));
    await expect(api.workspaces()).rejects.toMatchObject({ status: 401, code: "unauthenticated" });
    expect(received).toHaveLength(1);
  });

  it("sends nothing while signed out", async () => {
    const signedOut: Credentials = {
      accessToken: () => Promise.resolve(null),
      refresh: () => Promise.resolve(false),
    };
    const { api, received } = client(() => ({ status: 200, json: {} }), signedOut);
    await expect(api.whoami()).rejects.toMatchObject({ status: 401, code: "signed_out" });
    expect(received).toHaveLength(0);
  });

  it("reports a server that does not answer as worth trying again", async () => {
    const api = new NeonClient(
      SERVER,
      () => Promise.reject(new Error("offline")),
      staticToken("t"),
    );
    await expect(api.whoami()).rejects.toMatchObject({
      status: 0,
      code: "unreachable",
      transient: true,
    });
  });
});

describe("HTTP helpers", () => {
  it("trim a server's address to its base", () => {
    expect(baseUrl(" https://neon.example.com/// ")).toBe("https://neon.example.com");
  });

  it("read Retry-After as seconds or as a date", () => {
    expect(retryAfter("12", 0)).toBe(12);
    expect(retryAfter(new Date(30_000).toUTCString(), 0)).toBe(30);
    expect(retryAfter("soon", 0)).toBeNull();
    expect(retryAfter(undefined, 0)).toBeNull();
  });

  it("write forms, leaving out what is undefined", () => {
    expect(formBody({ a: "1 2", b: undefined, c: "x&y" })).toBe("a=1+2&c=x%26y");
  });

  it("write multipart forms whose names cannot break out of their quotes", () => {
    const { body, contentType } = multipartBody(
      [{ name: "f", value: "v", filename: 'a"b\r\n.txt' }],
      "B",
    );
    expect(contentType).toBe("multipart/form-data; boundary=B");
    expect(textOf({ status: 200, headers: {}, body })).toBe(
      '--B\r\nContent-Disposition: form-data; name="f"; filename="a%22b%0D%0A.txt"\r\n\r\nv\r\n--B--\r\n',
    );
  });

  it("read JSON only when the body is JSON", () => {
    expect(jsonOf({ status: 200, headers: {}, body: bytesOf('{"a":1}') })).toEqual({ a: 1 });
    expect(jsonOf({ status: 200, headers: {}, body: bytesOf("<html>") })).toBeNull();
    expect(jsonOf({ status: 204, headers: {}, body: bytesOf("") })).toBeNull();
  });
});

describe("what a file is", () => {
  it("is read from a HEAD request's headers, without its bytes", async () => {
    const { api, received } = client(() => ({
      status: 200,
      headers: {
        "Content-Length": "67",
        "Content-Type": "image/png",
        "Content-Disposition": "inline; filename=\"dot.png\"; filename*=UTF-8''d%C3%B6t.png",
      },
    }));
    expect(await api.fileInfo("/api/v1/files/f1")).toEqual({
      size: 67,
      contentType: "image/png",
      name: "döt.png",
    });
    expect(received[0]).toMatchObject({
      method: "HEAD",
      url: "https://neon.example.com/api/v1/files/f1",
    });
    await expect(api.fileInfo("https://elsewhere.example.com/x")).rejects.toThrow(
      /Not a Neon file/,
    );
  });

  it("takes the plain file name when there is no other", () => {
    expect(dispositionName('attachment; filename="a \\"b\\".pdf"')).toBe('a "b".pdf');
    expect(dispositionName("inline; filename=plain.txt")).toBe("plain.txt");
    expect(dispositionName(undefined)).toBeNull();
  });
});
