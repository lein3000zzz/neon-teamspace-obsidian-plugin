import { Notice, Platform, Plugin } from "obsidian";

import type { NeonClient } from "./api/client";
import { obsidianHttp } from "./api/request-url";
import { signIn, type Redirect } from "./auth/oauth";
import { randomToken } from "./auth/pkce";
import { ProtocolCallbacks, loopbackRedirect, type HttpServerModule } from "./auth/redirect";
import { IndexedDbBases } from "./obsidian/bases";
import { confirm } from "./obsidian/confirm";
import { PluginFolderFiles } from "./obsidian/state-files";
import { ObsidianLinks, ObsidianVault } from "./obsidian/vault";
import { NeonSettingTab } from "./settings-tab";
import { Connection } from "./connection";
import type { SignInMethod } from "./settings";
import { PluginStore } from "./store";
import { SyncEngine } from "./sync/engine";
import type { SyncMode } from "./sync/result";
import { StateStore } from "./sync/state";
import { planText, resultText } from "./sync/summary";

/** The `obsidian://` actions the browser comes back through after the consent page. */
const CALLBACK_ACTIONS = ["neon-teamspace/auth", "neon-teamspace"];

/** The desktop app's window, which Electron gives Node's `require`. */
interface NodeWindow {
  require(id: string): unknown;
}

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
  private readonly connection = new Connection(this.store, obsidianHttp);
  private tab: NeonSettingTab | null = null;
  private readonly callbacks = new ProtocolCallbacks(timers);
  /** The redirect a sign-in waits on, closed if the plugin unloads first. */
  private pending: Redirect | null = null;
  /** The sync engine, made once the settings are loaded. */
  engine: SyncEngine | null = null;
  private bases: IndexedDbBases | null = null;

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

    this.engine = this.makeEngine();
    const engine = this.engine;
    await engine.load();
    // After the layout is ready: the vault tells of every file as created while it loads.
    this.app.workspace.onLayoutReady(() => {
      this.registerEvent(
        this.app.vault.on("rename", (file, oldPath) => engine.noteRenamed(oldPath, file.path)),
      );
      this.registerEvent(this.app.vault.on("delete", (file) => engine.noteDeleted(file.path)));
      this.registerEvent(this.app.vault.on("create", (file) => engine.noteCreated(file.path)));
    });
    const modes: Array<[SyncMode, string, string]> = [
      ["sync", "sync", "Sync now"],
      ["pull", "pull", "Pull from Neon"],
      ["push", "push", "Push to Neon"],
    ];
    for (const [mode, id, name] of modes) {
      this.addCommand({
        id,
        name,
        callback: () => {
          void this.sync(mode);
        },
      });
    }
  }

  private makeEngine(): SyncEngine {
    const vault = new ObsidianVault(this.app);
    const folder = this.manifest.dir ?? `${this.app.vault.configDir}/plugins/${this.manifest.id}`;
    this.bases = new IndexedDbBases(`neon-teamspace-bases-${this.store.device.id}`);
    return new SyncEngine({
      api: () => this.client(),
      vault,
      links: new ObsidianLinks(this.app),
      states: new StateStore(
        new PluginFolderFiles(this.app.vault.adapter, `${folder}/sync`),
        this.store.device.id,
      ),
      bases: this.bases,
      settings: () => ({
        server: this.store.settings.serverUrl,
        root: this.store.settings.rootFolder,
        attachments: this.store.settings.attachmentsFolder,
        workspaces: this.store.settings.workspaces,
        syncs: this.store.device.syncs,
      }),
      lineBreaks: () => {
        const config = this.app.vault as unknown as { getConfig?: (key: string) => unknown };
        return config.getConfig?.("strictLineBreaks") === true ? "soft" : "hard";
      },
      claimRoot: () => this.store.claimRootFolder(vault),
      confirmFirstSync: (plan) => confirm(this.app, "First sync with Neon", planText(plan), "Sync"),
      timers,
    });
  }

  /** Syncs both ways, or one, and says what it did. */
  async sync(mode: SyncMode = "sync"): Promise<void> {
    if (this.engine === null) return;
    try {
      const result = await this.engine.sync(mode);
      new Notice(resultText(result));
    } catch (error) {
      new Notice(`Could not sync: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  override onunload(): void {
    this.engine?.stop();
    this.bases?.close();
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

  /** Whether this device holds a connection to the server. */
  connected(): boolean {
    return this.connection.connected();
  }

  /** A client of the server, or null when this device does not sync or is not connected. */
  client(): NeonClient | null {
    return this.connection.client();
  }

  async setServer(url: string): Promise<void> {
    if (url === this.store.settings.serverUrl) return;
    this.connection.reset();
    await this.store.setServer(url);
  }

  async setSignIn(method: SignInMethod): Promise<void> {
    this.connection.reset();
    this.store.settings.signIn = method;
    await this.saveSettings();
  }

  /** Keeps the API token pasted on this device, for this device alone. */
  setApiToken(token: string): void {
    this.store.setCredentials({ ...this.store.credentials, apiToken: token });
  }

  /** Makes this the device that syncs, or stops it. */
  setDeviceSyncs(syncs: boolean): void {
    this.store.setDeviceSyncs(syncs);
  }

  /** Chooses the root folder; what is wrong with the choice, or null. */
  setRootFolder(folder: string): Promise<string | null> {
    return this.store.setRootFolder(folder, new ObsidianVault(this.app));
  }

  /**
   * Connects the vault to its root folder, which must be empty the first time; says so when it
   * is not.
   */
  private async claimRootFolder(): Promise<boolean> {
    if (await this.store.claimRootFolder(new ObsidianVault(this.app))) return true;
    new Notice(
      `The folder ${this.store.settings.rootFolder} is not empty. Choose an empty or new folder for Neon.`,
    );
    return false;
  }

  /**
   * What a sync starts from: a client of the server, once this device syncs, is connected and
   * has its root folder; null otherwise, with a notice of what is missing.
   */
  async syncClient(): Promise<NeonClient | null> {
    const client = this.client();
    if (client === null) {
      new Notice("Connect this device to Neon first.");
      return null;
    }
    return (await this.claimRootFolder()) ? client : null;
  }

  private async redirect(): Promise<Redirect> {
    if (this.store.settings.returnRoute === "loopback" && Platform.isDesktopApp) {
      // The desktop app runs on Electron, whose window loads Node's modules; mobile has none.
      // The call reads window.require itself, for the lint to see what it loads and its guard.
      if (typeof (window as unknown as { require?: unknown }).require === "function") {
        const http = (window as unknown as NodeWindow).require("http") as HttpServerModule;
        return loopbackRedirect(http, timers);
      }
    }
    return this.callbacks.redirect();
  }

  /** Signs in through the browser, where the person chooses the workspaces. */
  async connect(): Promise<void> {
    if (!this.store.device.syncs) {
      new Notice("Turn on syncing for this device first.");
      return;
    }
    const oauth = this.connection.oauth();
    if (oauth === null) {
      new Notice("Enter your Neon server's address first.");
      return;
    }
    if (!(await this.claimRootFolder())) return;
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
    await this.connection.oauth()?.signOut();
    this.connection.reset();
    this.store.setCredentials({ ...this.store.credentials, oauth: null });
  }
}
