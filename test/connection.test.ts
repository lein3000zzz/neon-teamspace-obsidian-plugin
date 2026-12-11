import { describe, expect, it } from "vitest";

import { Connection } from "../src/connection";
import { PluginStore } from "../src/store";
import { fakeServer } from "./fixtures/server";
import { deviceStorage } from "./fixtures/storage";

const BASE = "https://neon.example.com";

const METADATA = {
  issuer: BASE,
  authorization_endpoint: `${BASE}/api/v1/oauth/authorize`,
  token_endpoint: `${BASE}/api/v1/oauth/token`,
  registration_endpoint: `${BASE}/api/v1/oauth/register`,
  code_challenge_methods_supported: ["S256"],
};

/** A syncing device signed in to BASE with tokens that expired. */
async function signedIn(): Promise<PluginStore> {
  const store = new PluginStore(deviceStorage({ data: null }), () => "laptop");
  await store.load();
  store.setDeviceSyncs(true);
  await store.setServer(BASE);
  await store.oauth.save({
    server: BASE,
    clientId: "client-1",
    tokens: { accessToken: "nwo_old", refreshToken: "nwr_old", expiresAt: 0, scope: "read write" },
  });
  return store;
}

describe("Connection", () => {
  it("refreshes once for every client it gives, so no refresh token is spent twice", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let issued = 0;
    const server = fakeServer(async (request) => {
      switch (request.path) {
        case "/.well-known/oauth-authorization-server":
          return { status: 200, json: METADATA };
        case "/api/v1/oauth/token":
          await gate;
          issued += 1;
          return {
            status: 200,
            json: {
              access_token: `nwo_${issued}`,
              refresh_token: `nwr_${issued}`,
              expires_in: 3600,
            },
          };
        default:
          return { status: 200, json: { workspaces: [] } };
      }
    });
    const store = await signedIn();
    const connection = new Connection(store, server.http, () => 1_000);
    const settingsTab = connection.client()!;
    const sync = connection.client()!;
    const asked = Promise.all([settingsTab.workspaces(), sync.workspaces()]);
    await new Promise((resolve) => setTimeout(resolve, 10));
    release();
    expect(await asked).toEqual([[], []]);
    expect(
      server.received.filter((request) => request.path === "/api/v1/oauth/token"),
    ).toHaveLength(1);
    expect(store.credentials.oauth?.tokens?.refreshToken).toBe("nwr_1");
    expect(connection.connected()).toBe(true);
    const sent = server.received.filter((request) => request.path === "/api/v1/workspaces");
    expect(sent.map((request) => request.headers.Authorization)).toEqual([
      "Bearer nwo_1",
      "Bearer nwo_1",
    ]);
  });

  it("gives a client of the API token in token mode, and none to a device that does not sync", async () => {
    const store = await signedIn();
    const server = fakeServer(() => ({ status: 200, json: { workspaces: [] } }));
    const connection = new Connection(store, server.http);
    store.settings.signIn = "token";
    expect(connection.connected()).toBe(false);
    store.setCredentials({ ...store.credentials, apiToken: "nw_token" });
    await connection.client()!.workspaces();
    expect(server.received[0]!.headers.Authorization).toBe("Bearer nw_token");
    store.setDeviceSyncs(false);
    expect(connection.client()).toBeNull();
  });
});
