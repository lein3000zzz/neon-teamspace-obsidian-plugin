/**
 * The Neon panel and the status bar item, drawn from the controller's state with Obsidian's
 * own classes and colours, so they follow the theme, light or dark. Every control is a button,
 * reached and pressed from the keyboard; an icon button says what it does in its label, which
 * Obsidian shows as its tooltip; the line telling what a sync does is a live region.
 */

import { Keymap, setIcon, type PaneType } from "obsidian";

import type { AskChoice } from "../sync/engine";
import type { SyncMode } from "../sync/result";
import type { AskItem, StoredConflict } from "../sync/state";
import type { IncomingChange, LocalChange } from "../sync/status";
import type { PanelState } from "./controller";
import {
  askChoices,
  askText,
  conflictText,
  incomingWord,
  localDetail,
  localWord,
  panelStatusParts,
  savingText,
  splitPath,
  statusText,
  when,
} from "./model";

/** What the panel's controls do. */
export interface PanelActions {
  sync(mode: SyncMode): void;
  /** Connects to Neon through the browser. */
  connect(): void;
  /** Syncs these notes and folders alone. */
  syncOnly(paths: string[]): void;
  check(): void;
  /** Opens a note, in a new tab or pane when the click asks for one. */
  open(path: string, newLeaf: PaneType | boolean): void;
  /** Opens an address in the browser. */
  openUrl(url: string): void;
  /** The address of a page in Neon, at a thread or a block. */
  pageUrl(
    workspaceId: string | null,
    pageId: string,
    at?: { thread?: string | null; block?: string | null },
  ): string | null;
  /** Whether a file is in the vault. */
  exists(path: string): boolean;
  resolve(item: AskItem, choice: AskChoice): void;
  dismiss(id: string): void;
  /** Sends the person's version an older-text conflict kept. */
  acceptStale(id: string): void;
}

/** What a panel keeps between drawings. */
export interface PanelView {
  /** A prefix for the ids of its elements, apart from another panel's. */
  id: string;
  /** The sections the person folded. */
  collapsed: Set<string>;
  /** Draws the panel again. */
  redraw(): void;
  /**
   * The control the focus was on when a drawing disabled it, as a sync does its button: the
   * panel holds the focus meanwhile, and gives it back once the control can take it.
   */
  pendingFocus?: string | null;
}

/** How many rows a section lists before it says how many more there are. */
export const ROW_LIMIT = 200;

type Keyed = (element: HTMLElement, key: string) => void;

/**
 * The key of the panel's element that has the focus, to give it back after drawing; while the
 * panel itself holds it, that of the control it waits to give it back to.
 */
function focusedKey(root: HTMLElement, view: PanelView): string | null {
  const active = root.ownerDocument?.activeElement ?? null;
  if (active === null || !root.contains(active)) return null;
  return active.getAttribute("data-neon-key") ?? view.pendingFocus ?? null;
}

function iconButton(
  parent: HTMLElement,
  icon: string,
  label: string,
  disabled: boolean,
  onClick: (event: MouseEvent) => void,
  key: Keyed,
  id: string,
  cls = "clickable-icon",
): HTMLButtonElement {
  const button = parent.createEl("button", {
    cls,
    attr: { type: "button", "aria-label": label },
  });
  setIcon(button, icon);
  button.disabled = disabled;
  button.addEventListener("click", (event) => {
    if (!button.disabled) onClick(event);
  });
  key(button, id);
  return button;
}

