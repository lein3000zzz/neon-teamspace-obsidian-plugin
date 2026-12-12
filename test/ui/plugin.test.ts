/**
 * The plugin as Obsidian loads it, over a mocked app: what it adds to the workspace, and that
 * loading it syncs nothing, asks the network nothing and starts no timer.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { FakeElement } from "../fixtures/dom";
import { fakeRanges, FakeIndexedDb } from "../fixtures/idb";
import * as obsidian from "../fixtures/obsidian";

vi.mock("obsidian", () => import("../fixtures/obsidian"));

const { default: NeonTeamspacePlugin } = await import("../../src/main");
const { NEON_ICON, NEON_ICON_SVG } = await import("../../src/ui/icon");
const { PANEL_VIEW } = await import("../../src/ui/panel");

type Handler = (...args: unknown[]) => unknown;

/** The app, its layout ready from the start unless `ready` is false: then once `layoutReady()`. */
function fakeApp(ready = true) {
  const handlers = new Map<string, Handler[]>();
  const on = (name: string, handler: Handler) => {
    handlers.set(name, [...(handlers.get(name) ?? []), handler]);
    return { name };
  };
  const local = new Map<string, unknown>();
  const leaf = { view: null };
  let waiting: Array<() => void> | null = ready ? null : [];
  const layoutReady = (): void => {
    const callbacks = waiting ?? [];
    waiting = null;
    for (const callback of callbacks) callback();
  };
  const workspace = {
    onLayoutReady: (callback: () => void) => {
      if (waiting === null) callback();
      else waiting.push(callback);
    },
    on,
    ensureSideLeaf: vi.fn(() => Promise.resolve(leaf)),
    getActiveFile: vi.fn((): obsidian.TFile | null => null),
    getLeavesOfType: () => [],
  };
  const app = {
    vault: {
      configDir: ".obsidian",
      adapter: {
        exists: () => Promise.resolve(false),
        read: () => Promise.reject(new Error("No file.")),
        write: () => Promise.resolve(),
        mkdir: () => Promise.resolve(),
      },
      on,
      getMarkdownFiles: () => [],
      getFileByPath: () => null,
      getFolderByPath: () => null,
      getAbstractFileByPath: () => null,
      getConfig: () => false,
    },
    workspace,
    metadataCache: {},
    fileManager: {},
    loadLocalStorage: (key: string) => local.get(key) ?? null,
    saveLocalStorage: (key: string, value: unknown) => local.set(key, value),
  };
  /** Calls the handlers of a workspace or vault event. */
  const emit = (name: string, ...args: unknown[]) => {
    for (const handler of handlers.get(name) ?? []) handler(...args);
  };
  return { app, workspace, handlers, emit, layoutReady };
}

/** A context menu, and the items added to it. */
function fakeMenu() {
  const items: Array<{ title: string; icon: string; section: string; click: () => void }> = [];
  const menu = {
    addItem(build: (item: unknown) => void) {
      const entry: (typeof items)[number] = { title: "", icon: "", section: "", click: () => {} };
      const item = {
        setTitle: (title: string) => ((entry.title = title), item),
        setIcon: (icon: string) => ((entry.icon = icon), item),
        setSection: (section: string) => ((entry.section = section), item),
        onClick: (click: () => void) => ((entry.click = click), item),
      };
      build(item);
      items.push(entry);
      return menu;
    },
  };
  return { menu, items };
}

let timers = 0;

