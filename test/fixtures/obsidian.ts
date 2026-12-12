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

  setDisabled(disabled: boolean): this {
    this.buttonEl.disabled = disabled;
    return this;
  }
}

/** A text field, whose changes the test makes through `change`. */
class TextComponent {
  readonly inputEl: FakeElement & { type?: string };
  private value = "";
  private changed: ((value: string) => unknown) | null = null;

  constructor(parent: FakeElement) {
    this.inputEl = parent.createEl("input");
  }

  setPlaceholder(text: string): this {
    this.inputEl.setAttr("placeholder", text);
    return this;
  }

  setValue(value: string): this {
    this.value = value;
    return this;
  }

  getValue(): string {
    return this.value;
  }

  onChange(callback: (value: string) => unknown): this {
    this.changed = callback;
    return this;
  }

  /** The person types: the field's value changes. */
  change(value: string): unknown {
    this.value = value;
    return this.changed?.(value);
  }
}

class ToggleComponent {
  value = false;
  private changed: ((value: boolean) => unknown) | null = null;

  constructor(readonly parent: FakeElement) {}

  setValue(value: boolean): this {
    this.value = value;
    return this;
  }

  onChange(callback: (value: boolean) => unknown): this {
    this.changed = callback;
    return this;
  }

  change(value: boolean): unknown {
    this.value = value;
    return this.changed?.(value);
  }
}

class DropdownComponent {
  value = "";
  private changed: ((value: string) => unknown) | null = null;

  addOption(_value: string, _label: string): this {
    return this;
  }

  setValue(value: string): this {
    this.value = value;
    return this;
  }

  onChange(callback: (value: string) => unknown): this {
    this.changed = callback;
    return this;
  }

  change(value: string): unknown {
    this.value = value;
    return this.changed?.(value);
  }
}

export class Setting {
  readonly settingEl: FakeElement;
  readonly nameEl: FakeElement;
  readonly descEl: FakeElement;
  /** The fields made in it, for a test to change. */
  readonly texts: TextComponent[] = [];
  readonly toggles: ToggleComponent[] = [];
  readonly dropdowns: DropdownComponent[] = [];
  /** Every setting made, newest last, for a test to find one by its name. */
  static readonly made: Setting[] = [];

  constructor(parent: FakeElement) {
    this.settingEl = parent.createDiv({ cls: "setting-item" });
    this.nameEl = this.settingEl.createDiv({ cls: "setting-item-name" });
    this.descEl = this.settingEl.createDiv({ cls: "setting-item-description" });
    Setting.made.push(this);
  }

  setName(name: string): this {
    this.nameEl.setText(name);
    return this;
  }

  setDesc(desc: string): this {
    this.descEl.setText(desc);
    return this;
  }

  setHeading(): this {
    this.settingEl.addClass("setting-item-heading");
    return this;
  }

  addButton(build: (button: ButtonComponent) => unknown): this {
    build(new ButtonComponent(this.settingEl));
    return this;
  }

  addText(build: (text: TextComponent) => unknown): this {
    const text = new TextComponent(this.settingEl);
    this.texts.push(text);
    build(text);
    return this;
  }

  addToggle(build: (toggle: ToggleComponent) => unknown): this {
    const toggle = new ToggleComponent(this.settingEl);
    this.toggles.push(toggle);
    build(toggle);
    return this;
  }

  addDropdown(build: (dropdown: DropdownComponent) => unknown): this {
    const dropdown = new DropdownComponent();
    this.dropdowns.push(dropdown);
    build(dropdown);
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
  /** Its size, as the vault keeps it up to date. */
  readonly stat = { size: 0, mtime: 0, ctime: 0 };
  /**
   * Whether the vault writes it now, outside Obsidian's API: true or false up to Obsidian 1.12,
   * how many writes are under way from 1.13.
   */
  saving: boolean | number = false;

  get extension(): string {
    const dot = this.path.lastIndexOf(".");
    return dot < 0 ? "" : this.path.slice(dot + 1);
  }
}

export class TFolder extends TAbstractFile {
  readonly children: TAbstractFile[] = [];
}

/** A line and a column in an editor's text. */
interface Position {
  line: number;
  ch: number;
}

/** An editor's text, and the calls the vault adapter makes to read and change it. */
export class FakeEditor {
  /** Each transaction made through it. */
  readonly transactions: Array<Array<{ from: Position; to: Position; text: string }>> = [];

  constructor(public value = "") {}

  getValue(): string {
    return this.value;
  }

  offsetToPos(offset: number): Position {
    const before = this.value.slice(0, offset).split("\n");
    return { line: before.length - 1, ch: before[before.length - 1]!.length };
  }

  posToOffset(position: Position): number {
    const lines = this.value.split("\n");
    let offset = 0;
    for (let line = 0; line < position.line; line += 1) offset += lines[line]!.length + 1;
    return offset + position.ch;
  }

  /** Makes the changes, each naming a range of the text as it was before them. */
  transaction(spec: { changes: Array<{ from: Position; to: Position; text: string }> }): void {
    this.transactions.push(spec.changes);
    const ranges = spec.changes
      .map((change) => ({
        from: this.posToOffset(change.from),
        to: this.posToOffset(change.to),
        text: change.text,
      }))
      .sort((a, b) => b.from - a.from);
    for (const range of ranges)
      this.value = `${this.value.slice(0, range.from)}${range.text}${this.value.slice(range.to)}`;
  }
}

/**
 * A markdown view, as the vault adapter reads a note open in it: its file; the text it last read
 * from the file or wrote to it, null until it has read it; whether it is writing that text to the
 * file; its data, which Obsidian sets to the editor's text 10 ms after each change to it; its
 * editor; and whether it shows the note to edit or to read.
 */
export class MarkdownView {
  file: TFile | null = null;
  lastSavedData: string | null = null;
  saving = false;
  data: string | null = null;
  editor: FakeEditor | undefined = new FakeEditor();
  mode: "source" | "preview" = "source";

  getMode(): "source" | "preview" {
    return this.mode;
  }
}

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
