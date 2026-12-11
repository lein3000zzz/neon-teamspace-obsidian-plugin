/** The plugin's tab in Obsidian's settings, drawn with Obsidian's API mocked. */

import { describe, expect, it, vi } from "vitest";

import { DEFAULT_SETTINGS } from "../../src/settings";
import { NeonSettingTab } from "../../src/settings-tab";
import type { FakeElement } from "../fixtures/dom";
import { Setting } from "../fixtures/obsidian";

vi.mock("obsidian", () => import("../fixtures/obsidian"));

/** The plugin as the tab reads it: a device that syncs, signing in with an API token. */
function plugin() {
  const store = {
    settings: { ...DEFAULT_SETTINGS, serverUrl: "https://neon.example.com", signIn: "token" },
    device: { id: "d", syncs: true },
    credentials: { oauth: null, apiToken: "" },
  };
  const client = {
    workspaces: () => Promise.resolve([{ id: "w1", name: "Acme" }]),
  };
  return {
    store,
    refreshed: 0,
    client: () => (store.credentials.apiToken === "" ? null : client),
    connected: () => store.credentials.apiToken !== "",
    setApiToken(token: string) {
      store.credentials = { ...store.credentials, apiToken: token };
    },
    saveSettings: () => Promise.resolve(),
    ui: { refresh: () => Promise.resolve() },
    engine: { knownWorkspaces: () => Promise.resolve([]) },
  };
}

describe("the settings tab", () => {
  it("lists the workspaces once an API token is pasted, without being opened again", async () => {
    const neon = plugin();
    const tab = new NeonSettingTab({ vault: { configDir: ".obsidian" } } as never, neon as never);
    tab.display();
    const container = tab.containerEl as unknown as FakeElement;
    expect(container.textContent).toContain("Connect to Neon to see the workspaces.");

    const token = Setting.made.find((setting) => setting.nameEl.textContent === "API token")!;
    token.texts[0]!.change("nw_token");

    await vi.waitFor(() => expect(container.textContent).toContain("Acme"));
    expect(container.textContent).not.toContain("Connect to Neon to see the workspaces.");
  });
});