/** Draws the panel; gives back the line that tells what a sync does, to update on its own. */
export function renderPanel(
  root: HTMLElement,
  state: PanelState,
  view: PanelView,
  actions: PanelActions,
  now: number,
): HTMLElement {
  const focused = focusedKey(root, view);
  const elements = new Map<string, HTMLElement>();
  const key: Keyed = (element, id) => {
    element.setAttr("data-neon-key", id);
    elements.set(id, element);
  };
  // The toolbar and the sections are drawn anew; the line telling what a sync does stays the
  // same element, a live region a screen reader keeps hearing.
  let parts = layouts.get(root);
  if (parts === undefined) {
    root.empty();
    root.addClass("neon-teamspace-panel");
    // It holds the focus while the control that had it is disabled, as during a sync.
    root.setAttr("tabindex", -1);
    const top = root.createDiv();
    const line = root.createDiv({
      cls: "neon-teamspace-status",
      attr: { role: "status", "aria-live": "polite" },
    });
    const body = root.createDiv();
    parts = { top, status: line, body };
    layouts.set(root, parts);
  }
  parts.top.empty();
  parts.body.empty();
  const { top, body } = parts;

  const busy = state.running !== null;
  const blocked = state.blocker !== null;
  const header = top.createDiv({ cls: "nav-header" });
  const toolbar = header.createDiv({
    cls: "nav-buttons-container",
    attr: { role: "toolbar", "aria-label": "Sync with Neon" },
  });
  const tool = "clickable-icon nav-action-button";
  iconButton(
    toolbar,
    "refresh-cw",
    "Sync: pull, then push",
    busy || blocked,
    () => actions.sync("sync"),
    key,
    "sync",
    tool,
  );
  iconButton(
    toolbar,
    "arrow-down-to-line",
    "Pull from Neon",
    busy || blocked,
    () => actions.sync("pull"),
    key,
    "pull",
    tool,
  );
  iconButton(
    toolbar,
    "arrow-up-from-line",
    state.lastSync === null ? "Push to Neon (after the first sync)" : "Push to Neon",
    busy || blocked || state.lastSync === null,
    () => actions.sync("push"),
    key,
    "push",
    tool,
  );
  iconButton(
    toolbar,
    "search",
    "Check Neon for changes",
    busy || blocked || state.checking,
    () => actions.check(),
    key,
    "check",
    tool,
  );

  const status = parts.status;
  renderStatus(status, state, now);
  if (state.connectable && state.blocker !== null) {
    const connect = body.createEl("button", {
      cls: "mod-cta neon-teamspace-connect",
      text: "Connect",
      attr: { type: "button" },
    });
    connect.addEventListener("click", () => actions.connect());
    key(connect, "connect");
  }

  if (state.ask.length > 0) {
    section(body, view, key, "ask", "Questions", state.ask.length, (body) =>
      questions(body, state, actions, key),
    );
  }
  if (state.conflicts.length > 0) {
    section(body, view, key, "conflicts", "Conflicts", state.conflicts.length, (body) =>
      conflicts(body, state.conflicts, busy, actions, key),
    );
  }
  section(body, view, key, "local", "Local changes", state.local?.changes.length ?? null, (body) =>
    local(body, state, actions, key),
  );
  section(
    body,
    view,
    key,
    "incoming",
    "Incoming changes",
    state.incoming?.changes.length ?? null,
    (body) => incoming(body, state, actions, key, now),
  );
  const saving = state.last?.result.saving ?? [];
  if (saving.length > 0) {
    section(body, view, key, "waiting", "Waiting for Obsidian", saving.length, (body) => {
      const list = body.createEl("ul", {
        cls: "neon-teamspace-list",
        attr: { "aria-label": "Waiting for Obsidian" },
      });
      for (const note of saving.slice(0, ROW_LIMIT)) {
        const row = list.createEl("li", { cls: "neon-teamspace-row" });
        const { name, folder } = splitPath(note.path);
        rowMain(
          row,
          name,
          folder,
          [],
          actions.exists(note.path)
            ? (event) => actions.open(note.path, Keymap.isModEvent(event))
            : null,
          key,
          `waiting:${note.path}:open`,
        );
        row.createDiv({ cls: "neon-teamspace-detail", text: savingText(note) });
      }
      more(body, saving.length);
    });
  }
  const problems = state.last?.result.errors ?? [];
  if (problems.length > 0 && state.last!.result.ran) {
    section(body, view, key, "problems", "Problems in the last sync", problems.length, (body) => {
      const list = body.createEl("ul", { cls: "neon-teamspace-list" });
      for (const [index, problem] of problems.slice(0, ROW_LIMIT).entries()) {
        const item = list.createEl("li", { cls: "neon-teamspace-row" });
        const path = problem.path;
        if (path !== undefined && actions.exists(path)) {
          const main = item.createEl("button", {
            cls: "neon-teamspace-row-main",
            attr: { type: "button" },
          });
          main.createSpan({ cls: "neon-teamspace-name", text: splitPath(path).name });
          main.addEventListener("click", (event) => actions.open(path, Keymap.isModEvent(event)));
          key(main, `problem:${index}`);
        }
        item.createDiv({ cls: "neon-teamspace-detail mod-warning", text: problem.message });
      }
      more(body, problems.length);
    });
  }

  if (focused !== null) {
    // A disabled button takes no focus: the panel holds it until the button is back.
    const element = elements.get(focused);
    if (element !== undefined && !(element as HTMLButtonElement).disabled) {
      element.focus();
      view.pendingFocus = null;
    } else {
      view.pendingFocus = focused;
      root.focus();
    }
  }
  return status;
}

