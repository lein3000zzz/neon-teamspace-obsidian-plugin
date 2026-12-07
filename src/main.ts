import { Notice, Platform, Plugin } from "obsidian";

import { NeonClient, staticToken, type Credentials } from "./api/client";
import { obsidianHttp } from "./api/request-url";
import { OAuthClient, signIn, type OAuthState, type OAuthStore, type Redirect } from "./auth/oauth";
import { randomToken } from "./auth/pkce";
import { ProtocolCallbacks, loopbackRedirect, type HttpServerModule } from "./auth/redirect";
import { ObsidianVault } from "./obsidian/vault";
import { NeonSettingTab } from "./settings-tab";
import {
  checkServerUrl,
  loadDevice,
  loadSettings,
  type DeviceState,
  type NeonSettings,
} from "./settings";
import { isEmptyFolder } from "./sync/vault";

/** The key of this device's state in the vault's local storage. */
const DEVICE_KEY = "neon-teamspace-device";

/** The `obsidian://` actions the browser comes back through after the consent page. */
const CALLBACK_ACTIONS = ["neon-teamspace/auth", "neon-teamspace"];

const timers = {
  setTimeout: (callback: () => void, ms: number): number => window.setTimeout(callback, ms),
  clearTimeout: (id: number): void => window.clearTimeout(id),
};

/** Neon Teamspace for Obsidian. */
export default class NeonTeamspacePlugin extends Plugin {
  declare settings: NeonSettings;
  device!: DeviceState;
  private readonly callbacks = new ProtocolCallbacks(timers);
  /** The redirect a sign-in waits on, closed if the plugin unloads first. */
  private pending: Redirect | null = null;

  override async onload(): Promise<void> {
    this.settings = loadSettings(await this.loadData());
    this.device = loadDevice(this.app.loadLocalStorage(DEVICE_KEY), () => randomToken(16));
    this.app.saveLocalStorage(DEVICE_KEY, this.device);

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

    this.addSettingTab(new NeonSettingTab(this.app, this));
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

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
  }

  /** The OAuth client for the server, with the tokens this device made, or null without a server. */
  private oauth(): OAuthClient | null {
    if (checkServerUrl(this.settings.serverUrl) !== null) return null;
    const store: OAuthStore = {
      load: () => {
        const saved = this.settings.oauth;
        return saved !== null && saved.device === this.device.id ? saved : null;
      },
      save: async (state: OAuthState) => {
        this.settings.oauth = { ...state, device: this.device.id };
        await this.saveSettings();
      },
    };
    return new OAuthClient(this.settings.serverUrl, obsidianHttp, store);
  }

  /** Whether this device holds a connection to the server. */
  connected(): boolean {
    if (this.settings.signIn === "token") return this.settings.apiToken !== "";
    return this.oauth()?.signedIn ?? false;
  }

  /** A client of the server, or null when this device does not sync or is not connected. */
  client(): NeonClient | null {
    if (!this.device.syncs || !this.connected()) return null;
    const credentials: Credentials | null =
      this.settings.signIn === "token" ? staticToken(this.settings.apiToken) : this.oauth();
    return credentials === null
      ? null
      : new NeonClient(this.settings.serverUrl, obsidianHttp, credentials);
  }

  async setServer(url: string): Promise<void> {
    if (url === this.settings.serverUrl) return;
    this.settings.serverUrl = url;
    this.settings.workspaces = [];
    await this.saveSettings();
  }

  /**
   * Makes this the device that syncs, or stops it. The first time, the folder must be empty, so
   * Neon's pages never mix with notes it does not know.
   */
  async setDeviceSyncs(syncs: boolean): Promise<void> {
    if (syncs && this.settings.connectedFolder !== this.settings.rootFolder) {
      if (!(await isEmptyFolder(new ObsidianVault(this.app), this.settings.rootFolder))) {
        new Notice(
          `The folder ${this.settings.rootFolder} is not empty. Choose an empty or new folder for Neon.`,
        );
        return;
      }
      this.settings.connectedFolder = this.settings.rootFolder;
      await this.saveSettings();
    }
    this.device = { ...this.device, syncs };
    this.app.saveLocalStorage(DEVICE_KEY, this.device);
  }

  private async redirect(): Promise<Redirect> {
    if (this.settings.returnRoute === "loopback" && Platform.isDesktopApp) {
      // The desktop app runs on Electron, whose window loads Node's modules; mobile has none.
      const load = (window as unknown as { require?: (id: string) => unknown }).require;
      if (load !== undefined) return loopbackRedirect(load("http") as HttpServerModule, timers);
    }
    return this.callbacks.redirect();
  }

  /** Signs in through the browser, where the person chooses the workspaces. */
  async connect(): Promise<void> {
    if (!this.device.syncs) {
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
    this.settings.oauth = null;
    await this.saveSettings();
  }
}
