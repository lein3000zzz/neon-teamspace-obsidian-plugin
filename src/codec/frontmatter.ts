/** A note's front matter: the YAML between two `---` lines at its very start. */

const FRONTMATTER = /^---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)?---[ \t]*(?:\r?\n|$)/;

/** A note's front matter, as written with its fences, and the body after it. */
export interface SplitNote {
  /** The front matter block as written, fences and final line ending included, or null. */
  block: string | null;
  /** The YAML between the fences, or null without front matter. */
  yaml: string | null;
  body: string;
}

export function splitFrontmatter(note: string): SplitNote {
  const match = FRONTMATTER.exec(note);
  if (!match) return { block: null, yaml: null, body: note };
  return { block: match[0], yaml: match[1] ?? "", body: note.slice(match[0].length) };
}

/** Front matter for YAML text: the text between two `---` lines. */
export function frontmatterBlock(yaml: string): string {
  const text = yaml.endsWith("\n") ? yaml : `${yaml}\n`;
  return text.trim() === "" ? "---\n---\n" : `---\n${text}---\n`;
}

/** Parses and writes YAML. The plugin passes Obsidian's own; the tests, the `yaml` package. */
export interface Yaml {
  parse(text: string): unknown;
  stringify(value: unknown): string;
}
