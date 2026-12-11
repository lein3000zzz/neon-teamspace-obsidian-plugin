/**
 * The tests' Neon: people, a workspace and its pages, made over the REST API from the test's own
 * process, which runs in the container beside Obsidian. NEON_E2E_URL is where it answers, and
 * NEON_E2E_ORIGIN the address it was told it is served at, which a browser session's requests
 * must name as their origin.
 *
 * Neon lets one address sign in ten times, then once every 30 seconds, and every spec signs
 * people in from this one container. So sign-ins go to the server itself, NEON_E2E_SERVER,
 * behind no proxy, each telling it, as a trusted proxy would, that it comes from an address of
 * its own, from a range kept for documentation.
 */

import { randomBytes } from "node:crypto";

import { NeonClient, staticToken } from "../../../src/api/client";
import type { Http } from "../../../src/api/http";
import type { ListedPage } from "../../../src/api/types";

export const NEON = process.env.NEON_E2E_URL ?? "http://web";
const ORIGIN = process.env.NEON_E2E_ORIGIN ?? NEON;
const SERVER = process.env.NEON_E2E_SERVER ?? NEON;
const ADMIN_EMAIL = process.env.NEON_E2E_ADMIN_EMAIL ?? "";
const ADMIN_PASSWORD = process.env.NEON_E2E_ADMIN_PASSWORD ?? "";

const PASSWORD = "a passphrase long enough for the tests";

/** Node's fetch: the tests' own requests, made outside Obsidian. */
const send = globalThis.fetch.bind(globalThis);

/** Node's fetch, as the plugin's `Http`. */
export const nodeHttp: Http = async (request) => {
  const response = await send(request.url, {
    method: request.method,
    headers: request.headers ?? {},
    ...(request.body === undefined ? {} : { body: request.body }),
  });
  const headers: Record<string, string> = {};
  response.headers.forEach((value, name) => {
    headers[name.toLowerCase()] = value;
  });
  return { status: response.status, headers, body: await response.arrayBuffer() };
};

