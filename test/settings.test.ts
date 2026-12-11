import { describe, expect, it } from "vitest";

import {
  DEFAULT_SETTINGS,
  NO_CREDENTIALS,
  checkFolderName,
  checkFolderPath,
  checkServerUrl,
  folderConnected,
  holdsCredentials,
  legacyCredentials,
  loadCredentials,
  workspaceRows,
  loadDevice,
  loadSettings,
  normaliseServerUrl,
} from "../src/settings";

describe("loadSettings", () => {
  it("gives the defaults for nothing saved", () => {
    expect(loadSettings(null)).toEqual(DEFAULT_SETTINGS);
    expect(loadSettings("junk")).toEqual(DEFAULT_SETTINGS);
    expect(DEFAULT_SETTINGS.attachmentsFolder).toBe("_attachments");
  });

  it("keeps what was saved, and drops what has the wrong type", () => {
    const settings = loadSettings({
      serverUrl: "https://neon.example.com",
      signIn: "token",
      apiToken: 42,
      returnRoute: "loopback",
      workspaces: ["w1", 2, "w2"],
      rootFolder: "Team",
      attachmentsFolder: "files",
      connectedFolder: "Team",
      connectedServer: "https://other.example.com",
      syncMark: "m1",
      unknown: true,
    });
    expect(settings).toEqual({
      ...DEFAULT_SETTINGS,
      serverUrl: "https://neon.example.com",
      signIn: "token",
      returnRoute: "loopback",
      workspaces: ["w1", "w2"],
      rootFolder: "Team",
      attachmentsFolder: "files",
      connectedFolder: "Team",
      connectedServer: "https://other.example.com",
      syncMark: "m1",
    });
  });

  it("takes a folder connected before servers were recorded as connected for the server saved", () => {
    const settings = loadSettings({
      serverUrl: "https://neon.example.com",
      connectedFolder: "Neon",
    });
    expect(settings.connectedServer).toBe("https://neon.example.com");
    expect(loadSettings({ serverUrl: "https://neon.example.com" }).connectedServer).toBeNull();
  });

  it("holds no credentials, which stay on each device", () => {
    const settings = loadSettings({ oauth: { server: "s" }, apiToken: "nw_secret" });
    expect(settings).toEqual(DEFAULT_SETTINGS);
    expect(Object.keys(settings)).not.toContain("oauth");
    expect(Object.keys(settings)).not.toContain("apiToken");
  });
});

describe("folderConnected", () => {
  const connected = {
    ...DEFAULT_SETTINGS,
    serverUrl: "https://neon.example.com",
    rootFolder: "Neon",
    connectedFolder: "Neon",
    connectedServer: "https://neon.example.com",
  };

  it("holds for the folder and the server it was connected with alone", () => {
    expect(folderConnected(connected)).toBe(true);
    expect(folderConnected({ ...connected, serverUrl: "https://other.example.com" })).toBe(false);
    expect(folderConnected({ ...connected, rootFolder: "Team" })).toBe(false);
    expect(folderConnected({ ...connected, connectedFolder: null })).toBe(false);
  });
});

describe("credentials", () => {
  const tokens = { accessToken: "a", refreshToken: "r", expiresAt: 1, scope: "read write" };

  it("load a connection's tokens only whole", () => {
    expect(loadCredentials(null)).toEqual(NO_CREDENTIALS);
    expect(
      loadCredentials({ oauth: { server: "s", clientId: "c", tokens }, apiToken: "nw_x" }),
    ).toEqual({ oauth: { server: "s", clientId: "c", tokens }, apiToken: "nw_x" });
    expect(
      loadCredentials({ oauth: { server: "s", clientId: 1, tokens: { accessToken: "a" } } }),
    ).toEqual({ oauth: { server: "s", clientId: null, tokens: null }, apiToken: "" });
  });

  it("are taken over from data.json only by the device that made them", () => {
    const data = { oauth: { server: "s", device: "d1", clientId: "c", tokens }, apiToken: "nw_x" };
    expect(legacyCredentials(data, { id: "d1", syncs: true })).toEqual({
      oauth: { server: "s", clientId: "c", tokens },
      apiToken: "nw_x",
    });
    expect(legacyCredentials(data, { id: "d2", syncs: false })).toEqual(NO_CREDENTIALS);
    expect(legacyCredentials(data, { id: "d1", syncs: false }).apiToken).toBe("");
    expect(holdsCredentials(data)).toBe(true);
    expect(holdsCredentials({ serverUrl: "x" })).toBe(false);
  });
});

