/**
 * The plugin in Obsidian, as the specs drive it. Everything passed to `executeObsidian` runs in
 * Obsidian's window, serialised: it reaches nothing of this file but its arguments.
 */

import { join } from "node:path";

import { browser } from "@wdio/globals";
import type { ChainablePromiseElement } from "webdriverio";

import type { SyncMode } from "../../../src/sync/result";

/** The plugin's id, as its commands are named. */
export const PLUGIN = "neon-teamspace";

/** The panel's view type, as src/ui/panel.ts names it; that module needs Obsidian to load. */
export const PANEL_VIEW = "neon-teamspace-panel";

/** What a sync did, in short, as a spec checks it. */
export interface Outcome {
  ran: boolean;
  errors: string[];
  pulled: Array<{ kind: string; path: string }>;
  pushed: Array<{ kind: string; path: string }>;
  conflicts: Array<{ kind: string; path: string; reason?: string; copy?: string }>;
  ask: Array<{ kind: string; path: string; pageId: string }>;
  skipped: string[];
  attachments: { downloaded: number; uploaded: number };
}

/** Waits until the plugin has loaded, with its engine and panel controller. */
export async function pluginLoaded(): Promise<void> {
  await browser.waitUntil(
    () => browser.executeObsidian(({ plugins }) => plugins.neonTeamspace?.ui != null),
    { timeout: 20_000, timeoutMsg: "The plugin did not load." },
  );
}

/**
 * Connects the plugin as the settings tab would, with a pasted API token: this device syncs,
 * from `server`, the workspaces named.
 */
export async function connect(server: string, token: string, workspaces: string[]): Promise<void> {
  await pluginLoaded();
  await browser.executeObsidian(
    async ({ plugins }, server, token, workspaces) => {
      const plugin = plugins.neonTeamspace;
      plugin.setDeviceSyncs(true);
      await plugin.setServer(server);
      await plugin.setSignIn("token");
      plugin.setApiToken(token);
      plugin.store.settings.workspaces = workspaces;
      await plugin.saveSettings();
    },
    server,
    token,
    workspaces,
  );
}

/** Starts a sync, as a button or command does, without waiting for it. */
export async function startSync(
  mode: SyncMode = "sync",
  scope: string[] | null = null,
): Promise<void> {
  await browser.executeObsidian(
    ({ plugins }, mode, scope) => {
      void plugins.neonTeamspace.sync(mode, scope);
    },
    mode,
    scope,
  );
}

/** Whether a sync runs. */
export function syncing(): Promise<boolean> {
  return browser.executeObsidian(({ plugins }) => plugins.neonTeamspace.ui?.state.running != null);
}

/** Waits for the sync running to end, and what the last one did. */
export async function finished(timeout = 60_000): Promise<Outcome> {
  await browser.waitUntil(async () => !(await syncing()), {
    timeout,
    interval: 100,
    timeoutMsg: "The sync did not end.",
  });
  return lastOutcome();
}

/** What the last sync did. */
export async function lastOutcome(): Promise<Outcome> {
  const outcome = await browser.executeObsidian(({ plugins }) => {
    const result = plugins.neonTeamspace.ui?.state.last?.result;
    if (result === undefined) return null;
    return {
      ran: result.ran,
      errors: result.errors.map((error) => error.message),
      pulled: result.pulled.map((change) => ({ kind: change.kind, path: change.path })),
      pushed: result.pushed.map((change) => ({ kind: change.kind, path: change.path })),
      conflicts: result.conflicts.map((conflict) => ({
        kind: conflict.kind,
        path: conflict.path,
        ...(conflict.kind === "copy"
          ? {
              reason: conflict.reason,
              ...(conflict.copy === undefined ? {} : { copy: conflict.copy }),
            }
          : {}),
      })),
      ask: result.ask.map((item) => ({ kind: item.kind, path: item.path, pageId: item.pageId })),
      skipped: result.skipped,
      attachments: result.attachments,
    };
  });
  if (outcome === null) throw new Error("No sync ended yet.");
  return outcome;
}