/** A request to Neon's REST API with a token or a session's cookie; its JSON, or an error. */
async function call<T>(
  method: string,
  path: string,
  auth: { token?: string; cookie?: string },
  body?: unknown,
): Promise<T> {
  const headers: Record<string, string> = { Origin: ORIGIN };
  if (auth.token !== undefined) headers.Authorization = `Bearer ${auth.token}`;
  if (auth.cookie !== undefined) headers.Cookie = auth.cookie;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const response = await send(`${NEON}${path}`, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  if (response.status >= 300) throw new Error(`${method} ${path}: ${response.status} ${text}`);
  return (text === "" ? null : JSON.parse(text)) as T;
}

/** A browser session of Neon's web app, for what only a session may do. */
export class Session {
  private constructor(private readonly cookie: string) {}

  static async signIn(email: string, password: string): Promise<Session> {
    const source = `198.51.100.${randomBytes(1)[0]! % 250}, 203.0.113.${randomBytes(1)[0]! % 250}`;
    const response = await send(`${SERVER}/api/v1/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: ORIGIN, "X-Forwarded-For": source },
      body: JSON.stringify({ email, password }),
    });
    if (response.status !== 200)
      throw new Error(`Signing in ${email}: ${response.status} ${await response.text()}`);
    return new Session((response.headers.get("set-cookie") ?? "").split(";")[0]!);
  }

  call<T>(method: string, path: string, body?: unknown): Promise<T> {
    return call<T>(method, path, { cookie: this.cookie }, body);
  }
}

/** A person in Neon: their id, an API token with read and write, and a client on it. */
export interface Person {
  id: string;
  email: string;
  token: string;
  client: NeonClient;
  /** A request to the REST API as them. */
  call<T>(method: string, path: string, body?: unknown): Promise<T>;
}

/** The server's first admin, who makes people and workspaces. */
export function admin(): Promise<Session> {
  return Session.signIn(ADMIN_EMAIL, ADMIN_PASSWORD);
}

/** A run's own suffix, so the specs running at once on one Neon keep apart. */
export function runId(): string {
  return randomBytes(3).toString("hex");
}

/** Makes a person, signs them in, and gives them an API token. */
export async function person(boss: Session, role: string, run: string): Promise<Person> {
  const email = `${role}-${run}@e2e.example`;
  await boss.call("POST", "/api/v1/admin/users", {
    email,
    password: PASSWORD,
    display_name: role,
  });
  const session = await Session.signIn(email, PASSWORD);
  const { token } = await session.call<{ token: string }>("POST", "/api/v1/account/tokens", {
    name: `e2e-${run}`,
    scopes: ["read", "write"],
  });
  const client = new NeonClient(NEON, nodeHttp, staticToken(token));
  const { identity } = await client.whoami();
  return {
    id: identity.id,
    email,
    token,
    client,
    call: (method, path, body) => call(method, path, { token }, body),
  };
}

/** A workspace the admin owns, which each of `people` joins as a member. */
export async function workspace(boss: Session, name: string, people: Person[]): Promise<string> {
  const { id } = await boss.call<{ id: string }>("POST", "/api/v1/workspaces", { name });
  for (const someone of people) {
    const link = await boss.call<{ token: string }>(
      "POST",
      `/api/v1/workspaces/${id}/invite-links`,
      { role: "member" },
    );
    const session = await Session.signIn(someone.email, PASSWORD);
    await session.call("POST", "/api/v1/workspace-invite-links/join", { token: link.token });
  }
  return id;
}

/** Takes a member out of a workspace, as its owner does. */
export async function removeMember(boss: Session, workspaceId: string, who: Person): Promise<void> {
  await boss.call("DELETE", `/api/v1/workspaces/${workspaceId}/members/${who.id}`);
}

/** The default teamspace's id. */
export async function general(who: Person, workspaceId: string): Promise<string> {
  const spaces = await who.client.teamspaces(workspaceId);
  return spaces.find((space) => space.name === "General")!.id;
}

/** An open teamspace `owner` makes and each of `members` joins. */
export async function teamspace(
  owner: Person,
  workspaceId: string,
  name: string,
  members: Person[],
): Promise<string> {
  const { id } = await owner.call<{ id: string }>(
    "POST",
    `/api/v1/workspaces/${workspaceId}/teamspaces`,
    { name, access: "open" },
  );
  for (const member of members)
    await member.call("POST", `/api/v1/workspaces/${workspaceId}/teamspaces/${id}/join`);
  return id;
}

/** Renames a teamspace, as its owner. */
export async function renameTeamspace(
  owner: Person,
  workspaceId: string,
  teamspaceId: string,
  name: string,
): Promise<void> {
  await owner.call("PATCH", `/api/v1/workspaces/${workspaceId}/teamspaces/${teamspaceId}`, {
    name,
  });
}

/** 1×1 PNG. */
export const PNG = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==",
  ),
  (c) => c.charCodeAt(0),
).buffer;

/** The text file the seed attaches to a page. */
export const SWATCHES = "teal #0d9488\namber #d97706\n";

/** Roadmap's text: a callout, a highlight and an embed of Handbook among its paragraphs. */
export const ROADMAP =
  "# Plan\n\nThe first goal is speed.\n\nThe second goal is calm.\n\n" +
  "> [!tip] Keep it calm\n> The callout's text.\n\nOne ==bright== word.\n\n![[Handbook]]\n";

/**
 * What a spec starts from, made by the teammate: in General, Handbook, and Roadmap, with an
 * image, Q1 under it and January under Q1; in the teamspace Design, Palette, with a text file.
 */
export interface Seed {
  run: string;
  workspace: string;
  workspaceName: string;
  general: string;
  design: string;
  bea: Person;
  mate: Person;
  pages: { handbook: string; roadmap: string; q1: string; january: string; palette: string };
  /** The paths their notes and files take, from the vault's root. */
  paths: {
    root: string;
    handbook: string;
    roadmap: string;
    q1: string;
    january: string;
    palette: string;
    image: string;
    file: string;
  };
  /** How many notes and attachments the first sync writes. */
  plan: { notes: number; attachments: number };
}

export async function seed(): Promise<Seed> {
  const run = runId();
  const boss = await admin();
  const bea = await person(boss, "bea", run);
  const mate = await person(boss, "mate", run);
  const workspaceName = `Acme ${run}`;
  const id = await workspace(boss, workspaceName, [bea, mate]);
  const generalId = await general(mate, id);
  const design = await teamspace(mate, id, "Design", [bea]);
  const api = mate.client;
  const handbook = (
    await api.createPage(
      id,
      { teamspace_id: generalId },
      { title: "Handbook", markdown: "How the team works.\n" },
    )
  ).id;
  const roadmap = (
    await api.createPage(id, { teamspace_id: generalId }, { title: "Roadmap", markdown: ROADMAP })
  ).id;
  const image = await api.uploadFile(roadmap, { name: "dot.png", bytes: PNG }, "image");
  await api.editMarkdown(roadmap, {
    operations: [{ op: "append", markdown: `![dot.png](${image.url})` }],
  });
  const q1 = (
    await api.createPage(id, { parent_id: roadmap }, { title: "Q1", markdown: "Quarter one.\n" })
  ).id;
  const january = (
    await api.createPage(id, { parent_id: q1 }, { title: "January", markdown: "Month one.\n" })
  ).id;
  const palette = (
    await api.createPage(
      id,
      { teamspace_id: design },
      { title: "Palette", markdown: "The colours we use.\n" },
    )
  ).id;
  const bytes = new TextEncoder().encode(SWATCHES);
  const file = await api.uploadFile(
    palette,
    { name: "swatches.txt", bytes: bytes.slice().buffer, contentType: "text/plain" },
    "file",
  );
  await api.editMarkdown(palette, {
    operations: [{ op: "append", markdown: `:::file [swatches.txt](${file.url})` }],
  });
  const root = `Neon/${workspaceName}`;
  return {
    run,
    workspace: id,
    workspaceName,
    general: generalId,
    design,
    bea,
    mate,
    pages: { handbook, roadmap, q1, january, palette },
    paths: {
      root,
      handbook: `${root}/General/Handbook.md`,
      roadmap: `${root}/General/Roadmap.md`,
      q1: `${root}/General/Roadmap/Q1.md`,
      january: `${root}/General/Roadmap/Q1/January.md`,
      palette: `${root}/Design/Palette.md`,
      image: `${root}/_attachments/dot.png`,
      file: `${root}/_attachments/swatches.txt`,
    },
    plan: { notes: 5, attachments: 2 },
  };
}

/** A page's markdown without its block ids. */
export async function text(who: Person, pageId: string): Promise<string> {
  return (await who.client.pageMarkdown(pageId)).markdown.replace(/^<!-- block \S+ -->\n?/gm, "");
}

/** Replaces text in a page, as a teammate's edit. */
export async function edit(
  who: Person,
  pageId: string,
  find: string,
  replace: string,
): Promise<void> {
  await who.client.editMarkdown(pageId, { operations: [{ op: "find_replace", find, replace }] });
}

/** The pages of a workspace Neon lists, the trashed ones too. */
export async function listing(who: Person, workspaceId: string): Promise<ListedPage[]> {
  return (await who.client.workspacePages(workspaceId)).pages;
}
