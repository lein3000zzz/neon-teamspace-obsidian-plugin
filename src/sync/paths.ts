/**
 * Paths in the vault: the file-system-safe name a title gets, the ` (2)` suffixes that keep
 * siblings apart, and the small helpers the sync builds paths with. Pure, for the tests.
 */

/** The longest name a note or folder gets, in UTF-8 bytes, as Neon's own export cuts them. */
export const MAX_NAME_BYTES = 100;

/** The name of a page without a title, as Neon shows it. */
export const UNTITLED = "Untitled";

const encoder = new TextEncoder();

/** Names Windows keeps for devices, which no file may have. */
const DEVICE_NAMES = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/**
 * A title as a name a file or folder may have on every system Obsidian runs on, and that a
 * wikilink can name: no `\ / : * ? " < > |`, no `# ^ [ ]` or `%%`, no control characters, no
 * space or dot at either end, and at most `MAX_NAME_BYTES` long.
 */
export function safeName(title: string): string {
  let name = title
    .normalize("NFC")
    // eslint-disable-next-line no-control-regex -- control characters are what it removes
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/[\\/:|*]/g, "-")
    .replace(/[?#^]/g, "")
    .replace(/"/g, "'")
    .replace(/[<[]/g, "(")
    .replace(/[>\]]/g, ")")
    .replace(/%%+/g, "%")
    .replace(/\s+/g, " ")
    .replace(/^[\s.]+|[\s.]+$/g, "");
  name = cutToBytes(name, MAX_NAME_BYTES).replace(/[\s.]+$/g, "");
  if (name === "") return UNTITLED;
  return DEVICE_NAMES.test(name) ? `${name}_` : name;
}

/** Text cut to at most `bytes` UTF-8 bytes, never inside a character. */
export function cutToBytes(text: string, bytes: number): string {
  if (encoder.encode(text).length <= bytes) return text;
  let out = "";
  for (const char of text) {
    if (encoder.encode(out + char).length > bytes) break;
    out += char;
  }
  return out;
}

/** How names compare for a clash: macOS and Windows take names apart from case. */
export function nameKey(name: string): string {
  return name.normalize("NFC").toLowerCase();
}

const SUFFIX = / \((\d+)\)$/;

/** A name without the ` (2)` suffix the sync may have added to it. */
export function withoutSuffix(name: string): string {
  return name.replace(SUFFIX, "");
}

/** A name with the `n`th suffix, kept within the longest name. */
export function withSuffix(name: string, n: number): string {
  if (n <= 1) return name;
  const tail = ` (${n})`;
  return `${cutToBytes(name, MAX_NAME_BYTES - encoder.encode(tail).length).replace(/[\s.]+$/g, "")}${tail}`;
}

/** One sibling to name: its title, and the name it has now when it may keep it. */
export interface Naming {
  id: string;
  title: string;
  /** The name it has now, kept while it is free: a suffix stays until the title changes. */
  keep: string | null;
}

/**
 * Names for siblings in one folder, none clashing with another or with `taken`. Those that may
 * keep their name do, first come first served; the others get their title's safe name, with the
 * lowest ` (n)` suffix that is free.
 */
export function assignNames(
  siblings: readonly Naming[],
  taken: Iterable<string>,
): Map<string, string> {
  const used = new Set<string>([...taken].map(nameKey));
  const names = new Map<string, string>();
  for (const sibling of siblings) {
    if (sibling.keep === null || used.has(nameKey(sibling.keep))) continue;
    used.add(nameKey(sibling.keep));
    names.set(sibling.id, sibling.keep);
  }
  for (const sibling of siblings) {
    if (names.has(sibling.id)) continue;
    const base = safeName(sibling.title);
    let n = 1;
    while (used.has(nameKey(withSuffix(base, n)))) n += 1;
    const name = withSuffix(base, n);
    used.add(nameKey(name));
    names.set(sibling.id, name);
  }
  return names;
}

/**
 * The title a name the person gave a note stands for: the title it had when the name is still
 * the title's, give or take a suffix and the characters a safe name drops; else the name.
 */
export function titleFromName(name: string, title: string): string {
  return safeName(withoutSuffix(name)) === safeName(title) || safeName(name) === safeName(title)
    ? title
    : name;
}

/** The folder a path is in; empty at the top of the vault. */
export function parentOf(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash < 0 ? "" : path.slice(0, slash);
}

/** The last part of a path. */
export function nameOf(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

/** A note's name without `.md`, or a folder's name. */
export function stemOf(path: string): string {
  const name = nameOf(path);
  return name.toLowerCase().endsWith(".md") ? name.slice(0, -3) : name;
}

/** Parts of a path joined, the empty ones left out. */
export function joinPath(...parts: string[]): string {
  return parts.filter((part) => part !== "").join("/");
}

/** Whether `path` is `folder` or inside it. */
export function within(path: string, folder: string): boolean {
  return folder === "" || path === folder || path.startsWith(`${folder}/`);
}

/** Whether a path is a note. */
export function isNote(path: string): boolean {
  return path.toLowerCase().endsWith(".md");
}

/** A file name split at its extension: `diagram.png` gives `diagram` and `.png`. */
export function splitExtension(name: string): { stem: string; extension: string } {
  const dot = name.lastIndexOf(".");
  return dot <= 0
    ? { stem: name, extension: "" }
    : { stem: name.slice(0, dot), extension: name.slice(dot) };
}

/** A file name with the `n`th suffix before its extension: `diagram (2).png`. */
export function fileWithSuffix(name: string, n: number): string {
  if (n <= 1) return name;
  const { stem, extension } = splitExtension(name);
  return `${stem} (${n})${extension}`;
}

/** An attachment's name as a safe file name, its extension kept. */
export function safeFileName(name: string): string {
  const { stem, extension } = splitExtension(name.normalize("NFC"));
  const cleanExtension = extension.replace(/[^A-Za-z0-9.]/g, "").slice(0, 16);
  const cleanStem = safeName(stem === "" ? "file" : stem);
  return `${cutToBytes(cleanStem, MAX_NAME_BYTES - cleanExtension.length)}${cleanExtension}`;
}
