/**
 * Where the plugin keeps its state. The settings every device of the vault shares are in
 * `data.json`, which a sync tool may carry between them. What belongs to this device alone is
 * in Obsidian's local storage for the vault, which stays on the device: whether it syncs, and
 * what it signs in with. Nothing here touches Obsidian; the plugin passes its storage in.
 */

import type { OAuthState, OAuthStore } from "./auth/oauth";
import {
  NO_CREDENTIALS,
  holdsCredentials,
  legacyCredentials,
  loadCredentials,
  loadDevice,
  loadSettings,
  type DeviceCredentials,
  type DeviceState,
  type NeonSettings,
} from "./settings";

/** The plugin's storage: its `data.json`, and the vault's local storage on this device. */
export interface PluginStorage {
  loadData(): Promise<unknown>;
  saveData(data: unknown): Promise<void>;
  loadLocal(key: string): unknown;
  saveLocal(key: string, value: unknown): void;
}

/** The key of this device's state in the vault's local storage. */
export const DEVICE_KEY = "neon-teamspace-device";
/** The key of this device's credentials in the vault's local storage. */
export const CREDENTIALS_KEY = "neon-teamspace-credentials";

export class PluginStore {
  /** The shared settings. The object stays the same when they are read again. */
  readonly settings: NeonSettings = loadSettings(null);
  device: DeviceState = { id: "", syncs: false };
  credentials: DeviceCredentials = NO_CREDENTIALS;

  constructor(
    private readonly storage: PluginStorage,
    private readonly newId: () => string,
  ) {}

  async load(): Promise<void> {
    const data = await this.storage.loadData();
    Object.assign(this.settings, loadSettings(data));
    this.device = loadDevice(this.storage.loadLocal(DEVICE_KEY), this.newId);
    this.storage.saveLocal(DEVICE_KEY, this.device);
    const saved = this.storage.loadLocal(CREDENTIALS_KEY);
    if (saved === null || saved === undefined) {
      // This device keeps credentials of its own from now on, starting with any an earlier
      // version kept for it in data.json.
      this.setCredentials(legacyCredentials(data, this.device));
    } else {
      this.credentials = loadCredentials(saved);
    }
    if (holdsCredentials(data)) await this.save();
  }

  /** Reads the shared settings again, after `data.json` changed on disk; this device's stay. */
  async reload(): Promise<void> {
    Object.assign(this.settings, loadSettings(await this.storage.loadData()));
  }

  /** Saves the shared settings, which hold no credentials. */
  async save(): Promise<void> {
    await this.storage.saveData({ ...this.settings });
  }

  setCredentials(credentials: DeviceCredentials): void {
    this.credentials = credentials;
    this.storage.saveLocal(CREDENTIALS_KEY, credentials);
  }

  setDeviceSyncs(syncs: boolean): void {
    this.device = { ...this.device, syncs };
    this.storage.saveLocal(DEVICE_KEY, this.device);
  }

  /** Points the vault at another server, whose workspaces are to be chosen again. */
  async setServer(url: string): Promise<void> {
    if (url === this.settings.serverUrl) return;
    this.settings.serverUrl = url;
    this.settings.workspaces = [];
    await this.save();
  }

  /** The OAuth connection, as the OAuth client reads and saves it: this device's alone. */
  readonly oauth: OAuthStore = {
    load: () => this.credentials.oauth,
    save: (state: OAuthState) => {
      this.setCredentials({ ...this.credentials, oauth: state });
      return Promise.resolve();
    },
  };
}