/** Syncs and waits for the end; the first sync's question, if it comes, is answered Sync. */
export async function sync(
  mode: SyncMode = "sync",
  scope: string[] | null = null,
): Promise<Outcome> {
  const before = await browser.executeObsidian(
    ({ plugins }) => plugins.neonTeamspace.ui?.state.last?.at ?? 0,
  );
  await startSync(mode, scope);
  await browser.waitUntil(
    async () => {
      if (await firstSyncModal().isExisting()) {
        // Once the modal stops moving: a click as it opens may land on its backdrop, which
        // closes it, as Cancel does.
        const button = modalButton("Sync");
        await button.waitForClickable();
        await button.waitForStable();
        await button.click();
        await firstSyncModal().waitForExist({ reverse: true });
        return false;
      }
      return browser.executeObsidian(
        ({ plugins }, before) =>
          plugins.neonTeamspace.ui?.state.running == null &&
          (plugins.neonTeamspace.ui?.state.last?.at ?? 0) > before,
        before,
      );
    },
    { timeout: 90_000, interval: 100, timeoutMsg: `The ${mode} did not end.` },
  );
  return lastOutcome();
}

/** The first sync's question. */
export function firstSyncModal() {
  return browser.$(".modal-container .neon-teamspace-first-sync");
}

/** A button of the modal open now, by its text. */
export function modalButton(text: string) {
  return browser.$(".modal-container .modal").$(`button=${text}`);
}

/** The paths of the vault's files in `folder`, sorted. */
export function files(folder = ""): Promise<string[]> {
  return browser.executeObsidian(
    ({ app }, folder) =>
      app.vault
        .getFiles()
        .map((file) => file.path)
        .filter((path) => folder === "" || path === folder || path.startsWith(`${folder}/`))
        .sort(),
    folder,
  );
}

/** A note's text, or null when there is none. */
export async function read(path: string): Promise<string | null> {
  return browser.executeObsidian(async ({ app }, path): Promise<string | null> => {
    const file = app.vault.getFileByPath(path);
    return file === null ? null : await app.vault.read(file);
  }, path);
}

/** Writes a note through the Vault API, as another plugin or a person's edit would. */
export async function write(path: string, text: string): Promise<void> {
  await browser.executeObsidian(
    async ({ app }, path, text) => {
      const file = app.vault.getFileByPath(path);
      if (file === null) await app.vault.create(path, text);
      else await app.vault.modify(file, text);
    },
    path,
    text,
  );
}

/** Opens the Neon panel, as its command does, and waits for it to draw. */
export async function openPanel(): Promise<void> {
  await browser.executeObsidianCommand(`${PLUGIN}:open-panel`);
  await browser.$(".neon-teamspace-panel .nav-buttons-container").waitForExist();
}

/** A control of the panel, by its label. */
export function panelButton(label: string) {
  return browser.$(`.neon-teamspace-panel button[aria-label="${label}"]`);
}

/** The panel's line telling what a sync does. */
export function panelStatus() {
  return browser.$(".neon-teamspace-panel .neon-teamspace-status");
}

/** The plugin's status bar item: its text, and the label its tooltip and a screen reader give. */
export function statusBar(): Promise<{ text: string; label: string }> {
  return browser.execute(() => {
    const item = [...document.querySelectorAll<HTMLElement>(".status-bar-item")].find(
      (element) => element.textContent?.startsWith("Neon:") === true,
    );
    return { text: item?.textContent ?? "", label: item?.getAttribute("aria-label") ?? "" };
  });
}

/** The Obsidian version running, as screenshots are named. */
export function version(): Promise<string> {
  return browser.executeObsidian(({ obsidian }) => obsidian.apiVersion);
}

/** Saves a screenshot of the window, named with the Obsidian version, into E2E_SCREENS. */
export async function screenshot(name: string): Promise<string> {
  const folder = process.env.E2E_SCREENS ?? join(import.meta.dirname, "..", "screens");
  // Without the notices of earlier steps over the panel, or a tooltip, once animations end.
  await browser.action("pointer").move({ x: 1, y: 1 }).perform();
  await clearNotices();
  await browser.execute(() => {
    for (const tooltip of document.querySelectorAll(".tooltip")) tooltip.remove();
  });
  await browser.pause(500);
  const mobile = await browser.executeObsidian(({ obsidian }) => obsidian.Platform.isMobile);
  const path = join(folder, `${name}-${await version()}${mobile ? "-mobile" : ""}.png`);
  await browser.saveScreenshot(path);
  return path;
}

