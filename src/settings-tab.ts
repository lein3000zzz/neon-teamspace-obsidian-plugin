import { Platform, PluginSettingTab, Setting, debounce, type App } from "obsidian";

import type NeonTeamspacePlugin from "./main";
import { ServerField, checkFolderName, checkFolderPath, workspaceRows } from "./settings";

/** The plugin's tab in Obsidian's settings. */
export class NeonSettingTab extends PluginSettingTab {
  constructor(
    app: App,
    private readonly plugin: NeonTeamspacePlugin,
  ) {
    super(app, plugin);
  }

  /** Whether the tab is open, to draw it again when the settings change on disk. */
  private shown = false;
  /** The list of workspaces, drawn again once a token pasted connects the device. */
  private list: HTMLElement | null = null;
  /** Draws the list of workspaces again, once the person stops typing a token. */
  private readonly relist = debounce(
    () => {
      const list = this.list;
      if (list === null || !this.shown) return;
      list.empty();
      void this.workspaces(list);
      void this.plugin.ui?.refresh();
    },
    600,
    true,
  );

  /** Draws the tab again if it is open. */
  refresh(): void {
    if (this.shown) this.display();
  }

  override hide(): void {
    this.shown = false;
    super.hide();
  }

  display(): void {
    this.shown = true;
    const { containerEl } = this;
    containerEl.empty();
    const plugin = this.plugin;
    const settings = plugin.store.settings;

    const problem = (setting: Setting, message: string | null, description: string): void => {
      setting.setDesc(message ?? description);
      setting.descEl.toggleClass("neon-teamspace-problem", message !== null);
    };

    const serverHelp = "The address of your Neon Teamspace server.";
    const server = new Setting(containerEl).setName("Server").setDesc(serverHelp);
    const serverField = new ServerField((url) => plugin.setServer(url));
    server.addText((text) => {
      text
        .setPlaceholder("https://neon.example.com")
        .setValue(settings.serverUrl)
        .onChange((value) => {
          problem(server, serverField.input(value), serverHelp);
        });
      // Kept when editing ends: on leaving the field, or Enter.
      text.inputEl.addEventListener("change", () => {
        const before = settings.serverUrl;
        void serverField.commit(text.getValue()).then((message) => {
          problem(server, message, serverHelp);
          if (settings.serverUrl !== before) this.display();
        });
      });
    });

    new Setting(containerEl).setName("Folders").setHeading();
    const rootHelp =
      "The folder Neon's workspaces go in. It must be empty, or new, when this vault first connects.";
    const root = new Setting(containerEl).setName("Folder").setDesc(rootHelp);
    root.addText((text) =>
      text.setValue(settings.rootFolder).onChange(async (value) => {
        const invalid = checkFolderPath(value, this.app.vault.configDir);
        const message =
          invalid ?? (await plugin.setRootFolder(value.trim().replace(/^\/+|\/+$/g, "")));
        problem(root, message, rootHelp);
      }),
    );
    const attachmentsHelp = "The folder in each workspace that holds its files.";
    const attachments = new Setting(containerEl)
      .setName("Attachments folder")
      .setDesc(attachmentsHelp);
    attachments.addText((text) =>
      text.setValue(settings.attachmentsFolder).onChange(async (value) => {
        const message = checkFolderName(value);
        problem(attachments, message, attachmentsHelp);
        if (message !== null) return;
        settings.attachmentsFolder = value.trim();
        await plugin.saveSettings();
      }),
    );

    new Setting(containerEl).setName("Sign-in").setHeading();
    const deviceHelp =
      "Turn this on for one device only when another tool, such as Obsidian Sync or iCloud, already syncs this vault.";
    new Setting(containerEl)
      .setName("This device syncs with Neon")
      .setDesc(deviceHelp)
      .addToggle((toggle) =>
        toggle.setValue(plugin.store.device.syncs).onChange((value) => {
          plugin.setDeviceSyncs(value);
          this.display();
        }),
      );

    new Setting(containerEl)
      .setName("Sign in with")
      .setDesc(
        "Your Neon account, through the browser, or an API token made under Account, API tokens.",
      )
      .addDropdown((dropdown) =>
        dropdown
          .addOption("oauth", "Neon account")
          .addOption("token", "API token")
          .setValue(settings.signIn)
          .onChange(async (value) => {
            await plugin.setSignIn(value === "token" ? "token" : "oauth");
            this.display();
          }),
      );

    if (settings.signIn === "oauth") {
      const connected = plugin.connected();
      const connection = new Setting(containerEl)
        .setName("Connection")
        .setDesc(
          connected
            ? "Connected. Change access to add or remove workspaces on Neon's consent page."
            : "Connect to choose the workspaces this vault may read and write.",
        );
      connection.addButton((button) =>
        button
          .setButtonText(connected ? "Change access" : "Connect")
          .setCta()
          .setDisabled(!plugin.store.device.syncs || settings.serverUrl === "")
          .onClick(async () => {
            await plugin.connect();
            this.display();
          }),
      );
      if (connected) {
        connection.addButton((button) =>
          button.setButtonText("Disconnect").onClick(async () => {
            await plugin.disconnect();
            this.display();
          }),
        );
      }
      if (Platform.isDesktopApp) {
        new Setting(containerEl)
          .setName("Come back from the browser through")
          .setDesc(
            "Obsidian's own link works on most systems; on Linux, where it may open a second Obsidian, use this computer's loopback address.",
          )
          .addDropdown((dropdown) =>
            dropdown
              .addOption("uri", "Obsidian link")
              .addOption("loopback", "Loopback address")
              .setValue(settings.returnRoute)
              .onChange(async (value) => {
                settings.returnRoute = value === "loopback" ? "loopback" : "uri";
                await plugin.saveSettings();
              }),
          );
      }
    } else {
      new Setting(containerEl)
        .setName("API token")
        .setDesc(
          "A token with read and write, for the whole server or for one workspace. It stays on this device.",
        )
        .addText((text) => {
          text.inputEl.type = "password";
          text
            .setPlaceholder("nw_…")
            .setValue(plugin.store.credentials.apiToken)
            .onChange((value) => {
              plugin.setApiToken(value.trim());
              // The device may be connected now: the workspaces it reaches are listed.
              this.relist();
            });
        });
    }

    new Setting(containerEl).setName("Workspaces").setHeading();
    const list = containerEl.createDiv();
    this.list = list;
    void this.workspaces(list);
  }