beforeEach(() => {
  timers = 0;
  obsidian.requests.length = 0;
  obsidian.notices.length = 0;
  vi.stubGlobal("indexedDB", new FakeIndexedDb());
  vi.stubGlobal("IDBKeyRange", fakeRanges);
  vi.stubGlobal("window", {
    setTimeout: (callback: () => void, ms: number) => {
      timers += 1;
      return setTimeout(callback, ms);
    },
    clearTimeout: (id: number) => clearTimeout(id),
    open: vi.fn(),
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

async function load(ready = true) {
  const fake = fakeApp(ready);
  const plugin = new NeonTeamspacePlugin(
    fake.app as never,
    {
      id: "neon-teamspace",
      dir: ".obsidian/plugins/neon-teamspace",
      version: "0.1.0",
    } as never,
  );
  await plugin.onload();
  const mock = plugin as unknown as obsidian.Plugin;
  return { plugin, mock, ...fake };
}

describe("the plugin", () => {
  it("adds the panel, its ribbon button and icon, a status bar item and the commands", async () => {
    const { mock } = await load();

    expect(obsidian.icons.get(NEON_ICON)).toBe(NEON_ICON_SVG);
    expect([...mock.views.keys()]).toEqual([PANEL_VIEW]);
    expect(mock.ribbon.map(({ icon, title }) => [icon, title])).toEqual([
      [NEON_ICON, "Open Neon panel"],
    ]);
    expect(mock.commands.map(({ id, name }) => [id, name])).toEqual([
      ["connect", "Connect to Neon"],
      ["sync", "Sync now"],
      ["pull", "Pull"],
      ["push", "Push"],
      ["open-panel", "Open panel"],
      ["sync-current-note", "Sync the current note only"],
    ]);
    const [status] = mock.statusBar;
    await vi.waitFor(() => expect(status!.textContent).toBe("Neon: not syncing"));
    expect(status!.getAttribute("role")).toBe("button");
    expect(status!.getAttribute("aria-label")).toMatch(/turn on 'This device syncs with Neon'/);
  });

  it("syncs nothing, asks the network nothing and starts no timer as it loads", async () => {
    const { plugin } = await load();
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(obsidian.requests).toEqual([]);
    expect(timers).toBe(0);
    expect(plugin.ui?.state.running).toBeNull();
  });

  it("looks at the vault only once Obsidian's layout is ready, when its editors show their notes", async () => {
    const { plugin, layoutReady } = await load(false);
    let looked = false;
    void plugin.engine!.localChanges().then(() => {
      looked = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(looked).toBe(false);
    layoutReady();
    await vi.waitFor(() => expect(looked).toBe(true));
  });

  it("opens the panel in the right sidebar from the ribbon, the status bar and a command", async () => {
    const { mock, workspace } = await load();

    mock.ribbon[0]!.callback();
    mock.statusBar[0]!.click();
    await mock.commands.find((command) => command.id === "open-panel")!.callback!();
    await vi.waitFor(() => expect(workspace.ensureSideLeaf).toHaveBeenCalledTimes(3));

    expect(workspace.ensureSideLeaf).toHaveBeenCalledWith(PANEL_VIEW, "right", {
      active: true,
      reveal: true,
    });
    // A device that cannot sync checks nothing.
    expect(obsidian.requests).toEqual([]);
  });

  it("offers Sync this only for Neon's notes and folders, on a device that syncs", async () => {
    const { plugin, emit } = await load();
    const note = new obsidian.TFile("Neon/Acme/General/Plan.md");

    const before = fakeMenu();
    emit("file-menu", before.menu, note, "file-explorer");
    expect(before.items).toEqual([]);

    plugin.setDeviceSyncs(true);
    const one = fakeMenu();
    emit("file-menu", one.menu, note, "file-explorer");
    expect(one.items.map(({ title, icon }) => [title, icon])).toEqual([
      ["Sync this only", NEON_ICON],
    ]);

    const folder = fakeMenu();
    emit("file-menu", folder.menu, new obsidian.TFolder("Neon/Acme"), "file-explorer");
    expect(folder.items.map(({ title }) => title)).toEqual(["Sync this only"]);

    const elsewhere = fakeMenu();
    emit("file-menu", elsewhere.menu, new obsidian.TFile("Journal/Today.md"), "file-explorer");
    emit("file-menu", elsewhere.menu, new obsidian.TFile("Neon/Acme/_attachments/a.png"), "x");
    expect(elsewhere.items).toEqual([]);

    const many = fakeMenu();
    emit("files-menu", many.menu, [note, new obsidian.TFile("Journal/Today.md")], "file-explorer");
    expect(many.items.map(({ title }) => title)).toEqual(["Sync these only"]);

    // Chosen, it syncs: here it says what keeps it from syncing.
    one.items[0]!.click();
    await vi.waitFor(() =>
      expect(obsidian.notices).toEqual(["Connect to Neon in Settings → Neon Teamspace."]),
    );
  });

  it("offers the current note's sync only for a note of Neon's", async () => {
    const { plugin, mock, workspace } = await load();
    plugin.setDeviceSyncs(true);
    const command = mock.commands.find((entry) => entry.id === "sync-current-note")!;
    expect(command.checkCallback!(true)).toBe(false);
    workspace.getActiveFile.mockReturnValue(new obsidian.TFile("Neon/Acme/General/Plan.md"));
    expect(command.checkCallback!(true)).toBe(true);
    workspace.getActiveFile.mockReturnValue(new obsidian.TFile("Journal/Today.md"));
    expect(command.checkCallback!(true)).toBe(false);
  });

  it("draws the panel when Obsidian opens its view", async () => {
    const { mock } = await load();
    const view = mock.views.get(PANEL_VIEW)!({}) as {
      onOpen(): Promise<void>;
      contentEl: FakeElement;
    };
    await view.onOpen();
    await vi.waitFor(() =>
      expect(view.contentEl.button("Sync: pull, then push").disabled).toBe(true),
    );
    expect(view.contentEl.textContent).toContain(
      "To sync from this device, turn on 'This device syncs with Neon'",
    );
  });
});
