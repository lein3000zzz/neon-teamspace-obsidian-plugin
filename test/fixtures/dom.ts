/**
 * Elements with the methods Obsidian adds to the DOM's, `createEl`, `createDiv`, `setText` and
 * the rest, enough for the panel to draw itself in a test without a browser. A test reads what
 * was drawn by role, label and text, and presses buttons.
 */

type Attr = string | number | boolean | null;

interface ElementInfo {
  cls?: string | string[];
  text?: string;
  attr?: Record<string, Attr>;
  title?: string;
}

interface FakeEvent {
  type: string;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  key?: string;
  preventDefault(): void;
  stopPropagation(): void;
}

/** The document every fake element belongs to: it knows which has the focus. */
export class FakeDocument {
  activeElement: FakeElement | null = null;
}

export class FakeElement {
  readonly children: FakeElement[] = [];
  parent: FakeElement | null = null;
  readonly attributes = new Map<string, string>();
  readonly classes = new Set<string>();
  private ownText = "";
  private readonly listeners = new Map<string, Array<(event: FakeEvent) => void>>();
  private off = false;

  /** Whether it is disabled: as in a browser, one with the focus loses it. */
  get disabled(): boolean {
    return this.off;
  }

  set disabled(value: boolean) {
    this.off = value;
    if (value && this.ownerDocument.activeElement === this) this.ownerDocument.activeElement = null;
  }
  /** Whether it is hidden, as a sidebar tab behind another is. */
  hidden = false;
  /** The icon `setIcon` put in it. */
  icon: string | null = null;

  isShown(): boolean {
    return !this.hidden;
  }

  constructor(
    readonly tagName: string,
    readonly ownerDocument: FakeDocument = new FakeDocument(),
  ) {}

  createEl(tag: string, info: ElementInfo = {}): FakeElement {
    const child = new FakeElement(tag, this.ownerDocument);
    child.parent = this;
    this.children.push(child);
    const classes = typeof info.cls === "string" ? info.cls.split(" ") : (info.cls ?? []);
    for (const cls of classes) {
      if (cls === "") throw new Error("An empty class name, which the DOM refuses.");
      child.classes.add(cls);
    }
    if (info.text !== undefined) child.ownText = info.text;
    if (info.title !== undefined) child.attributes.set("title", info.title);
    for (const [name, value] of Object.entries(info.attr ?? {})) child.setAttr(name, value);
    return child;
  }

  createDiv(info: ElementInfo = {}): FakeElement {
    return this.createEl("div", info);
  }

  createSpan(info: ElementInfo = {}): FakeElement {
    return this.createEl("span", info);
  }

  empty(): void {
    // As in a browser, the focus leaves an element taken out of the page.
    const active = this.ownerDocument.activeElement;
    if (active !== null && active !== this && this.contains(active))
      this.ownerDocument.activeElement = null;
    for (const child of this.children) child.parent = null;
    this.children.length = 0;
    this.ownText = "";
  }

  /** Takes it out of the page. */
  remove(): void {
    const parent = this.parent;
    if (parent === null) return;
    const at = parent.children.indexOf(this);
    if (at >= 0) parent.children.splice(at, 1);
    this.parent = null;
  }

  setText(text: string): void {
    this.empty();
    this.ownText = text;
  }

  addClass(...classes: string[]): void {
    for (const cls of classes) this.classes.add(cls);
  }

  removeClass(...classes: string[]): void {
    for (const cls of classes) this.classes.delete(cls);
  }

  toggleClass(cls: string, on: boolean): void {
    if (on) this.classes.add(cls);
    else this.classes.delete(cls);
  }

  hasClass(cls: string): boolean {
    return this.classes.has(cls);
  }

  setAttr(name: string, value: Attr): void {
    if (value === null || value === false) this.attributes.delete(name);
    else this.attributes.set(name, String(value));
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }

  addEventListener(type: string, listener: (event: FakeEvent) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }

  contains(other: FakeElement | null): boolean {
    for (let at = other; at !== null; at = at.parent) if (at === this) return true;
    return false;
  }

  /** Takes the focus, as a browser gives it: never to a disabled element. */
  focus(): void {
    if (this.disabled) return;
    this.ownerDocument.activeElement = this;
  }

  /** Whether it is in the tree under `root`. */
  isIn(root: FakeElement): boolean {
    return root.contains(this);
  }

  /** The text of the element and everything in it. */
  get textContent(): string {
    return this.ownText + this.children.map((child) => child.textContent).join("");
  }

  /** What a screen reader calls it: its label, or its text. */
  get name(): string {
    return this.getAttribute("aria-label") ?? this.textContent;
  }

  /** A click, as a mouse or the keyboard makes it on a button; nothing on a disabled one. */
  click(modifiers: { ctrlKey?: boolean; metaKey?: boolean } = {}): void {
    if (this.disabled) return;
    const event: FakeEvent = {
      type: "click",
      ctrlKey: modifiers.ctrlKey ?? false,
      metaKey: modifiers.metaKey ?? false,
      shiftKey: false,
      altKey: false,
      preventDefault: () => undefined,
      stopPropagation: () => undefined,
    };
    for (const listener of this.listeners.get("click") ?? []) listener(event);
  }

  /** Every element under it, itself first. */
  all(): FakeElement[] {
    return [this, ...this.children.flatMap((child) => child.all())];
  }

  /** The elements under it that match. */
  findAll(match: (element: FakeElement) => boolean): FakeElement[] {
    return this.all().filter(match);
  }

  /** The buttons under it. */
  buttons(): FakeElement[] {
    return this.findAll((element) => element.tagName === "button");
  }

  /** The button whose name is this, or that matches it; an error when there is none. */
  button(name: string | RegExp): FakeElement {
    const found = this.buttons().find((button) =>
      typeof name === "string" ? button.name === name : name.test(button.name),
    );
    if (found === undefined)
      throw new Error(
        `No button ${String(name)} among ${JSON.stringify(this.buttons().map((button) => button.name))}`,
      );
    return found;
  }

  /** The elements with a class. */
  byClass(cls: string): FakeElement[] {
    return this.findAll((element) => element.classes.has(cls));
  }
}

/** A fake element as the HTMLElement the code under test takes. */
export function asElement(element: FakeElement): HTMLElement {
  return element as unknown as HTMLElement;
}