/** The parts of each panel drawn, by the element it is drawn in. */
const layouts = new WeakMap<
  HTMLElement,
  { top: HTMLElement; status: HTMLElement; body: HTMLElement }
>();
/** The parts of each status line: its words, how far it is, which is not read out, the rest. */
const statusParts = new WeakMap<HTMLElement, HTMLElement[]>();

/**
 * Updates the line that tells what a sync does, part by part, only where a part changed: a
 * screen reader hears a new phase, and not each step's count.
 */
export function renderStatus(status: HTMLElement, state: PanelState, now: number): void {
  let spans = statusParts.get(status);
  if (spans === undefined) {
    status.empty();
    spans = [
      status.createSpan(),
      status.createSpan({ attr: { "aria-hidden": "true" } }),
      status.createSpan(),
    ];
    statusParts.set(status, spans);
  }
  const texts = panelStatusParts(state, now);
  for (const [index, span] of spans.entries()) {
    if (span.textContent !== texts[index]) span.setText(texts[index]!);
  }
  status.toggleClass("neon-teamspace-busy", state.running !== null);
}

/** Draws the status bar item. */
export function renderStatusBar(item: HTMLElement, state: PanelState, now: number): void {
  const { text, label } = statusText(state, now);
  item.setText(text);
  item.setAttr("aria-label", label);
  item.setAttr("data-tooltip-position", "top");
  item.toggleClass("neon-teamspace-attention", state.ask.length + state.conflicts.length > 0);
}

/** A section with a heading that folds it; its rows are drawn only while it is unfolded. */
function section(
  root: HTMLElement,
  view: PanelView,
  key: Keyed,
  id: string,
  title: string,
  count: number | null,
  fill: (body: HTMLElement) => void,
): void {
  const wrap = root.createDiv({ cls: "neon-teamspace-section" });
  const open = !view.collapsed.has(id);
  const bodyId = `${view.id}-${id}`;
  const heading = wrap.createDiv({
    cls: "neon-teamspace-section-heading",
    attr: { role: "heading", "aria-level": 3 },
  });
  const toggle = heading.createEl("button", {
    cls: "neon-teamspace-section-toggle",
    attr: { type: "button", "aria-expanded": open ? "true" : "false", "aria-controls": bodyId },
  });
  const chevron = toggle.createSpan({ cls: "neon-teamspace-chevron" });
  setIcon(chevron, open ? "chevron-down" : "chevron-right");
  toggle.createSpan({ cls: "neon-teamspace-section-title", text: title });
  if (count !== null) toggle.createSpan({ cls: "neon-teamspace-count", text: String(count) });
  toggle.addEventListener("click", () => {
    if (open) view.collapsed.add(id);
    else view.collapsed.delete(id);
    view.redraw();
  });
  key(toggle, `section:${id}`);
  if (!open) return;
  const body = wrap.createDiv({ cls: "neon-teamspace-section-body", attr: { id: bodyId } });
  fill(body);
}

function more(body: HTMLElement, total: number): void {
  if (total > ROW_LIMIT)
    body.createEl("p", {
      cls: "neon-teamspace-empty",
      text: `And ${total - ROW_LIMIT} more.`,
    });
}

function empty(body: HTMLElement, text: string, cls = "neon-teamspace-empty"): void {
  body.createEl("p", { cls, text });
}

/** A row's name, folder and tags, in a button that opens the note when it is in the vault. */
function rowMain(
  item: HTMLElement,
  name: string,
  folder: string,
  tags: string[],
  open: ((event: MouseEvent) => void) | null,
  key: Keyed,
  id: string,
): void {
  const main: HTMLElement = open
    ? item.createEl("button", { cls: "neon-teamspace-row-main", attr: { type: "button" } })
    : item.createDiv({ cls: "neon-teamspace-row-main" });
  main.createSpan({ cls: "neon-teamspace-name", text: name });
  if (folder !== "") main.createSpan({ cls: "neon-teamspace-folder", text: folder });
  for (const tag of tags) {
    main.createSpan({
      cls: `neon-teamspace-tag neon-teamspace-tag-${tag.replace(/\s+/g, "-")}`,
      text: tag,
    });
  }
  if (open) {
    main.addEventListener("click", open);
    key(main, id);
  }
}

