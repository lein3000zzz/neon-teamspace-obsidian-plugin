import { Notice, Platform, Plugin, TFolder, addIcon, debounce, type TAbstractFile } from "obsidian";

import type { NeonClient } from "./api/client";
import { obsidianHttp } from "./api/request-url";
import { signIn, type Redirect } from "./auth/oauth";
import { randomToken } from "./auth/pkce";
import { ProtocolCallbacks, loopbackRedirect, type HttpServerModule } from "./auth/redirect";
import { IndexedDbBases } from "./obsidian/bases";
import { SavingMarks } from "./obsidian/saving";
import { PluginFolderFiles } from "./obsidian/state-files";
import { ObsidianLinks, ObsidianVault } from "./obsidian/vault";
import { NeonSettingTab } from "./settings-tab";
import { Connection } from "./connection";
import type { SignInMethod } from "./settings";
import { PluginStore } from "./store";
import { SyncEngine } from "./sync/engine";
import { within } from "./sync/paths";
import type { SyncMode } from "./sync/result";
import { StateStore } from "./sync/state";
import { SyncController } from "./ui/controller";
import { confirmFirstSync } from "./ui/first-sync";
import { NEON_ICON, NEON_ICON_SVG } from "./ui/icon";
import { menuScope } from "./ui/model";
import { NeonPanelView, PANEL_VIEW } from "./ui/panel";
import { renderStatusBar, type PanelActions } from "./ui/render";

/** The `obsidian://` actions the browser comes back through after the consent page. */
const CALLBACK_ACTIONS = ["neon-teamspace/auth", "neon-teamspace"];

