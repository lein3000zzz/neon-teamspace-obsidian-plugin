import { describe, expect, it } from "vitest";

import type { OAuthState } from "../src/auth/oauth";
import { ServerField } from "../src/settings";
import { CREDENTIALS_KEY, DEVICE_KEY, PluginStore } from "../src/store";
import { deviceStorage, type SharedData } from "./fixtures/storage";
import { MemoryVault } from "./fixtures/vault";

const connection = (refreshToken: string): OAuthState => ({
  server: "https://neon.example.com",
  clientId: "client-1",
  tokens: { accessToken: "a", refreshToken, expiresAt: 1, scope: "read write" },
});

async function device(shared: SharedData, id: string): Promise<{ store: PluginStore }> {
  const storage = deviceStorage(shared);
  const store = new PluginStore(storage, () => id);
  await store.load();
  return { store };
}

describe("PluginStore", () => {
  it("never writes credentials into data.json", async () => {
    const shared: SharedData = { data: null };
    const storage = deviceStorage(shared);
    const store = new PluginStore(storage, () => "phone");
    await store.load();
    await store.oauth.save(connection("r1"));
    store.setCredentials({ ...store.credentials, apiToken: "nw_token" });
    store.settings.attachmentsFolder = "files";
    await store.save();
    expect(JSON.stringify(shared.data)).not.toMatch(/r1|nw_token/);
    expect(shared.data).not.toHaveProperty("oauth");
    expect(shared.data).not.toHaveProperty("apiToken");
    expect(storage.local.get(CREDENTIALS_KEY)).toEqual({
      oauth: connection("r1"),
      apiToken: "nw_token",
    });
  });

  it("keeps a device's tokens however another device saves the shared settings", async () => {
    const shared: SharedData = { data: null };
    const laptopStorage = deviceStorage(shared);
    const laptop = new PluginStore(laptopStorage, () => "laptop");
    await laptop.load();
    laptop.setDeviceSyncs(true);
    await laptop.oauth.save(connection("r1"));

    const { store: phone } = await device(shared, "phone");
    await laptop.oauth.save(connection("r2"));
    phone.settings.attachmentsFolder = "files";
    phone.settings.workspaces = ["w1"];
    await phone.save();
    expect(phone.oauth.load()).toBeNull();

    // The laptop hears of the change while it runs, and after it starts again.
    await laptop.reload();
    expect(laptop.settings.attachmentsFolder).toBe("files");
    expect(laptop.oauth.load()).toEqual(connection("r2"));
    const restarted = new PluginStore(laptopStorage, () => "unused");
    await restarted.load();
    expect(restarted.oauth.load()).toEqual(connection("r2"));
    expect(restarted.settings.workspaces).toEqual(["w1"]);
  });

  it("reads the shared settings again into the same object", async () => {
    const shared: SharedData = { data: null };
    const { store } = await device(shared, "laptop");
    const settings = store.settings;
    shared.data = { ...settings, rootFolder: "Team" };
    await store.reload();
    expect(store.settings).toBe(settings);
    expect(settings.rootFolder).toBe("Team");
  });

  it("takes over the credentials an earlier version kept in data.json, once", async () => {
    const legacy = { ...connection("r1"), device: "laptop" };
    const shared: SharedData = {
      data: { serverUrl: "https://neon.example.com", oauth: legacy, apiToken: "nw_old" },
    };
    const laptopStorage = deviceStorage(shared);
    laptopStorage.local.set(DEVICE_KEY, { id: "laptop", syncs: true });
    const laptop = new PluginStore(laptopStorage, () => "unused");
    await laptop.load();
    expect(laptop.credentials).toEqual({ oauth: connection("r1"), apiToken: "nw_old" });
    expect(shared.data).toEqual({ ...laptop.settings });
    expect(laptop.settings.serverUrl).toBe("https://neon.example.com");

    // Signed out since: the old copy is never taken over again.
    laptop.setCredentials({ oauth: null, apiToken: "" });
    shared.data = { ...laptop.settings, oauth: legacy };
    const again = new PluginStore(laptopStorage, () => "unused");
    await again.load();
    expect(again.oauth.load()).toBeNull();
  });

  it("gives another device nothing of a connection it did not make", async () => {
    const shared: SharedData = {
      data: { oauth: { ...connection("r1"), device: "laptop" }, apiToken: "nw_old" },
    };
    const { store: phone } = await device(shared, "phone");
    expect(phone.credentials).toEqual({ oauth: null, apiToken: "" });
  });
});

