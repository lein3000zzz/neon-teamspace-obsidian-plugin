/**
 * The plugin's settings, as `data.json` keeps them, and the rules each one follows. Nothing here
 * touches Obsidian, so the rules are tested on their own.
 */

import type { OAuthState } from "./auth/oauth";

export type SignInMethod = "oauth" | "token";

/** How the browser comes back after the consent page: Obsidian's URI, or a loopback address. */
export type ReturnRoute = "uri" | "loopback";

/**
 * The settings every device of the vault shares, as `data.json` keeps them. What a device signs
 * in with is not among them: see `DeviceCredentials`.
 */
export interface NeonSettings {
  /** The server's address, such as `https://neon.example.com`. */
  serverUrl: string;
  signIn: SignInMethod;
  returnRoute: ReturnRoute;
  /** The ids of the workspaces to sync. */
  workspaces: string[];
  /** The vault folder Neon's workspaces go in; empty when it is first connected. */
  rootFolder: string;
  /** The name of the folder each workspace keeps its files in. */
  attachmentsFolder: string;
  /** The root folder this vault was connected with, once it was checked empty. */
  connectedFolder: string | null;
  /** The server it was connected for; another server's pages need an empty folder again. */
  connectedServer: string | null;
  /**
   * The mark the last sync of everything left, on whichever device: a device whose own last
   * mark is another knows the vault was synced elsewhere since, and takes it in afresh.
   */
  syncMark: string | null;
}

/**
 * What belongs to this device alone, kept in Obsidian's local storage for the vault rather
 * than in `data.json`, which other devices receive.
 */
export interface DeviceState {
  /** A random id for this device. */
  id: string;
  /** Whether this device syncs with Neon; only one should when another tool syncs the vault. */
  syncs: boolean;
}

/** This device's state from local storage, with a new id when it has none. */
export function loadDevice(value: unknown, newId: () => string): DeviceState {
  const saved = isRecord(value) ? value : {};
  return {
    id: typeof saved.id === "string" && saved.id !== "" ? saved.id : newId(),
    syncs: saved.syncs === true,
  };
}

export const DEFAULT_SETTINGS: NeonSettings = {
  serverUrl: "",
  signIn: "oauth",
  returnRoute: "uri",
  workspaces: [],
  rootFolder: "Neon",
  attachmentsFolder: "_attachments",
  connectedFolder: null,
  connectedServer: null,
  syncMark: null,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * What this device signs in with. It is kept in Obsidian's local storage for the vault, on this
 * device alone, never in `data.json`: a sync tool carries `data.json` to the vault's other
 * devices, and a refresh token works once, so a copy used there, or written back from there,
 * would make Neon revoke the connection. Each device that syncs connects on its own.
 */
export interface DeviceCredentials {
  /** The OAuth client and tokens, for `oauth`. */
  oauth: OAuthState | null;
  /** The API token pasted in, for `token`. */
  apiToken: string;
}

export const NO_CREDENTIALS: DeviceCredentials = { oauth: null, apiToken: "" };

function oauthState(value: unknown): OAuthState | null {
  if (!isRecord(value) || typeof value.server !== "string") return null;
  const tokens = value.tokens;
  const valid =
    isRecord(tokens) &&
    typeof tokens.accessToken === "string" &&
    typeof tokens.refreshToken === "string" &&
    typeof tokens.expiresAt === "number" &&
    typeof tokens.scope === "string";
  return {
    server: value.server,
    clientId: typeof value.clientId === "string" ? value.clientId : null,
    tokens: valid
      ? {
          accessToken: tokens.accessToken as string,
          refreshToken: tokens.refreshToken as string,
          expiresAt: tokens.expiresAt as number,
          scope: tokens.scope as string,
        }
      : null,
  };
}

/** This device's credentials from local storage: anything missing or of the wrong type is none. */
export function loadCredentials(value: unknown): DeviceCredentials {
  const saved = isRecord(value) ? value : {};
  return {
    oauth: oauthState(saved.oauth),
    apiToken: typeof saved.apiToken === "string" ? saved.apiToken : "",
  };
}

/**
 * The credentials an earlier version kept in `data.json` that this device takes over: the
 * OAuth connection it made, which names its id, and a pasted API token if it syncs.
 */
export function legacyCredentials(data: unknown, device: DeviceState): DeviceCredentials {
  const saved = isRecord(data) ? data : {};
  const oauth = isRecord(saved.oauth) && saved.oauth.device === device.id ? saved.oauth : null;
  return {
    oauth: oauthState(oauth),
    apiToken: device.syncs && typeof saved.apiToken === "string" ? saved.apiToken : "",
  };
}

/** Whether what `loadData` gave still holds credentials, which a save of the settings drops. */
export function holdsCredentials(data: unknown): boolean {
  return isRecord(data) && ("oauth" in data || "apiToken" in data);
}

/** The settings from what `loadData` gave: anything missing or of the wrong type is the default. */
export function loadSettings(data: unknown): NeonSettings {
  const saved = isRecord(data) ? data : {};
  const text = (key: keyof NeonSettings, fallback: string): string => {
    const value = saved[key];
    return typeof value === "string" ? value : fallback;
  };
  const serverUrl = text("serverUrl", DEFAULT_SETTINGS.serverUrl);
  const connectedFolder = typeof saved.connectedFolder === "string" ? saved.connectedFolder : null;
  return {
    serverUrl,
    signIn: saved.signIn === "token" ? "token" : "oauth",
    returnRoute: saved.returnRoute === "loopback" ? "loopback" : "uri",
    workspaces: Array.isArray(saved.workspaces)
      ? saved.workspaces.filter((id): id is string => typeof id === "string")
      : [],
    rootFolder: text("rootFolder", DEFAULT_SETTINGS.rootFolder),
    attachmentsFolder: text("attachmentsFolder", DEFAULT_SETTINGS.attachmentsFolder),
    connectedFolder,
    // A folder connected before the server was recorded was connected for the server saved.
    connectedServer:
      typeof saved.connectedServer === "string"
        ? saved.connectedServer
        : connectedFolder === null
          ? null
          : serverUrl,
    syncMark: typeof saved.syncMark === "string" ? saved.syncMark : null,
  };
}

/**
 * Whether the vault's root folder is connected: checked empty when it was connected, in this
 * folder and for this server. Pages of another server, or in another folder, need an empty
 * folder again, so they never mix with notes their server does not know.
 */
export function folderConnected(settings: NeonSettings): boolean {
  return (
    settings.connectedFolder === settings.rootFolder &&
    settings.connectedServer === settings.serverUrl
  );
}

/** What is wrong with a server address, or null. Tokens travel over https alone, or to this machine. */
export function checkServerUrl(value: string): string | null {
  const trimmed = value.trim();
  if (trimmed === "") return "Enter the address of your Neon Teamspace server.";
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return "Enter a full address, such as https://neon.example.com.";
  }
  if (url.username !== "" || url.password !== "")
    return "Leave the user name and password out of the address.";
  if (url.search !== "" || url.hash !== "")
    return "Leave the query and fragment out of the address.";
  const loopback = ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    return "Use https; plain http is only for a server on this machine.";
  }
  return null;
}

