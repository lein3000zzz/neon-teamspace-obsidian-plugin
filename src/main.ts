import { Notice, Platform, Plugin } from "obsidian";

import { NeonClient, staticToken, type Credentials } from "./api/client";
import { obsidianHttp } from "./api/request-url";
import { OAuthClient, signIn, type Redirect } from "./auth/oauth";
import { randomToken } from "./auth/pkce";
import { ProtocolCallbacks, loopbackRedirect, type HttpServerModule } from "./auth/redirect";
import { ObsidianVault } from "./obsidian/vault";
import { NeonSettingTab } from "./settings-tab";
import { checkServerUrl } from "./settings";
import { PluginStore } from "./store";
import { isEmptyFolder } from "./sync/vault";

/** The `obsidian://` actions the browser comes back through after the consent page. */
const CALLBACK_ACTIONS = ["neon-teamspace/auth", "neon-teamspace"];

const timers = {
  setTimeout: (callback: () => void, ms: number): number => window.setTimeout(callback, ms),
  clearTimeout: (id: number): void => window.clearTimeout(id),
};

/** Neon Teamspace for Obsidian. */
export default class NeonTeamspacePlugin extends Plugin {
  readonly store = new PluginStore(
    {
      loadData: () => this.loadData() as Promise<unknown>,
      saveData: (data) => this.saveData(data),
      loadLocal: (key) => this.app.loadLocalStorage(key) as unknown,
      saveLocal: (key, value) => this.app.saveLocalStorage(key, value),
    },
    () => randomToken(16),
  );
  private tab: NeonSettingTab | null = null;
  private readonly callbacks = new ProtocolCallbacks(timers);
  /** The redirect a sign-in waits on, closed if the plugin unloads first. */
  private pending: Redirect | null = null;

  override async onload(): Promise<void> {
    await this.store.load();

    // Obsidian names the action after what follows `obsidian://`; both readings of
    // `obsidian://neon-teamspace/auth` reach the same handler, which answers only a sign-in
    // this plugin started.
    for (const action of CALLBACK_ACTIONS) {
      this.registerObsidianProtocolHandler(action, (params) => {
        const rest: Record<string, string> = { ...params };
        delete rest.action;
        if (!this.callbacks.deliver(rest)) {
          new Notice("No sign-in to Neon is waiting for this link.");
        }
      });
    }

    this.tab = new NeonSettingTab(this.app, this);
    this.addSettingTab(this.tab);
    this.addCommand({
      id: "connect",
      name: "Connect to Neon",
      callback: () => {
        void this.connect();
      },
    });
  }

  override onunload(): void {
    this.callbacks.cancelAll();
    this.pending?.close();
    this.pending = null;
  }

  /** Another device changed the shared settings, through a sync tool: read them again. */
  override async onExternalSettingsChange(): Promise<void> {
    await this.store.reload();
    this.tab?.refresh();
  }

  async saveSettings(): Promise<void> {
    await this.store.save();
  }

  /** The OAuth client for the server, with this device's tokens, or null without a server. */
  private oauth(): OAuthClient | null {
    const server = this.store.settings.serverUrl;
    if (checkServerUrl(server) !== null) return null;
    return new OAuthClient(server, obsidianHttp, this.store.oauth);
  }

  /** Whether this device holds a connection to the server. */
  connected(): boolean {
    if (this.store.settings.signIn === "token") return this.store.credentials.apiToken !== "";
    return this.oauth()?.signedIn ?? false;
  }

  /** A client of the server, or null when this device does not sync or is not connected. */
  client(): NeonClient | null {
    const { settings, credentials, device } = this.store;
    if (!device.syncs || !this.connected()) return null;
    const signIn: Credentials | null =
      settings.signIn === "token" ? staticToken(credentials.apiToken) : this.oauth();
    return signIn === null ? null : new NeonClient(settings.serverUrl, obsidianHttp, signIn);
  }

  async setServer(url: string): Promise<void> {
    await this.store.setServer(url);
  }

  /** Keeps the API token pasted on this device, for this device alone. */
  setApiToken(token: string): void {
    this.store.setCredentials({ ...this.store.credentials, apiToken: token });
  }

  /**
   * Makes this the device that syncs, or stops it. The first time, the folder must be empty, so
   * Neon's pages never mix with notes it does not know.
   */
  async setDeviceSyncs(syncs: boolean): Promise<void> {
    const settings = this.store.settings;
    if (syncs && settings.connectedFolder !== settings.rootFolder) {
      if (!(await isEmptyFolder(new ObsidianVault(this.app), settings.rootFolder))) {
        new Notice(
          `The folder ${settings.rootFolder} is not empty. Choose an empty or new folder for Neon.`,
        );
        return;
      }
      settings.connectedFolder = settings.rootFolder;
      await this.saveSettings();
    }
    this.store.setDeviceSyncs(syncs);
  }

  private async redirect(): Promise<Redirect> {
    if (this.store.settings.returnRoute === "loopback" && Platform.isDesktopApp) {
      // The desktop app runs on Electron, whose window loads Node's modules; mobile has none.
      const load = (window as unknown as { require?: (id: string) => unknown }).require;
      if (load !== undefined) return loopbackRedirect(load("http") as HttpServerModule, timers);
    }
    return this.callbacks.redirect();
  }

  /** Signs in through the browser, where the person chooses the workspaces. */
  async connect(): Promise<void> {
    if (!this.store.device.syncs) {
      new Notice("Turn on syncing for this device first.");
      return;
    }
    const oauth = this.oauth();
    if (oauth === null) {
      new Notice("Enter your Neon server's address first.");
      return;
    }
    try {
      // A sign-in started again replaces the one before, whose loopback server stops.
      this.pending?.close();
      const redirect = await this.redirect();
      this.pending = redirect;
      try {
        await signIn(oauth, redirect, (url) => window.open(url));
      } finally {
        if (this.pending === redirect) this.pending = null;
      }
      new Notice("Connected to Neon.");
    } catch (error) {
      new Notice(
        `Could not connect to Neon: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  async disconnect(): Promise<void> {
    await this.oauth()?.signOut();
    this.store.setCredentials({ ...this.store.credentials, oauth: null });
  }
}
