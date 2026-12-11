/** A note's front matter: the YAML between two `---` lines at its very start. */

const FRONTMATTER = /^---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)??---[ \t]*(?:\r?\n|$)/;

/** A note's front matter, as written with its fences, and the body after it. */
export interface SplitNote {
  /** The front matter block as written, fences and final line ending included, or null. */
  block: string | null;
  /** The YAML between the fences, or null without front matter. */
  yaml: string | null;
  body: string;
}

/**
 * What YAML front matter starts with: a key, a comment, or nothing at all. Text between two
 * dividers at the top of a note is a page's content, never its front matter.
 */
const YAML_START = /^(?:[^\s:#][^:]*:(?:[ \t]|$)|#|"[^"]*"[ \t]*:|'[^']*'[ \t]*:)/;

export function splitFrontmatter(note: string): SplitNote {
  const match = FRONTMATTER.exec(note);
  if (!match) return { block: null, yaml: null, body: note };
  const yaml = match[1] ?? "";
  const first = yaml.split(/\r?\n/).find((line) => line.trim() !== "");
  if (first !== undefined && !YAML_START.test(first))
    return { block: null, yaml: null, body: note };
  return { block: match[0], yaml, body: note.slice(match[0].length) };
}

/** Empty front matter, which keeps a page that starts with a divider from reading as front matter. */
export const EMPTY_FRONTMATTER = "---\n---\n";

/** Front matter for YAML text: the text between two `---` lines. */
export function frontmatterBlock(yaml: string): string {
  const text = yaml.endsWith("\n") ? yaml : `${yaml}\n`;
  return text.trim() === "" ? EMPTY_FRONTMATTER : `---\n${text}---\n`;
}

/** Parses and writes YAML. The plugin passes Obsidian's own; the tests, the `yaml` package. */
export interface Yaml {
  parse(text: string): unknown;
  stringify(value: unknown): string;
}