/** A server address as the plugin keeps it: no trailing slash. */
export function normaliseServerUrl(value: string): string {
  const url = new URL(value.trim());
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

/**
 * The server field. What is typed is checked as it is typed, and kept only when editing ends,
 * on leaving the field or pressing Enter: an address half typed, or a character typed and
 * deleted, never replaces the one saved, nor clears the workspaces chosen for it.
 */
export class ServerField {
  constructor(private readonly keep: (url: string) => Promise<void>) {}

  /** What is wrong with what is typed so far, or null; nothing is saved. */
  input(value: string): string | null {
    return value.trim() === "" ? null : checkServerUrl(value);
  }

  /** Keeps what was typed, when editing ends, if it is an address; what is wrong, or null. */
  async commit(value: string): Promise<string | null> {
    const problem = this.input(value);
    if (problem === null) await this.keep(value.trim() === "" ? "" : normaliseServerUrl(value));
    return problem;
  }
}

const RESERVED = /[\\:*?"<>|#^[\]]/;

/** What is wrong with a folder path in the vault, or null. */
export function checkFolderPath(value: string, configDir: string): string | null {
  const path = value.trim().replace(/^\/+|\/+$/g, "");
  if (path === "") return "Choose a folder; Neon's pages never go at the top of the vault.";
  const parts = path.split("/");
  if (parts.some((part) => part === "" || part === "." || part === "..")) {
    return "A folder name cannot be empty, . or ..";
  }
  if (parts.some((part) => part.startsWith(".")))
    return "Obsidian hides folders whose name starts with a dot.";
  if (parts.some((part) => RESERVED.test(part)))
    return 'A folder name cannot hold \\ : * ? " < > | # ^ [ or ].';
  if (parts[0] === configDir) return "The vault's settings folder cannot hold Neon's pages.";
  return null;
}

/** What is wrong with the attachments folder's name, or null. It is one name, not a path. */
export function checkFolderName(value: string): string | null {
  const name = value.trim();
  if (name === "") return "Name the attachments folder.";
  if (name.includes("/")) return "Give one folder name, without slashes.";
  if (name.startsWith(".")) return "Obsidian hides folders whose name starts with a dot.";
  if (RESERVED.test(name)) return 'A folder name cannot hold \\ : * ? " < > | # ^ [ or ].';
  return null;
}

/** A workspace in the settings' list: one the connection reaches, or one chosen it no longer does. */
export interface WorkspaceRow {
  id: string;
  name: string;
  chosen: boolean;
  /** Chosen, and no longer reached: its toggle only takes it off. */
  outOfReach: boolean;
}

/**
 * The settings' list of workspaces: those the connection reaches, then those chosen that it no
 * longer does, named as the last sync knew them, so they can be turned off.
 */
export function workspaceRows(
  reached: ReadonlyArray<{ id: string; name: string }>,
  chosen: readonly string[],
  known: ReadonlyArray<{ id: string; name: string }>,
): WorkspaceRow[] {
  const rows: WorkspaceRow[] = reached.map((workspace) => ({
    id: workspace.id,
    name: workspace.name,
    chosen: chosen.includes(workspace.id),
    outOfReach: false,
  }));
  for (const id of chosen) {
    if (reached.some((workspace) => workspace.id === id)) continue;
    const name = known.find((workspace) => workspace.id === id)?.name ?? id;
    rows.push({ id, name: `${name} (out of reach)`, chosen: true, outOfReach: true });
  }
  return rows;
}