function questions(body: HTMLElement, state: PanelState, actions: PanelActions, key: Keyed): void {
  const list = body.createEl("ul", { cls: "neon-teamspace-list" });
  for (const item of state.ask) {
    const row = list.createEl("li", { cls: "neon-teamspace-row neon-teamspace-question" });
    const { folder } = splitPath(item.path);
    const there = actions.exists(item.path);
    rowMain(
      row,
      item.title === "" ? "Untitled" : item.title,
      folder,
      [],
      there ? (event) => actions.open(item.path, Keymap.isModEvent(event)) : null,
      key,
      `ask:${item.pageId}:open`,
    );
    row.createDiv({ cls: "neon-teamspace-detail", text: askText(item) });
    const choices = row.createDiv({
      cls: "neon-teamspace-choices",
      attr: { role: "group", "aria-label": `Answer for ${item.title}` },
    });
    const waiting = state.resolving !== null || state.running !== null;
    for (const { choice, label } of askChoices(item)) {
      const button = choices.createEl("button", {
        text: label,
        ...(choice === "trash" ? { cls: "mod-warning" } : {}),
        attr: { type: "button" },
      });
      button.disabled = waiting;
      button.addEventListener("click", () => {
        if (!button.disabled) actions.resolve(item, choice);
      });
      key(button, `ask:${item.pageId}:${choice}`);
    }
  }
}

function conflicts(
  body: HTMLElement,
  kept: readonly StoredConflict[],
  busy: boolean,
  actions: PanelActions,
  key: Keyed,
): void {
  const list = body.createEl("ul", { cls: "neon-teamspace-list" });
  for (const conflict of [...kept].reverse().slice(0, ROW_LIMIT)) {
    const row = list.createEl("li", { cls: "neon-teamspace-row" });
    const { name, folder } = splitPath(conflict.path);
    rowMain(
      row,
      name,
      folder,
      [],
      actions.exists(conflict.path)
        ? (event) => actions.open(conflict.path, Keymap.isModEvent(event))
        : null,
      key,
      `conflict:${conflict.id}:open`,
    );
    const tools = row.createDiv({ cls: "neon-teamspace-row-actions" });
    if (conflict.kind === "copy" && conflict.copy !== undefined) {
      const copy = conflict.copy;
      iconButton(
        tools,
        "files",
        `Open your version of ${name}`,
        false,
        (event) => actions.open(copy, Keymap.isModEvent(event)),
        key,
        `conflict:${conflict.id}:copy`,
      );
    }
    if (conflict.kind === "copy" && conflict.reason === "stale" && conflict.copy !== undefined) {
      iconButton(
        tools,
        "upload",
        `Send my version of ${name} to Neon`,
        busy,
        () => actions.acceptStale(conflict.id),
        key,
        `conflict:${conflict.id}:send`,
      );
    }
    const url = actions.pageUrl(
      null,
      conflict.pageId,
      conflict.kind === "block" ? { thread: conflict.threadId, block: conflict.blockId } : {},
    );
    if (url !== null) {
      iconButton(
        tools,
        "external-link",
        conflict.kind === "block" && conflict.threadId !== null
          ? `Open the comment thread on ${name} in Neon`
          : `Open ${name} in Neon`,
        false,
        () => actions.openUrl(url),
        key,
        `conflict:${conflict.id}:neon`,
      );
    }
    iconButton(
      tools,
      "x",
      `Dismiss the conflict in ${name}`,
      busy,
      () => actions.dismiss(conflict.id),
      key,
      `conflict:${conflict.id}:dismiss`,
    );
    row.createDiv({ cls: "neon-teamspace-detail", text: conflictText(conflict) });
    if (conflict.kind === "copy" && conflict.copy !== undefined)
      row.createDiv({ cls: "neon-teamspace-detail", text: `Your version: ${conflict.copy}` });
  }
  more(body, kept.length);
}

function local(body: HTMLElement, state: PanelState, actions: PanelActions, key: Keyed): void {
  if (state.localError !== null) {
    empty(
      body,
      `Could not read the vault's changes: ${state.localError}`,
      "neon-teamspace-empty mod-warning",
    );
    return;
  }
  if (state.local === null) {
    empty(body, "Reading the vault…");
    return;
  }
  if (state.local.fresh) {
    empty(body, "Changes made here are listed after the first sync.");
    return;
  }
  if (state.local.changes.length === 0) {
    empty(body, "Nothing changed here since the last sync.");
    return;
  }
  const list = body.createEl("ul", {
    cls: "neon-teamspace-list",
    attr: { "aria-label": "Local changes" },
  });
  const busy = state.running !== null || state.blocker !== null;
  for (const change of state.local.changes.slice(0, ROW_LIMIT))
    localRow(list, change, busy, actions, key);
  more(body, state.local.changes.length);
}