/** Switches Obsidian's base colour scheme. */
export async function theme(scheme: "light" | "dark"): Promise<void> {
  await browser.executeObsidian(({ app }, scheme) => {
    const inside = app as unknown as {
      changeTheme?: (theme: string) => void;
      setTheme?: (theme: string) => void;
    };
    const name = scheme === "dark" ? "obsidian" : "moonstone";
    if (inside.changeTheme !== undefined) inside.changeTheme(name);
    else inside.setTheme?.(name);
  }, scheme);
  await browser.waitUntil(
    () =>
      browser.execute(
        (scheme) =>
          document.body.classList.contains(scheme === "dark" ? "theme-dark" : "theme-light"),
        scheme,
      ),
    { timeoutMsg: `Obsidian did not turn ${scheme}.` },
  );
}

/** Waits for a condition the window holds, polling. */
export async function until(
  check: () => Promise<boolean>,
  message: string,
  timeout = 15_000,
): Promise<void> {
  await browser.waitUntil(check, { timeout, interval: 100, timeoutMsg: message });
}

/** Opens a note in the main editor, and focuses it. */
export async function openNote(path: string): Promise<void> {
  await browser.executeObsidian(async ({ app }, path) => {
    const file = app.vault.getFileByPath(path);
    if (file === null) throw new Error(`No note at ${path}.`);
    const leaf = app.workspace.getLeaf(false);
    await leaf.openFile(file, { active: true });
    app.workspace.setActiveLeaf(leaf, { focus: true });
  }, path);
}

/** The text of the editor open on a note, or null when none is. */
export function editorText(path: string): Promise<string | null> {
  return browser.executeObsidian(({ app, obsidian }, path) => {
    for (const leaf of app.workspace.getLeavesOfType("markdown")) {
      const view = leaf.view;
      if (view instanceof obsidian.MarkdownView && view.file?.path === path)
        return view.editor.getValue();
    }
    return null;
  }, path);
}

/** Puts the cursor of the editor open on a note right after `text`, and focuses it. */
export async function cursorAfter(path: string, text: string): Promise<void> {
  await browser.executeObsidian(
    ({ app, obsidian }, path, text) => {
      for (const leaf of app.workspace.getLeavesOfType("markdown")) {
        const view = leaf.view;
        if (!(view instanceof obsidian.MarkdownView) || view.file?.path !== path) continue;
        const editor = view.editor;
        const at = editor.getValue().indexOf(text);
        if (at < 0) throw new Error(`No "${text}" in ${path}.`);
        editor.focus();
        editor.setCursor(editor.offsetToPos(at + text.length));
        return;
      }
      throw new Error(`No editor open on ${path}.`);
    },
    path,
    text,
  );
}

/** The text of the line the cursor of the editor open on a note is on, up to the cursor. */
export function beforeCursor(path: string): Promise<string> {
  return browser.executeObsidian(({ app, obsidian }, path) => {
    for (const leaf of app.workspace.getLeavesOfType("markdown")) {
      const view = leaf.view;
      if (!(view instanceof obsidian.MarkdownView) || view.file?.path !== path) continue;
      const cursor = view.editor.getCursor();
      return view.editor.getLine(cursor.line).slice(0, cursor.ch);
    }
    throw new Error(`No editor open on ${path}.`);
  }, path);
}

/** Types text into the focused element a key at a time, as a person types. */
export async function type(text: string, pause = 40): Promise<void> {
  for (const key of text) {
    await browser.keys(key);
    await browser.pause(pause);
  }
}

/** The notices showing now, oldest first. */
export function notices(): Promise<string[]> {
  return browser.execute(() =>
    [...document.querySelectorAll(".notice")].map((notice) => notice.textContent ?? ""),
  );
}

/** Hides the notices showing now. */
export async function clearNotices(): Promise<void> {
  await browser.execute(() => {
    for (const notice of document.querySelectorAll(".notice")) notice.remove();
  });
}

/** A vault or workspace event, as the recorder keeps it. */
export interface Recorded {
  event: string;
  path?: string;
  from?: string;
}

/** Starts recording the vault's create, modify, delete and rename events, and the workspace's. */
export async function record(): Promise<void> {
  await browser.executeObsidian(({ app }) => {
    const holder = window as unknown as { neonRecorder?: { events: Recorded[]; stop: () => void } };
    holder.neonRecorder?.stop();
    const events: Recorded[] = [];
    const refs = [
      app.vault.on("create", (file) => events.push({ event: "create", path: file.path })),
      app.vault.on("modify", (file) => events.push({ event: "modify", path: file.path })),
      app.vault.on("delete", (file) => events.push({ event: "delete", path: file.path })),
      app.vault.on("rename", (file, from) =>
        events.push({ event: "rename", path: file.path, from }),
      ),
      app.workspace.on("layout-change", () => events.push({ event: "layout-change" })),
      app.workspace.on("active-leaf-change", () => events.push({ event: "active-leaf-change" })),
    ];
    holder.neonRecorder = {
      events,
      stop: () => {
        for (const ref of refs) app.vault.offref(ref);
      },
    };
  });
}