describe("loadDevice", () => {
  it("keeps this device's id, or makes one, and does not sync until told to", () => {
    expect(loadDevice(null, () => "new")).toEqual({ id: "new", syncs: false });
    expect(loadDevice({ id: "kept", syncs: true }, () => "new")).toEqual({
      id: "kept",
      syncs: true,
    });
    expect(loadDevice({ id: "", syncs: "yes" }, () => "new")).toEqual({ id: "new", syncs: false });
  });
});

describe("checkServerUrl", () => {
  it("takes https, and http to this machine alone", () => {
    for (const url of [
      "https://neon.example.com",
      "https://neon.example.com/team/",
      "http://127.0.0.1:3080",
      "http://localhost:8080",
    ]) {
      expect(checkServerUrl(url)).toBeNull();
    }
  });

  it("says what is wrong with anything else", () => {
    expect(checkServerUrl("")).toMatch(/Enter the address/);
    expect(checkServerUrl("neon.example.com")).toMatch(/full address/);
    expect(checkServerUrl("http://neon.example.com")).toMatch(/https/);
    expect(checkServerUrl("https://user:pw@neon.example.com")).toMatch(/user name/);
    expect(checkServerUrl("https://neon.example.com/?x=1")).toMatch(/query/);
  });

  it("are kept without a trailing slash", () => {
    expect(normaliseServerUrl(" https://Neon.Example.com/team/ ")).toBe(
      "https://neon.example.com/team",
    );
    expect(normaliseServerUrl("https://neon.example.com/")).toBe("https://neon.example.com");
  });
});

describe("folders", () => {
  it("take a path in the vault that Obsidian shows", () => {
    expect(checkFolderPath("Neon", ".obsidian")).toBeNull();
    expect(checkFolderPath("/Work/Neon/", ".obsidian")).toBeNull();
    expect(checkFolderPath("", ".obsidian")).toMatch(/Choose a folder/);
    expect(checkFolderPath("a//b", ".obsidian")).toMatch(/empty/);
    expect(checkFolderPath("a/../b", ".obsidian")).toMatch(/\.\./);
    expect(checkFolderPath(".hidden", ".obsidian")).toMatch(/dot/);
    expect(checkFolderPath("a#b", ".obsidian")).toMatch(/cannot hold/);
    expect(checkFolderPath("config/Neon", "config")).toMatch(/settings folder/);
  });

  it("name the attachments folder with one name", () => {
    expect(checkFolderName("_attachments")).toBeNull();
    expect(checkFolderName(" ")).toMatch(/Name/);
    expect(checkFolderName("a/b")).toMatch(/slashes/);
    expect(checkFolderName("..")).toMatch(/dot/);
    expect(checkFolderName(".files")).toMatch(/dot/);
    expect(checkFolderName("a|b")).toMatch(/cannot hold/);
  });
});

describe("the settings' list of workspaces", () => {
  it("lists those reached, then those chosen and out of reach, by the name the sync knew", () => {
    const rows = workspaceRows(
      [{ id: "w1", name: "Acme" }],
      ["w1", "w2", "w3"],
      [{ id: "w2", name: "Gone" }],
    );
    expect(rows).toEqual([
      { id: "w1", name: "Acme", chosen: true, outOfReach: false },
      { id: "w2", name: "Gone (out of reach)", chosen: true, outOfReach: true },
      { id: "w3", name: "w3 (out of reach)", chosen: true, outOfReach: true },
    ]);
  });
});