/** The largest attachment a phone uploads or downloads: Neon's own default limit. */
const MOBILE_FILE_LIMIT = 50 * 1024 * 1024;
/** The largest a desktop does, above any limit Neon is likely to have. */
const DESKTOP_FILE_LIMIT = 1024 * 1024 * 1024;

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
  /** Obsidian's marks on the files it writes, as the sync heeds them. */
  private marks: SavingMarks | null = null;
  /** What the panel and the status bar show, and the syncs they run. */
  ui: SyncController | null = null;

  override async onload(): Promise<void> {
    await this.store.load();
    addIcon(NEON_ICON, NEON_ICON_SVG);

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
    const ui = new SyncController(engine, {
      notify: (message) => new Notice(message),
      now: Date.now,
    });
    this.ui = ui;

    this.registerView(PANEL_VIEW, (leaf) => new NeonPanelView(leaf, ui, this.panelActions()));
    this.addRibbonIcon(NEON_ICON, "Open Neon panel", () => {
      void this.openPanel();
    });
    const status = this.addStatusBarItem();
    status.addClass("mod-clickable");
    status.setAttr("role", "button");
    status.setAttr("tabindex", "0");
    const drawStatus = (): void => renderStatusBar(status, ui.state, Date.now());
    this.register(ui.subscribe(drawStatus));
    status.addEventListener("click", () => {
      void this.openPanel();
    });
    status.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      void this.openPanel();
    });
    drawStatus();
    void ui.refresh(false);

    // The vault's changes, looked at again once it has been still for two seconds, while a
    // panel is open: Obsidian saves a note every few seconds as the person types.
    const look = debounce(() => void ui.look(), 2000, true);
    this.register(() => look.cancel());
    const changed = (...paths: string[]): void => {
      const root = this.store.settings.rootFolder;
      if (paths.some((path) => within(path, root)) && ui.vaultChanged()) look();
    };
    // A panel behind another tab looks at the vault once it is shown.
    this.registerEvent(this.app.workspace.on("layout-change", () => ui.revealed()));
    this.registerEvent(this.app.workspace.on("active-leaf-change", () => ui.revealed()));

    // After the layout is ready: the vault tells of every file as created while it loads.
    this.app.workspace.onLayoutReady(() => {
      this.registerEvent(
        this.app.vault.on("rename", (file, oldPath) => {
          engine.noteRenamed(oldPath, file.path);
          changed(oldPath, file.path);
        }),
      );
      this.registerEvent(
        this.app.vault.on("delete", (file) => {
          engine.noteDeleted(file.path);
          changed(file.path);
        }),
      );
      this.registerEvent(
        this.app.vault.on("create", (file) => {
          engine.noteCreated(file.path);
          changed(file.path);
        }),
      );
      this.registerEvent(this.app.vault.on("modify", (file) => changed(file.path)));
      this.marks?.watch((ref) => this.registerEvent(ref));
    });

    this.registerEvent(
      this.app.workspace.on("file-menu", (menu, file) => {
        const scope = this.menuScope([file]);
        if (scope === null) return;
        menu.addItem((item) =>
          item
            .setTitle("Sync this only")
            .setIcon(NEON_ICON)
            .setSection("action")
            .onClick(() => {
              void this.sync("sync", scope);
            }),
        );
      }),
    );
    this.registerEvent(
      this.app.workspace.on("files-menu", (menu, files) => {
        const scope = this.menuScope(files);
        if (scope === null) return;
        menu.addItem((item) =>
          item
            .setTitle("Sync these only")
            .setIcon(NEON_ICON)
            .setSection("action")
            .onClick(() => {
              void this.sync("sync", scope);
            }),
        );
      }),
    );

    const modes: Array<[SyncMode, string, string]> = [
      ["sync", "sync", "Sync now"],
      ["pull", "pull", "Pull"],
      ["push", "push", "Push"],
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
    this.addCommand({
      id: "open-panel",
      name: "Open panel",
      callback: () => {
        void this.openPanel();
      },
    });
    this.addCommand({
      id: "sync-current-note",
      name: "Sync the current note only",
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        const scope = file === null ? null : this.menuScope([file]);
        if (scope === null) return false;
        if (!checking) void this.sync("sync", scope);
        return true;
      },
    });
  }

  /** What "Sync this only" syncs for files and folders, or null when none is Neon's. */
  private menuScope(files: readonly TAbstractFile[]): string[] | null {
    if (!this.store.device.syncs) return null;
    return menuScope(
      files.map((file) => ({ path: file.path, folder: file instanceof TFolder })),
      this.store.settings.rootFolder,
    );
  }

  /** Opens the Neon panel in the right sidebar, or shows it, and checks Neon for changes. */
  async openPanel(): Promise<void> {
    await this.app.workspace.ensureSideLeaf(PANEL_VIEW, "right", { active: true, reveal: true });
    // The person opened it: a look at Neon's changes is theirs to see.
    if (this.ui !== null && this.ui.state.blocker === null && !this.ui.state.checking)
      void this.ui.check();
  }

  /** What the panel's controls do in Obsidian. */
  private panelActions(): PanelActions {
    return {
      sync: (mode) => void this.sync(mode),
      connect: () => void this.connect(),
      syncOnly: (paths) => void this.sync("sync", paths),
      check: () => void this.ui?.check(),
      open: (path, newLeaf) => {
        const file = this.app.vault.getFileByPath(path);
        if (file !== null) void this.app.workspace.getLeaf(newLeaf).openFile(file);
      },
      openUrl: (url) => {
        window.open(url);
      },
      pageUrl: (workspaceId, pageId, at) => this.engine?.pageUrl(workspaceId, pageId, at) ?? null,
      exists: (path) => this.app.vault.getAbstractFileByPath(path) !== null,
      resolve: (item, choice) => void this.ui?.resolve(item, choice),
      dismiss: (id) => void this.ui?.dismiss(id),
      acceptStale: (id) => void this.ui?.acceptStale(id),
    };
  }

  private makeEngine(): SyncEngine {
    this.marks = new SavingMarks(this.app.vault, timers);
    const vault = new ObsidianVault(this.app, this.marks);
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
        // A phone holds each attachment whole in memory: Neon's own default limit, and none of
        // unknown size.
        maxFileBytes: Platform.isMobile ? MOBILE_FILE_LIMIT : DESKTOP_FILE_LIMIT,
        strictFileSizes: Platform.isMobile,
        signIn: this.store.settings.signIn,
        // Signed in once, and the tokens gone: Neon refused to refresh them.
        signedOut:
          this.store.settings.signIn === "oauth" &&
          this.store.credentials.oauth?.clientId != null &&
          this.store.credentials.oauth.tokens === null,
      }),
      lineBreaks: () => {
        const config = this.app.vault as unknown as { getConfig?: (key: string) => unknown };
        return config.getConfig?.("strictLineBreaks") === true ? "soft" : "hard";
      },
      claimRoot: () => this.store.claimRootFolder(vault),
      confirmFirstSync: (plan) => confirmFirstSync(this.app, plan),
      onProgress: (progress) => this.ui?.progress(progress),
      // As Obsidian starts, a note's editor it reopens is empty a moment before it shows the
      // note; once the layout is ready, each editor shown has its note.
      vaultReady: () =>
        new Promise((resolve) => {
          this.app.workspace.onLayoutReady(resolve);
        }),
      timers,
      mark: {
        read: () => this.store.settings.syncMark,
        write: (mark) => this.store.setSyncMark(mark),
      },
    });
  }

  /** Syncs both ways, or one, everything or the notes and folders in `scope`, and says what it did. */
  async sync(mode: SyncMode = "sync", scope: readonly string[] | null = null): Promise<void> {
    await this.ui?.sync(mode, scope);
  }

  override onunload(): void {
    this.engine?.stop();
    this.marks?.stop();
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
    void this.ui?.refresh();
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
    void this.ui?.refresh();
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
      void this.ui?.refresh();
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
    void this.ui?.refresh();
  }
}