/** The events recorded since `record`, and starts afresh. */
export function recorded(): Promise<Recorded[]> {
  return browser.execute(() => {
    const holder = window as unknown as { neonRecorder?: { events: Recorded[] } };
    const events = holder.neonRecorder?.events ?? [];
    return events.splice(0);
  });
}

/** What the engine keeps to itself: the events it wrote down, and the ones it expects. */
export function inside(): Promise<{
  events: Array<{
    kind: string;
    path?: string;
    from?: string;
    to?: string;
    many?: boolean;
    folder?: boolean;
  }>;
  expected: Array<{ kind: string; path: string; to?: string; folder?: boolean }>;
  ask: Array<{ kind: string; path: string }>;
  lastSync: number | null;
}> {
  return browser.executeObsidian(({ plugins }) => {
    const engine = plugins.neonTeamspace.engine as unknown as {
      state: {
        events: Array<{
          kind: string;
          path?: string;
          from?: string;
          to?: string;
          many?: boolean;
          folder?: boolean;
        }>;
        ask: Array<{ kind: string; path: string }>;
        lastSync: number | null;
      } | null;
      own: { expected: Array<{ kind: string; path: string; to?: string; folder?: boolean }> };
    };
    return {
      events: JSON.parse(JSON.stringify(engine.state?.events ?? [])) as never,
      expected: JSON.parse(JSON.stringify(engine.own.expected)) as never,
      ask: (engine.state?.ask ?? []).map((item) => ({ kind: item.kind, path: item.path })),
      lastSync: engine.state?.lastSync ?? null,
    };
  });
}

/** The vault's changes since the last sync, as the panel lists them. */
export async function localChanges(): Promise<{
  fresh: boolean;
  changes: Array<{ path: string; kinds: string[] }>;
}> {
  return await browser.executeObsidian(async ({ plugins }) => {
    const found = await plugins.neonTeamspace.engine!.localChanges();
    return {
      fresh: found.fresh,
      changes: found.changes.map((change) => ({ path: change.path, kinds: [...change.kinds] })),
    };
  });
}

/** The panel's rows in a section, each with its name and tags. */
export function panelRows(
  section: "ask" | "conflicts" | "local" | "incoming" | "waiting",
): Promise<Array<{ name: string; tags: string[]; buttons: string[] }>> {
  return browser.execute((section) => {
    const toggle = document.querySelector(
      `.neon-teamspace-panel [data-neon-key="section:${section}"]`,
    );
    const body = toggle
      ?.closest(".neon-teamspace-section")
      ?.querySelector(".neon-teamspace-section-body");
    return [...(body?.querySelectorAll(".neon-teamspace-row") ?? [])].map((row) => ({
      name: row.querySelector(".neon-teamspace-name")?.textContent ?? "",
      tags: [...row.querySelectorAll(".neon-teamspace-tag")].map((tag) => tag.textContent ?? ""),
      buttons: [...row.querySelectorAll("button")]
        .map((button) => button.getAttribute("aria-label") ?? button.textContent ?? "")
        .filter((label) => label !== ""),
    }));
  }, section);
}

/**
 * Right-clicks an element, and chooses an item of the menu it opens. The item is clicked in the
 * page rather than by the pointer: with several Obsidians at work, a menu near the window's
 * edge may still be moving into place, and a pointer's click would land on its neighbour.
 */
export async function menuItem(target: ChainablePromiseElement, title: string): Promise<void> {
  await target.waitForDisplayed();
  await target.scrollIntoView({ block: "center" });
  await target.click({ button: "right" });
  const item = browser.$(
    `//div[contains(concat(" ", normalize-space(@class), " "), " menu-item ")][.//div[contains(@class, "menu-item-title") and normalize-space(.)=${JSON.stringify(title)}]]`,
  );
  await item.waitForDisplayed();
  await browser.execute((element: HTMLElement) => element.click(), await item.getElement());
  await browser.$(".menu").waitForExist({ reverse: true });
}
