/**
 * This device's connection to its server. The plugin holds one OAuth client for it, so every
 * request, from the settings tab and the sync alike, shares one refresh, which runs one at a
 * time: two refreshes of the same token would make Neon revoke the connection. Nothing here
 * touches Obsidian; the plugin passes its HTTP function in.
 */

import { NeonClient, staticToken, type Credentials } from "./api/client";
import type { Http } from "./api/http";
import { OAuthClient } from "./auth/oauth";
import { checkServerUrl } from "./settings";
import type { PluginStore } from "./store";

export class Connection {
  private cached: { server: string; client: OAuthClient } | null = null;

  constructor(
    private readonly store: PluginStore,
    private readonly http: Http,
    private readonly now: () => number = Date.now,
  ) {}

  /** The OAuth client of the server, the same for every caller, or null without a server. */
  oauth(): OAuthClient | null {
    const server = this.store.settings.serverUrl;
    if (checkServerUrl(server) !== null) return null;
    if (this.cached?.server !== server) {
      this.cached = {
        server,
        client: new OAuthClient(server, this.http, this.store.oauth, this.now),
      };
    }
    return this.cached.client;
  }

  /** Forgets the OAuth client: after disconnecting, or when the server or sign-in changes. */
  reset(): void {
    this.cached = null;
  }

  /** Whether this device holds a connection to the server. */
  connected(): boolean {
    const { settings, credentials } = this.store;
    if (settings.signIn === "token") return credentials.apiToken !== "";
    return this.oauth()?.signedIn ?? false;
  }

  /** A client of the server, or null when this device does not sync or is not connected. */
  client(): NeonClient | null {
    const { settings, credentials, device } = this.store;
    if (!device.syncs || !this.connected()) return null;
    const signIn: Credentials | null =
      settings.signIn === "token" ? staticToken(credentials.apiToken) : this.oauth();
    return signIn === null ? null : new NeonClient(settings.serverUrl, this.http, signIn, this.now);
  }
}
