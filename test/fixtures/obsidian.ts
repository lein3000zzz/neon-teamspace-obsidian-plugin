/**
 * The parts of Obsidian's API the panel, the status bar and the first sync's question use, for
 * the tests to load them outside Obsidian: `vi.mock("obsidian", () => import("../fixtures/obsidian"))`.
 * Elements are the fake ones of `dom.ts`.
 */

import { FakeElement } from "./dom";

/** Puts an icon in an element; the test reads which. */
export function setIcon(element: FakeElement, icon: string): void {
  element.icon = icon;
}

/** A click with Ctrl or Cmd opens a new tab, as in Obsidian. */
export const Keymap = {
  isModEvent(event?: { ctrlKey?: boolean; metaKey?: boolean } | null): "tab" | false {
    return event?.ctrlKey === true || event?.metaKey === true ? "tab" : false;
  },
};

export class ItemView {
  readonly contentEl = new FakeElement("div");
  readonly containerEl = new FakeElement("div");

  constructor(readonly leaf: unknown) {}

  getIcon(): string {
    return "";
  }

  onOpen(): Promise<void> {
    return Promise.resolve();
  }

  onClose(): Promise<void> {
    return Promise.resolve();
  }

  /** Obsidian calls it when the view's size changes, as its sidebar opens. */
  onResize(): void {}
}

export class Modal {
  readonly titleEl = new FakeElement("div");
  readonly contentEl = new FakeElement("div");
  /** Whether it is open, for the tests. */
  shown = false;

  constructor(readonly app: unknown) {}

  open(): void {
    this.shown = true;
    this.onOpen();
  }

  close(): void {
    if (!this.shown) return;
    this.shown = false;
    this.onClose();
  }

  onOpen(): void {}

  onClose(): void {}
}

class ButtonComponent {
  readonly buttonEl: FakeElement;

  constructor(parent: FakeElement) {
    this.buttonEl = parent.createEl("button");
  }

  setButtonText(text: string): this {
    this.buttonEl.setText(text);
    return this;
  }

  setCta(): this {
    this.buttonEl.addClass("mod-cta");
    return this;
  }

  onClick(callback: () => void): this {
    this.buttonEl.addEventListener("click", callback);
    return this;
  }
}

export class Setting {
  readonly settingEl: FakeElement;

  constructor(parent: FakeElement) {
    this.settingEl = parent.createDiv({ cls: "setting-item" });
  }

  addButton(build: (button: ButtonComponent) => unknown): this {
    build(new ButtonComponent(this.settingEl));
    return this;
  }
}

// The plugin itself, and what it registers.

/** The icons `addIcon` added, by id. */
export const icons = new Map<string, string>();

export function addIcon(id: string, svg: string): void {
  icons.set(id, svg);
}

/** Runs at once: a test has no moment to wait. */
export function debounce<T extends unknown[]>(
  callback: (...args: T) => void,
): ((...args: T) => void) & { cancel(): void } {
  return Object.assign((...args: T) => callback(...args), { cancel: () => undefined });
}

export function normalizePath(path: string): string {
  return path.replace(/\/+/g, "/").replace(/^\/|\/$/g, "");
}

/** Every request the plugin made over the network; none answers. */
export const requests: unknown[] = [];

export function requestUrl(request: unknown): Promise<never> {
  requests.push(request);
  return Promise.reject(new Error("No network in the tests."));
}

export const Platform = { isDesktopApp: true, isMobileApp: false, isMobile: false };

/** Every notice shown. */
export const notices: string[] = [];

export class Notice {
  constructor(message: string) {
    notices.push(message);
  }
}

export class TAbstractFile {
  constructor(readonly path: string) {}
}

export class TFile extends TAbstractFile {
  get extension(): string {
    const dot = this.path.lastIndexOf(".");
    return dot < 0 ? "" : this.path.slice(dot + 1);
  }
}

export class TFolder extends TAbstractFile {
  readonly children: TAbstractFile[] = [];
}

export class MarkdownView {}

export class PluginSettingTab {
  readonly containerEl = new FakeElement("div");

  constructor(
    readonly app: unknown,
    readonly plugin: unknown,
  ) {}

  hide(): void {}
}

export interface FakeCommand {
  id: string;
  name: string;
  callback?: () => unknown;
  checkCallback?: (checking: boolean) => boolean | void;
}

export class Plugin {
  readonly commands: FakeCommand[] = [];
  readonly ribbon: Array<{ icon: string; title: string; callback: () => unknown }> = [];
  readonly views = new Map<string, (leaf: unknown) => unknown>();
  readonly statusBar: FakeElement[] = [];
  readonly cleanups: Array<() => void> = [];
  data: unknown = null;

  constructor(
    readonly app: unknown,
    readonly manifest: { id: string; dir?: string; version: string },
  ) {}

  loadData(): Promise<unknown> {
    return Promise.resolve(this.data);
  }

  saveData(data: unknown): Promise<void> {
    this.data = data;
    return Promise.resolve();
  }

  addCommand(command: FakeCommand): FakeCommand {
    this.commands.push(command);
    return command;
  }

  addRibbonIcon(icon: string, title: string, callback: () => unknown): FakeElement {
    this.ribbon.push({ icon, title, callback });
    return new FakeElement("div");
  }

  addStatusBarItem(): FakeElement {
    const item = new FakeElement("div");
    this.statusBar.push(item);
    return item;
  }

  registerView(type: string, creator: (leaf: unknown) => unknown): void {
    this.views.set(type, creator);
  }

  registerEvent(_event: unknown): void {}

  register(cleanup: () => void): void {
    this.cleanups.push(cleanup);
  }

  addSettingTab(_tab: unknown): void {}

  registerObsidianProtocolHandler(_action: string, _handler: unknown): void {}
}
