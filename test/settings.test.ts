import { describe, expect, it } from "vitest";

import {
  DEFAULT_SETTINGS,
  checkFolderName,
  checkFolderPath,
  checkServerUrl,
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
    });
  });

  it("keeps a connection only with the device that made it, and tokens only whole", () => {
    const tokens = { accessToken: "a", refreshToken: "r", expiresAt: 1, scope: "read write" };
    expect(loadSettings({ oauth: { server: "s", clientId: "c", tokens } }).oauth).toBeNull();
    expect(
      loadSettings({ oauth: { server: "s", device: "d", clientId: "c", tokens } }).oauth,
    ).toEqual({
      server: "s",
      device: "d",
      clientId: "c",
      tokens,
    });
    expect(
      loadSettings({
        oauth: { server: "s", device: "d", clientId: 1, tokens: { accessToken: "a" } },
      }).oauth,
    ).toEqual({ server: "s", device: "d", clientId: null, tokens: null });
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