  /** The workspaces the connection reaches, each with a toggle. */
  private async workspaces(list: HTMLElement): Promise<void> {
    const plugin = this.plugin;
    const client = plugin.client();
    if (client === null) {
      list.createEl("p", {
        text: plugin.store.device.syncs
          ? "Connect to Neon to see the workspaces."
          : "Turn on syncing for this device to connect.",
        cls: "setting-item-description",
      });
      return;
    }
    const waiting = list.createEl("p", { text: "Loading…", cls: "setting-item-description" });
    try {
      const workspaces = await client.workspaces();
      waiting.remove();
      if (workspaces.length === 0) {
        list.createEl("p", {
          text: "The connection reaches no workspace.",
          cls: "setting-item-description",
        });
      }
      const known = (await plugin.engine?.knownWorkspaces()) ?? [];
      for (const row of workspaceRows(workspaces, plugin.store.settings.workspaces, known)) {
        const setting = new Setting(list).setName(row.name);
        if (row.outOfReach)
          setting.setDesc(
            "Neon no longer lets this connection reach it. Turn it off to stop syncing it.",
          );
        setting.addToggle((toggle) =>
          toggle.setValue(row.chosen).onChange(async (value) => {
            const chosen = new Set(plugin.store.settings.workspaces);
            if (value) chosen.add(row.id);
            else chosen.delete(row.id);
            plugin.store.settings.workspaces = [...chosen];
            await plugin.saveSettings();
            // One out of reach, once off, is gone from the list.
            if (row.outOfReach && !value) this.display();
          }),
        );
      }
    } catch (error) {
      waiting.setText(
        `Could not list the workspaces: ${error instanceof Error ? error.message : String(error)}`,
      );
      waiting.addClass("neon-teamspace-problem");
    }
  }
}