describe("the sync mark", () => {
  it("is shared through data.json, for another device to read", async () => {
    const shared: SharedData = { data: null };
    const { store: laptop } = await device(shared, "laptop");
    await laptop.setSyncMark("m1");
    const { store: phone } = await device(shared, "phone");
    expect(phone.settings.syncMark).toBe("m1");
  });
});

describe("the root folder", () => {
  it("can still be chosen after syncing is turned on, until it is connected", async () => {
    const { store } = await device({ data: null }, "laptop");
    const vault = new MemoryVault();
    store.setDeviceSyncs(true);
    expect(await store.setRootFolder("Team", vault)).toBeNull();
    expect(store.settings.rootFolder).toBe("Team");
    expect(store.settings.connectedFolder).toBeNull();
  });

  it("is connected only when it is empty, or new, and then stays", async () => {
    const { store } = await device({ data: null }, "laptop");
    const vault = new MemoryVault();
    await vault.write("Neon/Mine.md", "My own note.\n");
    expect(await store.claimRootFolder(vault)).toBe(false);
    expect(store.settings.connectedFolder).toBeNull();
    expect(await store.setRootFolder("Team", vault)).toBeNull();
    expect(await store.claimRootFolder(vault)).toBe(true);
    expect(store.settings.connectedFolder).toBe("Team");
    await vault.write("Team/Page.md", "From Neon.\n");
    expect(await store.claimRootFolder(vault)).toBe(true);
  });

  it("moves while the connected folder is still empty, and not once it holds pages", async () => {
    const { store } = await device({ data: null }, "laptop");
    const vault = new MemoryVault();
    expect(await store.claimRootFolder(vault)).toBe(true);
    expect(await store.setRootFolder("Team", vault)).toBeNull();
    expect(store.settings.connectedFolder).toBeNull();
    expect(await store.claimRootFolder(vault)).toBe(true);
    await vault.write("Team/Page.md", "From Neon.\n");
    expect(await store.setRootFolder("Other", vault)).toMatch(/another folder/);
    expect(store.settings.rootFolder).toBe("Team");
    expect(await store.setRootFolder("Team", vault)).toBeNull();
  });
});

describe("the root folder and the server", () => {
  it("is checked empty again for another server, and connected again for the first", async () => {
    const { store } = await device({ data: null }, "laptop");
    const vault = new MemoryVault();
    await store.setServer("https://neon.example.com");
    expect(await store.claimRootFolder(vault)).toBe(true);
    await vault.write("Neon/Page.md", "From the first server.\n");

    await store.setServer("https://other.example.com");
    expect(await store.claimRootFolder(vault)).toBe(false);
    expect(store.settings.connectedServer).toBe("https://neon.example.com");
    // Not connected for this server, so another folder may be chosen for it.
    expect(await store.setRootFolder("Other", vault)).toBeNull();
    expect(await store.setRootFolder("Neon", vault)).toBeNull();

    await store.setServer("https://neon.example.com");
    expect(await store.claimRootFolder(vault)).toBe(true);
  });
});

describe("the server field", () => {
  it("keeps the address when editing ends, so an edit undone keeps the workspaces", async () => {
    const { store } = await device({ data: null }, "laptop");
    await store.setServer("https://neon.example.com");
    store.settings.workspaces = ["w1"];
    const field = new ServerField((url) => store.setServer(url));
    expect(field.input("https://neon.example.co")).toBeNull();
    expect(field.input("https://neon.example.com")).toBeNull();
    expect(await field.commit(" https://neon.example.com/ ")).toBeNull();
    expect(store.settings.workspaces).toEqual(["w1"]);

    expect(field.input("http://neon.example.com")).toMatch(/https/);
    expect(await field.commit("http://neon.example.com")).toMatch(/https/);
    expect(store.settings.serverUrl).toBe("https://neon.example.com");

    expect(await field.commit("https://other.example.com")).toBeNull();
    expect(store.settings.serverUrl).toBe("https://other.example.com");
    expect(store.settings.workspaces).toEqual([]);
  });
});