function localRow(
  list: HTMLElement,
  change: LocalChange,
  busy: boolean,
  actions: PanelActions,
  key: Keyed,
): void {
  const row = list.createEl("li", { cls: "neon-teamspace-row" });
  const { name, folder } = splitPath(change.path);
  const there = actions.exists(change.path);
  rowMain(
    row,
    name,
    folder,
    change.kinds.map(localWord),
    there ? (event) => actions.open(change.path, Keymap.isModEvent(event)) : null,
    key,
    `local:${change.path}:open`,
  );
  // A note the sync asks about, or deleted moments ago, has nothing to sync alone yet.
  const syncable =
    !change.kinds.includes("missing") &&
    !change.kinds.includes("moved-out") &&
    change.pending !== true;
  if (syncable) {
    const tools = row.createDiv({ cls: "neon-teamspace-row-actions" });
    iconButton(
      tools,
      "refresh-cw",
      `Sync ${name} only`,
      busy,
      () => actions.syncOnly([change.path]),
      key,
      `local:${change.path}:sync`,
    );
  }
  const detail = localDetail(change);
  if (detail !== null) row.createDiv({ cls: "neon-teamspace-detail", text: detail });
}

function incoming(
  body: HTMLElement,
  state: PanelState,
  actions: PanelActions,
  key: Keyed,
  now: number,
): void {
  const check = state.incoming;
  if (state.checkError !== null)
    empty(body, `Could not check Neon: ${state.checkError}`, "neon-teamspace-empty mod-warning");
  if (check === null) {
    if (state.checking) {
      empty(body, "Checking Neon…");
      return;
    }
    empty(body, "Not checked yet. A check lists Neon's pages, and pulls nothing.");
    const button = body.createEl("button", {
      text: "Check Neon",
      attr: { type: "button" },
    });
    button.disabled = state.blocker !== null || state.running !== null;
    button.addEventListener("click", () => {
      if (!button.disabled) actions.check();
    });
    key(button, "incoming:check");
    return;
  }
  for (const error of check.errors) empty(body, error, "neon-teamspace-empty mod-warning");
  const checked = state.checking ? "Checking Neon…" : `Checked ${when(check.at, now)}.`;
  if (check.changes.length === 0) {
    empty(body, `${checked} Nothing changed in Neon since the last pull.`);
    return;
  }
  empty(body, checked);
  const list = body.createEl("ul", {
    cls: "neon-teamspace-list",
    attr: { "aria-label": "Incoming changes" },
  });
  const busy = state.running !== null || state.blocker !== null;
  for (const change of check.changes.slice(0, ROW_LIMIT))
    incomingRow(list, change, busy, actions, key);
  more(body, check.changes.length);
}

function incomingRow(
  list: HTMLElement,
  change: IncomingChange,
  busy: boolean,
  actions: PanelActions,
  key: Keyed,
): void {
  const row = list.createEl("li", { cls: "neon-teamspace-row" });
  const path = change.path;
  const there = path !== null && actions.exists(path);
  const name = change.title === "" ? "Untitled" : change.title;
  rowMain(
    row,
    name,
    path === null ? "" : splitPath(path).folder,
    change.kinds.map(incomingWord),
    there ? (event) => actions.open(path, Keymap.isModEvent(event)) : null,
    key,
    `incoming:${change.pageId}:open`,
  );
  const tools = row.createDiv({ cls: "neon-teamspace-row-actions" });
  const url = actions.pageUrl(change.workspaceId, change.pageId);
  if (url !== null && !change.kinds.includes("removed")) {
    iconButton(
      tools,
      "external-link",
      `Open ${name} in Neon`,
      false,
      () => actions.openUrl(url),
      key,
      `incoming:${change.pageId}:neon`,
    );
  }
  if (path !== null) {
    iconButton(
      tools,
      "refresh-cw",
      `Sync ${name} only`,
      busy,
      () => actions.syncOnly([path]),
      key,
      `incoming:${change.pageId}:sync`,
    );
  }
}
